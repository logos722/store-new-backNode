const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const Busboy = require('busboy');
const {ImportJob} = require('../models/catalog-storage.model');
const {importLimits, importError} = require('./import-limits');
const {requireDisk, extractArchive} = require('./import-archive');

function receiveArchive(req, destination, limits, signal) {
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = Busboy({headers: req.headers, limits: {
        files: 1, fields: 0, parts: 2, fileSize: limits.archiveBytes + 1,
      }});
    } catch { reject(importError('INVALID_BODY', 400)); return; }
    let failure;
    let fileTask;
    let bytes = 0;
    let requestBytes = 0;
    const checksum = createHash('sha256');
    const fail = error => {
      failure ||= error;
      req.unpipe(parser);
      parser.destroy(error);
    };
    const onAbort = () => fail(signal.reason);
    const onRequestError = () => fail(importError('IMPORT_CANCELLED', 400));
    const onData = chunk => {
      requestBytes += chunk.length;
      if (requestBytes > limits.archiveBytes + 65536) fail(importError('UPLOAD_TOO_LARGE', 413));
    };
    signal.addEventListener('abort', onAbort, {once: true});
    req.on('aborted', onRequestError);
    req.on('error', onRequestError);
    req.on('data', onData);
    parser.on('file', (name, stream, info) => {
      stream.on('error', () => {});
      if (name !== 'file' || !info.filename || !/\.7z$/i.test(info.filename) ||
          !['7bit', 'binary'].includes(info.encoding)) {
        stream.resume();
        fail(importError('UNSUPPORTED_FORMAT', 415));
        return;
      }
      const measure = new Transform({transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > limits.archiveBytes) return callback(importError('UPLOAD_TOO_LARGE', 413));
        checksum.update(chunk);
        callback(null, chunk);
      }});
      fileTask = pipeline(stream, measure, fs.createWriteStream(destination, {flags: 'wx', mode: 0o600}), {signal});
      fileTask.catch(fail);
    });
    for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit']) {
      parser.on(event, () => fail(importError('INVALID_BODY', 400)));
    }
    parser.on('error', error => {failure ||= error.status ? error : importError('INVALID_BODY', 400);});
    parser.once('close', async () => {
      signal.removeEventListener('abort', onAbort);
      req.removeListener('aborted', onRequestError);
      req.removeListener('error', onRequestError);
      req.removeListener('data', onData);
      req.unpipe(parser);
      // Wait until every file descriptor closes before caller removes the job directory.
      await fileTask?.catch(error => {failure ||= error;});
      if (failure) reject(failure);
      else if (!fileTask || !bytes) reject(importError('INVALID_BODY', 400));
      else resolve({bytes, checksum: checksum.digest('hex')});
    });
    if (signal.aborted) onAbort(); else req.pipe(parser);
  });
}

function importJobDto(job) {
  return {
    id: job._id, state: job.state, revision: job.revision,
    createdAt: job.createdAt, createdBy: job.createdBy, updatedAt: job.updatedAt,
    progress: {phase: 'uploaded', processed: 0, total: null},
    baseImportId: job.baseImportId ?? null, reportVersion: job.reportVersion ?? null,
    canApply: false, error: null, result: null,
  };
}

// Bound admission before consuming multipart or reserving disk. AC-07 owns durable
// worker leases; this guard only bounds upload work in the single Express process.
let uploading = false;
async function uploadImport(req, res, dependencies = {}) {
  const limits = dependencies.limits || importLimits();
  if (uploading) throw importError('IMPORT_BUSY', 409);
  uploading = true;
  let directory;
  let committed = false;
  let insertionStarted = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(importError('IMPORT_TIMEOUT', 422)), limits.timeoutMs);
  const disconnected = () => {
    if (!res.writableFinished) controller.abort(importError('IMPORT_CANCELLED', 400));
  };
  res.once('close', disconnected);
  try {
    await fsp.mkdir(limits.root, {recursive: true, mode: 0o700});
    const realRoot = await fsp.realpath(limits.root);
    const sameRoot = process.platform === 'win32'
      ? realRoot.toLowerCase() === limits.root.toLowerCase() : realRoot === limits.root;
    if (!sameRoot || (await fsp.lstat(limits.root)).isSymbolicLink()) {
      throw importError('IMPORT_CONFIGURATION', 503);
    }
    await requireDisk(limits.root, limits.archiveBytes + limits.extractedBytes, limits.reserveBytes);
    const id = randomUUID();
    directory = path.join(limits.root, id);
    await fsp.mkdir(directory, {mode: 0o700});
    const archive = path.join(directory, 'archive.7z');
    const metadata = await receiveArchive(req, archive, limits, controller.signal);
    const extracted = await (dependencies.extractArchive || extractArchive)(archive,
      path.join(directory, 'extracted'), limits, controller.signal);
    controller.signal.throwIfAborted();
    const now = new Date();
    const job = {
      _id: id, schemaVersion: 2, state: 'uploaded', revision: 1,
      createdAt: now, updatedAt: now, createdBy: String(req.staff._id),
      storageKey: id, archiveChecksum: metadata.checksum,
      archiveBytes: metadata.bytes, extractedBytes: extracted.bytes, extractedFiles: extracted.files,
    };
    await fsp.writeFile(path.join(directory, 'upload.json'), JSON.stringify(job), {flag: 'wx', mode: 0o600});
    controller.signal.throwIfAborted();
    // Files must be complete before a durable job becomes visible to a future worker.
    // A DB timeout can mean the insert committed: retain its receipt/files for
    // reconciliation rather than deleting the input of a potentially visible job.
    insertionStarted = true;
    await (dependencies.createJob || (value => ImportJob.create(value)))(job);
    committed = true;
    return importJobDto(job);
  } finally {
    clearTimeout(timer);
    res.removeListener('close', disconnected);
    try {
      if (directory && !committed && !insertionStarted) await fsp.rm(directory, {recursive: true, force: true});
    } finally { uploading = false; }
  }
}

module.exports = {receiveArchive, importJobDto, uploadImport};
