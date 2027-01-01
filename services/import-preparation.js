const {Worker} = require('node:worker_threads');
const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {extractArchive} = require('./import-archive');
const {importError} = require('./import-limits');

async function checksumArchive(file, maxBytes, signal) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file, {signal})) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw importError('IMPORT_LIMIT_EXCEEDED');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function verifyImportArchive(job, {limits, signal}) {
  signal.throwIfAborted();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(job.storageKey)) {
    throw importError('IMPORT_INPUT_INVALID');
  }
  const directory = path.join(limits.root, job.storageKey);
  const archive = path.join(directory, 'archive.7z');
  // realpath of the file checks all ancestors, including the configured root.
  const resolved = await fs.realpath(archive);
  if (path.relative(archive, resolved) !== '' || !(await fs.lstat(archive)).isFile()) {
    throw importError('IMPORT_INPUT_INVALID');
  }
  if (await checksumArchive(archive, limits.archiveBytes, signal) !== job.archiveChecksum) {
    throw importError('IMPORT_CHECKSUM_MISMATCH');
  }
  return archive;
}

async function prepareImport(job, {limits, priceTypeId, signal}) {
  const archive = await verifyImportArchive(job, {limits, signal});
  const directory = path.dirname(archive);
  // Each attempt owns its scratch path. A fenced-out worker never overwrites
  // another attempt or a shared prepared/report artifact.
  const scratch = await fs.mkdtemp(path.join(directory, 'prepare-'));
  try {
    const extractedDirectory = path.join(scratch, 'extracted');
    const extracted = await extractArchive(archive, extractedDirectory, limits, signal, {xmlOnly: true});
    if (await checksumArchive(archive, limits.archiveBytes, signal) !== job.archiveChecksum) {
      throw importError('IMPORT_CHECKSUM_MISMATCH');
    }
    const [importXml, offersXml] = await Promise.all(['import.xml', 'offers.xml'].map(name =>
      fs.readFile(path.join(extractedDirectory, extracted.root, name), {encoding: 'utf8', signal})));
    return await parseInThread({importXml, offersXml, priceTypeId}, signal);
  } finally {
    // scratch comes only from mkdtemp under the verified private job directory.
    if (path.dirname(path.resolve(scratch)) !== path.resolve(directory) || !path.basename(scratch).startsWith('prepare-')) {
      throw importError('IMPORT_INPUT_INVALID');
    }
    await fs.rm(scratch, {recursive: true, force: true});
  }
}

function parseInThread(input, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const thread = new Worker(path.join(__dirname, 'import-preparation-thread.js'), {
      workerData: input, resourceLimits: {maxOldGenerationSizeMb: 512},
    });
    let result;
    let failure;
    const abort = () => { failure = signal.reason; void thread.terminate(); };
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
    thread.on('message', value => { result = value; });
    thread.on('error', () => { failure ||= importError('IMPORT_PREPARATION_FAILED'); });
    thread.on('exit', code => {
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0 || !result) reject(importError('IMPORT_PREPARATION_FAILED'));
      else resolve(result);
    });
  });
}

module.exports = {prepareImport, parseInThread, verifyImportArchive};
