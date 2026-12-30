const path = require('node:path');

function importError(code, status = 422) {
  return Object.assign(new Error(code), {code, status});
}

function importLimits(env = process.env) {
  const integer = (name, fallback, max) => {
    const raw = env[name] ?? String(fallback);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max) {
      throw importError('IMPORT_CONFIGURATION', 503);
    }
    return Number(raw);
  };
  if (!env.IMPORT_UPLOAD_ROOT || !path.isAbsolute(env.IMPORT_UPLOAD_ROOT) ||
      !env.IMPORT_7Z_PATH || !path.isAbsolute(env.IMPORT_7Z_PATH)) {
    throw importError('IMPORT_CONFIGURATION', 503);
  }
  const root = path.resolve(env.IMPORT_UPLOAD_ROOT);
  const publicRoot = path.resolve(__dirname, '../public');
  const relative = path.relative(publicRoot, root);
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    throw importError('IMPORT_CONFIGURATION', 503);
  }
  return {
    root, executable: env.IMPORT_7Z_PATH,
    archiveBytes: integer('IMPORT_ARCHIVE_MAX_BYTES', 50 * 1024 ** 2, 50 * 1024 ** 2),
    extractedBytes: integer('IMPORT_EXTRACTED_MAX_BYTES', 300 * 1024 ** 2, 300 * 1024 ** 2),
    files: integer('IMPORT_MAX_FILES', 10000, 10000),
    timeoutMs: integer('IMPORT_TIMEOUT_MS', 120000, 600000),
    reserveBytes: integer('IMPORT_DISK_RESERVE_BYTES', 512 * 1024 ** 2, Number.MAX_SAFE_INTEGER),
  };
}

module.exports = {importError, importLimits};
