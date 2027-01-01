const {randomUUID} = require('node:crypto');
const {ImportJob, ImportReportItem, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const {importError} = require('./import-limits');
const {importId, importPagination} = require('./import-jobs');

const ERP_FIELDS = ['sourceName', 'article', 'price', 'priceTypeId', 'currency', 'quantity', 'unit', 'unitCode', 'groupId'];
const writeOptions = {writeConcern: {w: 'majority'}, maxTimeMS: 5000};

function erpProjection(row) {
  return Object.fromEntries(ERP_FIELDS.map(name => [name, row?.[name] ?? null]));
}

function compareErp(rows, activeRows, issues = [], shrinkWarningPercent = null) {
  const previous = new Map(activeRows.map(row => [row.externalId, row]));
  const incoming = new Map(rows.map(row => [row.externalId, row]));
  const summary = {new: 0, changed: 0, missing: 0, unchanged: 0,
    errors: issues.filter(issue => issue.severity === 'error').length,
    warnings: issues.filter(issue => issue.severity === 'warning').length};
  const items = [];
  // Invalid exports have no applicable rows; never describe them as mass removal.
  if (!summary.errors) {
    for (const externalId of [...new Set([...previous.keys(), ...incoming.keys()])].sort()) {
      const before = previous.get(externalId), after = incoming.get(externalId);
      const left = erpProjection(before), right = erpProjection(after);
      const fields = ERP_FIELDS.filter(name => left[name] !== right[name])
        .map(name => ({name, before: left[name], after: right[name]}));
      const change = !before ? 'new' : !after ? 'missing' : fields.length ? 'changed' : 'unchanged';
      summary[change]++;
      items.push({externalId, name: after?.sourceName ?? before?.sourceName ?? null,
        change, fields, issues: []});
    }
  }
  const itemsById = new Map(items.map(item => [item.externalId, item]));
  for (const issue of issues) {
    let item = itemsById.get(issue.externalId ?? null);
    if (!item) {
      item = {externalId: issue.externalId ?? null,
        name: issue.sourceName ?? incoming.get(issue.externalId)?.sourceName ??
          previous.get(issue.externalId)?.sourceName ?? null,
        change: 'validation', fields: [], issues: []};
      items.push(item);
      itemsById.set(item.externalId, item);
    }
    item.issues.push({severity: issue.severity, code: issue.code, field: issue.field ?? null,
      file: issue.file ?? null, index: issue.index ?? null});
  }
  const reductionPercent = activeRows.length ? Math.max(0, (activeRows.length - rows.length) / activeRows.length * 100) : 0;
  if (!summary.errors && shrinkWarningPercent !== null && reductionPercent >= shrinkWarningPercent) {
    summary.warnings++;
    items.push({externalId: null, change: 'validation', fields: [],
      issues: [{severity: 'warning', code: 'CATALOG_SHRINK', field: null}]});
  }
  return {summary, items, previousCount: activeRows.length, preparedCount: rows.length,
    reductionPercent: summary.errors ? null : reductionPercent};
}

function shrinkThreshold(env = process.env) {
  const value = env.IMPORT_SHRINK_WARNING_PERCENT;
  if (value === undefined || value === '') return null;
  if (!/^(?:\d+(?:\.\d+)?)$/.test(value) || Number(value) <= 0 || Number(value) > 100) {
    throw importError('IMPORT_CONFIGURATION', 503);
  }
  return Number(value);
}

async function activeImportId() {
  return (await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean())?.activeImportId ?? null;
}

async function saveImportReport(prepared, {signal, shrinkWarningPercent = null}) {
  const baseImportId = await activeImportId();
  const activeRows = baseImportId ? await ProductErp.find({schemaVersion: 2, importId: baseImportId}).lean() : [];
  const reportVersion = randomUUID();
  const {items, ...report} = compareErp(prepared.rows, activeRows, prepared.issues, shrinkWarningPercent);
  const rows = new Map(prepared.rows.map(row => [row.externalId, row]));
  for (let offset = 0; offset < items.length; offset += 100) {
    signal.throwIfAborted();
    await ImportReportItem.insertMany(items.slice(offset, offset + 100).map((item, index) => ({
      _id: `${reportVersion}:${offset + index}`, reportVersion, position: offset + index,
      createdAt: new Date(),
      item, row: rows.get(item.externalId) ?? null,
    })), writeOptions);
  }
  signal.throwIfAborted();
  // Only the fenced job update publishes this version. Abandoned versions are private orphans.
  return {baseImportId, reportVersion, reviewId: null, reviewedBy: null,
    report: {...report, total: items.length, archiveChecksum: prepared.archiveChecksum ?? null}};
}

async function loadReportJob(id) {
  const job = await ImportJob.findOne({_id: importId(id), schemaVersion: 2}).lean();
  if (!job) throw importError('IMPORT_NOT_FOUND', 404);
  if (!job.reportVersion || !job.report) throw importError('INVALID_STATE', 409);
  return job;
}

function reportCanApply(job, currentImportId, actor) {
  return job.state === 'ready' && Boolean(job.reportVersion && job.report && job.reviewId) &&
    job.report.summary.errors === 0 && job.baseImportId === currentImportId &&
    job.reviewedBy === String(actor);
}

// AC-09 must call this under the executor lease, then CAS catalog_state on baseImportId.
function assertReviewedReport(job, body, actor, currentImportId) {
  if (job.baseImportId !== currentImportId || job.reportVersion !== body.reportVersion) {
    throw importError('REPORT_STALE', 409);
  }
  if (!reportCanApply(job, currentImportId, actor) || job.reviewId !== body.reviewId) {
    throw importError('INVALID_STATE', 409);
  }
}

async function getImportReport(id, query, actor) {
  const {page, limit, offset} = importPagination(query);
  const job = await loadReportJob(id);
  const items = await ImportReportItem.find({reportVersion: job.reportVersion})
    .sort({position: 1}).skip(offset).limit(limit).lean();
  const current = await activeImportId();
  return {contractVersion: 1, jobId: job._id, reportVersion: job.reportVersion,
    baseImportId: job.baseImportId, summary: job.report.summary,
    previousCount: job.report.previousCount, preparedCount: job.report.preparedCount,
    reductionPercent: job.report.reductionPercent, stale: job.baseImportId !== current,
    canApply: reportCanApply(job, current, actor), items: items.map(entry => ({
      ...entry.item,
      // Older reports did not persist a display name alongside unchanged rows.
      name: entry.item.name ?? entry.row?.sourceName ??
        entry.item.fields.find(field => field.name === 'sourceName')?.before ?? null,
    })),
    page, limit, total: job.report.total, totalPages: Math.ceil(job.report.total / limit)};
}

async function reviewImport(id, body, actor) {
  importId(id);
  if (!body || Array.isArray(body) || Object.keys(body).length !== 1 ||
      typeof body.reportVersion !== 'string' || !/^[a-f0-9-]{36}$/.test(body.reportVersion)) {
    throw importError('INVALID_BODY', 400);
  }
  const job = await loadReportJob(id);
  const current = await activeImportId();
  if (job.reportVersion !== body.reportVersion || job.baseImportId !== current) throw importError('REPORT_STALE', 409);
  if (job.state !== 'ready' || job.report.summary.errors) throw importError('INVALID_STATE', 409);
  const reviewId = randomUUID();
  const updated = await ImportJob.updateOne({_id: job._id, revision: job.revision, state: 'ready',
    reportVersion: job.reportVersion, $or: [{leaseUntil: null}, {leaseUntil: {$lte: new Date()}}]}, {
    $set: {reviewId, reviewedBy: String(actor), updatedAt: new Date()}, $inc: {revision: 1},
  }, writeOptions);
  if (!updated.matchedCount) throw importError('REVISION_CONFLICT', 409);
  return {contractVersion: 1, reviewId, reportVersion: job.reportVersion, baseImportId: job.baseImportId};
}

async function recalculateImport(id, body, actor) {
  importId(id);
  if (!body || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !Number.isSafeInteger(body.revision) || body.revision < 1) throw importError('INVALID_BODY', 400);
  const now = new Date();
  const job = await ImportJob.findOneAndUpdate({_id: id, schemaVersion: 2, state: 'ready', revision: body.revision,
    $or: [{leaseUntil: null}, {leaseUntil: {$lte: now}}]}, {
    $set: {state: 'validating', reportVersion: null, report: null, reviewId: null, reviewedBy: null,
      baseImportId: null, attempts: 0, updatedAt: now}, $inc: {revision: 1},
    $push: {history: {state: 'validating', at: now, actor: String(actor), code: 'REPORT_RECALCULATE'}},
  }, {...writeOptions, returnDocument: 'after'}).lean();
  if (!job) {
    const current = await ImportJob.findOne({_id: id, schemaVersion: 2}).lean();
    if (!current) throw importError('IMPORT_NOT_FOUND', 404);
    throw importError(current.revision !== body.revision ? 'REVISION_CONFLICT' : 'INVALID_STATE', 409);
  }
  return require('./import-jobs').importJobDto(job);
}

module.exports = {compareErp, shrinkThreshold, saveImportReport, getImportReport, reviewImport,
  recalculateImport, reportCanApply, assertReviewedReport, activeImportId};
