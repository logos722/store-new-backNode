const {ImportJob} = require('../models/catalog-storage.model');
const {importError} = require('./import-limits');
const {Staff} = require('../models/staff.model');

function importJobDto(job, currentImportId, actor, staffNames = new Map()) {
  return {
    id: job._id, state: job.state, revision: job.revision,
    createdAt: job.createdAt, createdBy: job.createdBy, updatedAt: job.updatedAt,
    createdByName: staffNames.get(job.createdBy) ?? null,
    heartbeatAt: job.heartbeatAt ?? null,
    progress: {phase: job.state, processed: job.validation?.products ?? 0, total: job.validation?.products ?? null},
    baseImportId: job.baseImportId ?? null, reportVersion: job.reportVersion ?? null,
    canApply: currentImportId !== undefined && actor !== undefined ?
      require('./import-report').reportCanApply(job, currentImportId, actor) : false,
    error: job.errorCode ? {code: job.errorCode, message: 'Import processing failed'} : null,
    result: job.result ?? null,
    history: (job.history || []).map(({state, at, actor, code}) => ({
      state, at, actor, actorName: staffNames.get(actor) ?? null, code: code ?? null,
    })),
  };
}

async function importStaffNames(jobs) {
  const ids = [...new Set(jobs.flatMap(job =>
    [job.createdBy, ...(job.history || []).map(entry => entry.actor)]))]
    .filter(id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id));
  if (!ids.length) return new Map();
  // One bounded projection for the page, including inactive historical authors.
  const staff = await Staff.find({_id: {$in: ids}}).select('_id name').lean();
  return new Map(staff.map(entry => [String(entry._id), entry.name]));
}

function importPagination(query) {
  if (Object.keys(query).some(key => !['page', 'limit'].includes(key))) throw importError('INVALID_QUERY', 400);
  const integer = (key, fallback, max) => {
    const value = query[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
      throw importError('INVALID_QUERY', 400);
    }
    return Number(value);
  };
  const page = integer('page', 1, 10000);
  const limit = integer('limit', 20, 100);
  return {page, limit, offset: (page - 1) * limit};
}

function importId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) {
    throw importError('IMPORT_NOT_FOUND', 404);
  }
  return value;
}

async function getImport(id, actor) {
  const job = await ImportJob.findOne({_id: importId(id), schemaVersion: 2}).lean();
  if (!job) throw importError('IMPORT_NOT_FOUND', 404);
  const current = job.reportVersion ? await require('./import-report').activeImportId() : undefined;
  return importJobDto(job, current, actor, await importStaffNames([job]));
}

async function listImports(query, actor) {
  const {page, limit, offset} = importPagination(query);
  const filter = {schemaVersion: 2};
  const [jobs, total] = await Promise.all([
    ImportJob.find(filter).sort({createdAt: -1, _id: 1}).skip(offset).limit(limit).lean(),
    ImportJob.countDocuments(filter),
  ]);
  const current = jobs.some(job => job.reportVersion) ? await require('./import-report').activeImportId() : undefined;
  const staffNames = await importStaffNames(jobs);
  return {contractVersion: 1, items: jobs.map(job => importJobDto(job, current, actor, staffNames)),
    page, limit, total, totalPages: Math.ceil(total / limit)};
}

async function cancelImport(id, body, actor) {
  importId(id);
  if (!body || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !Number.isSafeInteger(body.revision) || body.revision < 1) throw importError('INVALID_BODY', 400);
  const now = new Date();
  const job = await ImportJob.findOneAndUpdate({
    _id: id, schemaVersion: 2, revision: body.revision, state: {$in: ['uploaded', 'ready']},
    $or: [{leaseUntil: null}, {leaseUntil: {$lte: now}}],
  }, {
    $set: {state: 'cancelled', updatedAt: now, leaseOwner: null, leaseUntil: null},
    $inc: {revision: 1},
    $push: {history: {state: 'cancelled', at: now, actor: String(actor)}},
  }, {returnDocument: 'after', writeConcern: {w: 'majority'}}).lean();
  if (job) return importJobDto(job);
  const current = await ImportJob.findOne({_id: id, schemaVersion: 2}).lean();
  if (!current) throw importError('IMPORT_NOT_FOUND', 404);
  throw importError(current.revision !== body.revision ? 'REVISION_CONFLICT' : 'INVALID_STATE', 409);
}

module.exports = {importJobDto, importPagination, importId, getImport, listImports, cancelImport};
