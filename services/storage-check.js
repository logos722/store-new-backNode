const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {importLimits, importError} = require('./import-limits');
const {requireDisk} = require('./import-archive');
const {mediaRoot, MAX_BYTES} = require('./media');

const execute = promisify(execFile);
const contains = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

async function checkDirectory(root, bytes, reserveBytes) {
  // Do not create the configured root: a missing mount must fail startup.
  const real = await fs.realpath(root);
  const same = process.platform === 'win32' ? real.toLowerCase() === root.toLowerCase() : real === root;
  if (!same || !(await fs.lstat(root)).isDirectory() || contains(path.resolve(__dirname, '..'), real)) {
    throw importError('STORAGE_CONFIGURATION', 503);
  }
  await requireDisk(root, bytes, reserveBytes);
  const probe = await fs.mkdtemp(path.join(root, '.storage-check-'));
  try {await fs.writeFile(path.join(probe, 'probe'), '', {flag: 'wx', mode: 0o600});}
  finally {await fs.rm(probe, {recursive: true, force: true});}
}

async function checkStorage(env = process.env) {
  const imports = Boolean(env.IMPORT_UPLOAD_ROOT || env.IMPORT_7Z_PATH || env.IMPORT_WORKER_ENABLED === 'true');
  const media = Boolean(env.MEDIA_ROOT);
  const limits = imports ? importLimits(env) : null;
  const assets = media ? mediaRoot(env) : null;
  if (limits && assets && (contains(limits.root, assets) || contains(assets, limits.root))) {
    throw importError('STORAGE_CONFIGURATION', 503);
  }
  if (env.IMPORT_WORKER_ENABLED === 'true' &&
      (!env.COMMERCE_ML_PRICE_TYPE_ID?.trim() || env.COMMERCE_ML_PRICE_TYPE_ID.length > 200)) {
    throw importError('IMPORT_CONFIGURATION', 503);
  }
  if (limits) {
    try {
      const {stdout} = await execute(limits.executable, ['i'], {timeout: 5000, maxBuffer: 65536, windowsHide: true});
      if (!/7-Zip|7z(?:ip)?\s/i.test(stdout)) throw new Error('Invalid utility');
    } catch {throw importError('IMPORT_ARCHIVER_UNAVAILABLE', 503);}
    // Upload and worker scratch can coexist, as can the media decoder.
    await checkDirectory(limits.root, limits.archiveBytes + 2 * limits.extractedBytes + 2 * MAX_BYTES, limits.reserveBytes);
  }
  if (assets) await checkDirectory(assets, 2 * MAX_BYTES, 512 * 1024 ** 2);
  return {imports, media};
}

module.exports = {checkStorage};
