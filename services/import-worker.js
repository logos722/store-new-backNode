const {randomUUID} = require('node:crypto');
const mongoose = require('mongoose');
const {ImportJob, ImportLease, CatalogState} = require('../models/catalog-storage.model');
const {importLimits, importError} = require('./import-limits');
const {prepareImport} = require('./import-preparation');
const {saveImportReport, shrinkThreshold} = require('./import-report');

const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;
const writeOptions = {writeConcern: {w: 'majority'}, maxTimeMS: 5000};
const expired = now => ({$or: [{leaseUntil: null}, {leaseUntil: {$lte: now}}]});
const historyEntry = (state, at, code = null) => ({state, at, actor: 'worker', code});

async function acquireExecutor(owner, now, leaseMs) {
  try {
    await ImportLease.updateOne({_id: 'import-worker'}, {$setOnInsert: {owner: null, until: null}},
      {...writeOptions, upsert: true});
  } catch (error) { if (error.code !== 11000) throw error; }
  const executor = await ImportLease.findOneAndUpdate({
    _id: 'import-worker', $or: [{until: null}, {until: {$lte: now}}],
  }, {$set: {owner, until: new Date(now.getTime() + leaseMs)}, $inc: {fence: 1}},
  {...writeOptions, returnDocument: 'after'}).lean();
  if (!executor) return null;
  // Fence the switch document before recovery as well as before new work. A late
  // request from an expired owner cannot commit after recovery marks it failed.
  await CatalogState.updateOne({_id: 'catalog', schemaVersion: 2,
    $or: [{applyFence: null}, {applyFence: {$lt: executor.fence}}]}, {
    $set: {applyFence: executor.fence, applyOwner: owner, applyUntil: executor.until},
  }, writeOptions);
  return executor;
}

async function claimJob(owner, now, leaseMs) {
  const lease = {leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs), heartbeatAt: now, updatedAt: now};
  // Recover interrupted switches before claiming new uploads. AC-09 never retries
  // apply blindly: catalog_state is the source of truth after a committed switch.
  let job = await ImportJob.findOneAndUpdate({schemaVersion: 2, state: 'applying', ...expired(now)}, {
    $set: lease, $inc: {revision: 1},
    $push: {history: historyEntry('applying', now, 'LEASE_RECOVERED')},
  }, {...writeOptions, returnDocument: 'after', sort: {createdAt: 1, _id: 1}}).lean();
  if (job) return job;
  job = await ImportJob.findOneAndUpdate({
    schemaVersion: 2, state: {$in: ['uploaded', 'validating']}, ...expired(now),
  }, {
    $set: {...lease, state: 'validating', errorCode: null},
    $inc: {revision: 1, attempts: 1},
    $push: {history: historyEntry('validating', now)},
  }, {...writeOptions, returnDocument: 'after', sort: {createdAt: 1, _id: 1}}).lean();
  return job;
}

function ownedJob(job, owner, now) {
  return {_id: job._id, schemaVersion: 2, state: job.state, leaseOwner: owner, leaseUntil: {$gt: now}};
}

async function finishJob(job, owner, state, fields = {}, code = null) {
  const now = new Date();
  return ImportJob.updateOne(ownedJob(job, owner, now), {
    $set: {...fields, state, updatedAt: now, leaseOwner: null, leaseUntil: null,
      errorCode: state === 'failed' ? code : null},
    $inc: {revision: 1}, $push: {history: historyEntry(state, now, code)},
  }, writeOptions);
}

async function recoverApplyingJob(job, owner) {
  const state = await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean();
  if (state?.activeJobId === job._id && state.activeImportId && state.switchedAt) {
    return finishJob(job, owner, 'applied', {result: {
      activeImportId: state.activeImportId, appliedAt: state.switchedAt,
      catalogVersion: state.catalogVersion, invalidation: state.invalidation || 'pending',
    }});
  }
  return finishJob(job, owner, 'failed', {}, 'IMPORT_APPLY_INTERRUPTED');
}

async function runImportOnce({limits, priceTypeId, signal = new AbortController().signal,
  prepare = prepareImport, leaseMs = LEASE_MS, shrinkWarningPercent = null} = {}) {
  signal.throwIfAborted();
  const owner = randomUUID();
  const now = new Date();
  if (!await acquireExecutor(owner, now, leaseMs)) return false;
  let job;
  let heartbeat;
  let deadline;
  let renewal;
  let preparationTimeout;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, {once: true});
  if (signal.aborted) abort();
  const loseLease = () => controller.abort(importError('IMPORT_LEASE_LOST', 503));
  const armDeadline = until => {
    clearTimeout(deadline);
    deadline = setTimeout(loseLease, Math.max(0, until.getTime() - Date.now()));
  };
  try {
    armDeadline(new Date(now.getTime() + leaseMs));
    job = await claimJob(owner, now, leaseMs);
    if (!job) return false;
    controller.signal.throwIfAborted();
    heartbeat = setInterval(() => {
      if (renewal || controller.signal.aborted) return;
      renewal = (async () => {
        const at = new Date();
        const until = new Date(at.getTime() + leaseMs);
        // Global first: the job deadline must never exceed the global deadline.
        const executor = await ImportLease.updateOne({
          _id: 'import-worker', owner, until: {$gt: at},
        }, {$set: {until}}, writeOptions);
        if (!executor.matchedCount || controller.signal.aborted) return loseLease();
        const renewed = await ImportJob.updateOne(ownedJob(job, owner, at), {
          $set: {leaseUntil: until, heartbeatAt: at},
        }, writeOptions);
        if (!renewed.matchedCount || controller.signal.aborted) return loseLease();
        armDeadline(until);
      })().catch(loseLease).finally(() => { renewal = null; });
    }, Math.max(10, Math.floor(leaseMs / 3)));
    heartbeat.unref();
    if (job.state === 'applying') {
      controller.signal.throwIfAborted();
      await recoverApplyingJob(job, owner);
    } else if (job.attempts > MAX_ATTEMPTS) {
      await finishJob(job, owner, 'failed', {}, 'IMPORT_ATTEMPTS_EXHAUSTED');
    } else {
      const configuredPriceType = job.priceTypeId || priceTypeId;
      if (typeof configuredPriceType !== 'string' || !configuredPriceType.trim() || configuredPriceType.length > 200) {
        throw importError('IMPORT_CONFIGURATION');
      }
      // Pin server price configuration for every restart of this job.
      const pinned = await ImportJob.updateOne(ownedJob(job, owner, new Date()), {
        $set: {priceTypeId: configuredPriceType},
      }, writeOptions);
      if (!pinned.matchedCount) throw importError('IMPORT_LEASE_LOST', 503);
      preparationTimeout = setTimeout(() => controller.abort(importError('IMPORT_TIMEOUT')),
        limits?.timeoutMs || 120000);
      const validation = await prepare(job, {limits, priceTypeId: configuredPriceType, signal: controller.signal});
      controller.signal.throwIfAborted();
      const report = await saveImportReport({...validation, archiveChecksum: job.archiveChecksum}, {
        signal: controller.signal, shrinkWarningPercent,
      });
      clearTimeout(preparationTimeout);
      controller.signal.throwIfAborted();
      const {products, errorCount, warningCount} = validation;
      await finishJob(job, owner, errorCount ? 'failed' : 'ready', {
        validation: {products, errorCount, warningCount}, ...report,
      },
        validation.errorCount ? 'IMPORT_INVALID' : null);
    }
    return true;
  } catch (error) {
    if (job && !controller.signal.aborted && error.code !== 'IMPORT_LEASE_LOST') {
      const codes = ['IMPORT_CONFIGURATION', 'IMPORT_INPUT_INVALID', 'IMPORT_CHECKSUM_MISMATCH',
        'IMPORT_LIMIT_EXCEEDED', 'IMPORT_DISK_FULL', 'IMPORT_ARCHIVER_UNAVAILABLE', 'IMPORT_INVALID',
        'IMPORT_XML_REQUIRED', 'IMPORT_UNSAFE_PATH', 'IMPORT_UNSAFE_ENTRY', 'IMPORT_DUPLICATE_PATH',
        'IMPORT_UNEXPECTED_FILE', 'IMPORT_AMBIGUOUS_ROOT', 'IMPORT_TIMEOUT', 'IMPORT_PREPARATION_FAILED'];
      await finishJob(job, owner, 'failed', {}, codes.includes(error.code) ? error.code : 'IMPORT_PREPARATION_FAILED');
    } else if (job && controller.signal.reason?.code === 'IMPORT_TIMEOUT') {
      await finishJob(job, owner, 'failed', {}, 'IMPORT_TIMEOUT');
    } else if (job && signal.aborted && job.state === 'validating') {
      await finishJob(job, owner, 'uploaded', {}, 'IMPORT_SHUTDOWN');
    }
    if (!controller.signal.aborted) throw error;
    return Boolean(job);
  } finally {
    controller.abort(importError('IMPORT_STOPPED', 503));
    clearInterval(heartbeat);
    clearTimeout(preparationTimeout);
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    if (renewal) await renewal;
    clearTimeout(deadline);
    // Conditional release cannot delete a successor's lease.
    await ImportLease.updateOne({_id: 'import-worker', owner}, {$set: {owner: null, until: null}}, writeOptions);
  }
}

function startImportWorker({env = process.env, run = runImportOnce} = {}) {
  if (env.IMPORT_WORKER_ENABLED !== 'true') return async () => {};
  const controller = new AbortController();
  let active;
  const tick = () => {
    if (active || controller.signal.aborted || mongoose.connection.readyState !== 1) return;
    active = (async () => {
      await run({limits: importLimits(env), priceTypeId: env.COMMERCE_ML_PRICE_TYPE_ID,
        shrinkWarningPercent: shrinkThreshold(env), signal: controller.signal});
    })().catch(() => console.error('Import worker unavailable; inspect import jobs and storage configuration'))
      .finally(() => { active = null; });
  };
  const timer = setInterval(tick, 2000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    controller.abort(importError('IMPORT_SHUTDOWN', 503));
    await active;
  };
}

module.exports = {runImportOnce, startImportWorker, LEASE_MS, MAX_ATTEMPTS,
  acquireExecutor, finishJob, recoverApplyingJob};
