const {randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {ImportJob, ImportLease, ImportReportItem, ProductErp, ProductCard, CatalogState} =
  require('../models/catalog-storage.model');
const {importError, importLimits} = require('./import-limits');
const {importId, importJobDto} = require('./import-jobs');
const {assertReviewedReport} = require('./import-report');
const {verifyImportArchive} = require('./import-preparation');
const {ensureProductCard} = require('./catalog-storage');
const {acquireExecutor, finishJob, recoverApplyingJob, LEASE_MS} = require('./import-worker');

const writeOptions = {writeConcern: {w: 'majority'}, maxTimeMS: 5000};
const unleased = now => ({$or: [{leaseUntil: null}, {leaseUntil: {$lte: now}}]});

function validateApply(id, body) {
  importId(id);
  if (!body || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !['reportVersion', 'reviewId'].every(key => typeof body[key] === 'string' &&
        /^[a-f0-9-]{36}$/.test(body[key]))) throw importError('INVALID_BODY', 400);
}

async function loadJob(id) {
  const job = await ImportJob.findOne({_id: id, schemaVersion: 2}).lean();
  if (!job) throw importError('IMPORT_NOT_FOUND', 404);
  return job;
}

function knownApply(job, body, actor) {
  if (!['applying', 'applied'].includes(job.state)) return null;
  if (job.reportVersion !== body.reportVersion) throw importError('REPORT_STALE', 409);
  if (job.reviewId !== body.reviewId || job.reviewedBy !== String(actor)) throw importError('INVALID_STATE', 409);
  return {status: job.state === 'applied' ? 200 : 202, job: importJobDto(job)};
}

async function verifyIndexes() {
  // Never create indexes during apply: preparation belongs to maintenance.
  for (const [model, key, name] of [
    [ProductErp, {importId: 1, externalId: 1}],
    [ProductCard, {externalId: 1}],
    [ProductCard, {slug: 1}, 'catalog_slug_unique'],
    [ImportReportItem, {reportVersion: 1, position: 1}],
  ]) {
    const indexes = await model.collection.indexes();
    if (!indexes.some(index => index.unique && !index.sparse && !index.hidden &&
        isDeepStrictEqual(index.key, key) && (!name || index.name === name) &&
        (name ? isDeepStrictEqual(index.partialFilterExpression, {slug: {$type: 'string'}}) &&
          (!index.collation || index.collation.locale === 'simple') : !index.partialFilterExpression))) {
      throw importError('IMPORT_INDEXES_REQUIRED', 503);
    }
  }
}

async function preparedRows(job) {
  const entries = await ImportReportItem.find({reportVersion: job.reportVersion}).sort({position: 1}).lean();
  if (job.report.archiveChecksum !== job.archiveChecksum || entries.length !== job.report.total ||
      entries.some((entry, index) => entry.position !== index)) throw importError('IMPORT_INVALID', 422);
  const rows = entries.filter(entry => entry.row !== null).map(entry => entry.row);
  if (rows.length !== job.report.preparedCount || new Set(rows.map(row => row.externalId)).size !== rows.length) {
    throw importError('IMPORT_INVALID', 422);
  }
  if (entries.some(entry => entry.row && entry.item.externalId !== entry.row.externalId)) {
    throw importError('IMPORT_INVALID', 422);
  }
  for (const row of rows) {
    const validPrice = row.price === null ||
      (typeof row.price === 'number' && Number.isFinite(row.price) && row.price >= 0 && row.price <= 1e9);
    const validQuantity = typeof row.quantity === 'number' && Number.isFinite(row.quantity) && row.quantity >= 0;
    if (typeof row.externalId !== 'string' || !row.externalId.trim() || row.externalId.length > 200 ||
        typeof row.sourceName !== 'string' || !row.sourceName.trim() || row.sourceName.length > 300 ||
        row.priceTypeId !== job.priceTypeId || !validPrice || !validQuantity ||
        !['unit', 'unitCode'].every(key => typeof row[key] === 'string' && row[key].trim()) ||
        !['article', 'groupId'].every(key => row[key] == null || typeof row[key] === 'string')) {
      throw importError('IMPORT_INVALID', 422);
    }
    // Strict schema rejects injected importId/schemaVersion and unknown fields below.
    if (Object.keys(row).some(key => !['externalId', 'sourceName', 'article', 'price', 'priceTypeId',
      'currency', 'quantity', 'unit', 'unitCode', 'groupId'].includes(key))) throw importError('IMPORT_INVALID', 422);
    await new ProductErp({...row, importId: 'validation'}).validate();
  }
  return rows;
}

async function recoverPending(owner, leaseMs, signal) {
  for (;;) {
    signal.throwIfAborted();
    const now = new Date();
    const job = await ImportJob.findOneAndUpdate({schemaVersion: 2, state: 'applying', ...unleased(now)}, {
      $set: {leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs)},
      $inc: {revision: 1},
    }, {...writeOptions, returnDocument: 'after'}).lean();
    if (!job) break;
    const result = await recoverApplyingJob(job, owner);
    if (!result.matchedCount) throw importError('IMPORT_BUSY', 409);
  }
  if (await ImportJob.exists({schemaVersion: 2, state: 'applying'})) throw importError('IMPORT_BUSY', 409);
}

// Hooks/options are for isolated fault-injection tests; HTTP never supplies them.
async function applyImport(id, body, actor, {limits, verifyArchive = verifyImportArchive,
  leaseMs = LEASE_MS, checkpoint = async () => {}} = {}) {
  validateApply(id, body);
  const existing = await loadJob(id);
  const known = knownApply(existing, body, actor);
  if (known && (existing.state === 'applied' || existing.leaseUntil > new Date())) return known;
  const owner = randomUUID();
  const executor = await acquireExecutor(owner, new Date(), leaseMs);
  if (!executor) {
    const repeated = knownApply(await loadJob(id), body, actor);
    if (repeated) return repeated;
    throw importError('IMPORT_BUSY', 409);
  }
  const controller = new AbortController();
  let job;
  let renewal;
  let deadline;
  let timeout;
  let switchAttempted = false;
  const loseLease = () => controller.abort(importError('IMPORT_LEASE_LOST', 503));
  const armDeadline = until => {
    clearTimeout(deadline);
    deadline = setTimeout(loseLease, Math.max(0, until.getTime() - Date.now()));
  };
  armDeadline(executor.until);
  const heartbeat = setInterval(() => {
    if (renewal || controller.signal.aborted) return;
    renewal = (async () => {
      const now = new Date(), until = new Date(now.getTime() + leaseMs);
      const global = await ImportLease.updateOne({_id: 'import-worker', owner, until: {$gt: now}},
        {$set: {until}}, writeOptions);
      if (!global.matchedCount) return loseLease();
      const state = await CatalogState.updateOne({_id: 'catalog', applyFence: executor.fence, applyOwner: owner,
        $expr: {$gt: ['$applyUntil', '$$NOW']}}, {$set: {applyUntil: until}}, writeOptions);
      if (!state.matchedCount) return loseLease();
      if (job) {
        const renewed = await ImportJob.updateOne({_id: id, state: 'applying', leaseOwner: owner,
          leaseUntil: {$gt: now}}, {$set: {leaseUntil: until, heartbeatAt: now}}, writeOptions);
        if (!renewed.matchedCount) return loseLease();
      }
      if (!controller.signal.aborted) armDeadline(until);
      executor.until = until;
    })().catch(loseLease).finally(() => {renewal = null;});
  }, Math.max(10, Math.floor(leaseMs / 3)));
  heartbeat.unref();
  try {
    const signal = controller.signal;
    await recoverPending(owner, leaseMs, signal);
    const current = await loadJob(id);
    const repeated = knownApply(current, body, actor);
    if (repeated) return repeated;
    const state = await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean();
    if (!state) throw importError('CATALOG_NOT_INITIALIZED', 503);
    assertReviewedReport(current, body, actor, state.activeImportId);
    const configuredLimits = limits || importLimits();
    timeout = setTimeout(() => controller.abort(importError('IMPORT_TIMEOUT', 503)), configuredLimits.timeoutMs || 120000);
    await verifyArchive(current, {limits: configuredLimits, signal});
    await verifyIndexes();
    const rows = await preparedRows(current);
    signal.throwIfAborted();
    const now = new Date();
    job = await ImportJob.findOneAndUpdate({_id: id, schemaVersion: 2, state: 'ready', revision: current.revision,
      reportVersion: body.reportVersion, reviewId: body.reviewId, reviewedBy: String(actor), ...unleased(now)}, {
      $set: {state: 'applying', leaseOwner: owner, leaseUntil: executor.until, heartbeatAt: now, updatedAt: now},
      $inc: {revision: 1}, $push: {history: {state: 'applying', at: now, actor: String(actor)}},
    }, {...writeOptions, returnDocument: 'after'}).lean();
    if (!job) throw importError('REVISION_CONFLICT', 409);
    // A fresh namespace per execution prevents late writes from an expired
    // executor from ever modifying a later active snapshot.
    const importId = randomUUID();
    for (let offset = 0; offset < rows.length; offset += 100) {
      signal.throwIfAborted();
      await ProductErp.insertMany(rows.slice(offset, offset + 100).map(row => ({...row, importId})), writeOptions);
      await checkpoint('erpBatch');
    }
    const stored = await ProductErp.find({importId}).lean();
    const comparable = row => {const {_id, schemaVersion, importId: snapshot, ...fields} = row; return fields;};
    const expected = new Map(rows.map(row => [row.externalId, comparable(new ProductErp({...row, importId}).toObject())]));
    if (stored.length !== rows.length || stored.some(row => !isDeepStrictEqual(comparable(row), expected.get(row.externalId)))) {
      throw importError('IMPORT_INVALID', 422);
    }
    for (const row of rows) {
      signal.throwIfAborted();
      await ensureProductCard({externalId: row.externalId, sourceName: row.sourceName, actor: String(actor)});
    }
    // Covers indexes dropped during preparation, before any public switch.
    await verifyIndexes();
    await verifyArchive(current, {limits: configuredLimits, signal});
    await checkpoint('beforeSwitch');
    signal.throwIfAborted();
    switchAttempted = true;
    const switchedAt = new Date(), catalogVersion = randomUUID();
    const switched = await CatalogState.findOneAndUpdate({_id: 'catalog', schemaVersion: 2,
      activeImportId: job.baseImportId, applyFence: executor.fence, applyOwner: owner,
      $expr: {$gt: ['$applyUntil', '$$NOW']}}, {
      $set: {activeImportId: importId, previousImportId: job.baseImportId, activeJobId: id,
        switchedAt, catalogVersion, invalidation: 'pending'},
    }, {...writeOptions, returnDocument: 'after'}).lean();
    if (!switched) throw importError('REPORT_STALE', 409);
    await checkpoint('afterSwitch');
    const finished = await finishJob(job, owner, 'applied', {result: {
      activeImportId: importId, appliedAt: switched.switchedAt, catalogVersion, invalidation: 'pending',
    }});
    if (!finished.matchedCount) throw importError('IMPORT_LEASE_LOST', 503);
    return {status: 202, job: importJobDto(await loadJob(id))};
  } catch (error) {
    // A lost/ambiguous switch response must be reconciled from catalog_state.
    // Never mark it failed or retry the switch here.
    if (job && !switchAttempted && !controller.signal.aborted) {
      await finishJob(job, owner, 'failed', {}, 'IMPORT_APPLY_INTERRUPTED');
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    controller.abort();
    clearTimeout(deadline);
    clearTimeout(timeout);
    if (renewal) await renewal;
    clearTimeout(deadline);
    await ImportLease.updateOne({_id: 'import-worker', owner}, {$set: {owner: null, until: null}}, writeOptions);
  }
}

module.exports = {applyImport};
