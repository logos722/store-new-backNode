const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {importError} = require('./import-limits');

const signature = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);

async function requireDisk(directory, bytes, reserveBytes) {
  const disk = await fsp.statfs(directory, {bigint: true});
  if (disk.bavail * disk.bsize < BigInt(bytes) + BigInt(reserveBytes)) {
    throw importError('IMPORT_DISK_FULL', 503);
  }
}

function safeArchivePath(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[:\x00-\x1f\x7f*?]/.test(value)) {
    throw importError('IMPORT_UNSAFE_PATH');
  }
  value = value.replace(/\\/g, '/');
  const parts = value.split('/');
  if (parts.length > 32 || parts.some(part => !part || part === '.' || part === '..' ||
      /[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw importError('IMPORT_UNSAFE_PATH');
  }
  const relative = parts[0] === '1cbitrix' ? parts.slice(1).join('/') : value;
  if (value !== '1cbitrix' && !['import.xml', 'offers.xml'].includes(relative) &&
      relative.split('/')[0] !== 'import_files') {
    throw importError('IMPORT_UNEXPECTED_FILE');
  }
  return value;
}

function archiveManifest(listing, limits) {
  const allowedKeys = new Set(['Path', 'Size', 'Packed Size', 'Modified', 'Created', 'Accessed',
    'Attributes', 'CRC', 'Encrypted', 'Method', 'Block', 'Folder']);
  const entries = [];
  const seen = new Set();
  let total = 0;
  for (const block of listing.trim().split(/\r?\n\r?\n/)) {
    const fields = {};
    for (const line of block.split(/\r?\n/)) {
      const separator = line.indexOf(' = ');
      const key = line.slice(0, separator);
      if (separator < 0 || !allowedKeys.has(key) || Object.hasOwn(fields, key)) {
        throw importError('IMPORT_UNSAFE_ENTRY');
      }
      fields[key] = line.slice(separator + 3);
    }
    const name = safeArchivePath(fields.Path);
    if (seen.has(name.toLowerCase())) throw importError('IMPORT_DUPLICATE_PATH');
    seen.add(name.toLowerCase());
    // POSIX symlinks and special nodes are never treated as regular files.
    const attributes = fields.Attributes;
    if (typeof attributes !== 'string' || !/^[ADRHSAI_ .-]*(?:[d-][rwxstST-]{9})?$/.test(attributes) ||
        fields.Encrypted === '+') {
      throw importError('IMPORT_UNSAFE_ENTRY');
    }
    const directory = attributes.startsWith('D') || fields.Folder === '+';
    if (!/^\d+$/.test(fields.Size) || !Number.isSafeInteger(Number(fields.Size))) {
      throw importError('IMPORT_UNSAFE_ENTRY');
    }
    const size = Number(fields.Size);
    const relative = name.startsWith('1cbitrix/') ? name.slice('1cbitrix/'.length) : name;
    const allowedDirectory = name === '1cbitrix' || relative === 'import_files' || relative.startsWith('import_files/');
    if (directory && (size !== 0 || !allowedDirectory)) {
      throw importError('IMPORT_UNEXPECTED_FILE');
    }
    if (!directory && (name === '1cbitrix' || relative === 'import_files' || fields.Encrypted !== '-')) {
      throw importError('IMPORT_UNSAFE_ENTRY');
    }
    total += size;
    entries.push({name, size, directory});
    if (entries.length > limits.files || total > limits.extractedBytes) {
      throw importError('IMPORT_LIMIT_EXCEEDED', 413);
    }
  }
  // Select one layout before extraction. A wrapper cannot override root XML/media.
  const root = entries.some(entry => entry.name === '1cbitrix' || entry.name.startsWith('1cbitrix/')) ? '1cbitrix' : '';
  if (root && entries.some(entry => entry.name !== root && !entry.name.startsWith(root + '/'))) {
    throw importError('IMPORT_AMBIGUOUS_ROOT');
  }
  const fileNames = new Set(entries.filter(entry => !entry.directory).map(entry => entry.name.toLowerCase()));
  const allPaths = new Map(entries.map(entry => [entry.name.toLowerCase(), entry.name]));
  const implicitDirectories = [];
  for (const entry of entries) {
    const parts = entry.name.split('/');
    for (let count = 1; count < parts.length; count++) {
      const directory = parts.slice(0, count).join('/');
      const key = directory.toLowerCase();
      if (fileNames.has(key) || allPaths.has(key) && allPaths.get(key) !== directory) {
        throw importError('IMPORT_DUPLICATE_PATH');
      }
      if (!allPaths.has(key)) {
        allPaths.set(key, directory);
        implicitDirectories.push({name: directory, size: 0, directory: true});
        if (allPaths.size > limits.files) throw importError('IMPORT_LIMIT_EXCEEDED', 413);
      }
    }
  }
  entries.push(...implicitDirectories);
  const prefix = root ? root + '/' : '';
  if (!['import.xml', 'offers.xml'].every(name => entries.some(entry => entry.name === prefix + name && !entry.directory))) {
    throw importError('IMPORT_XML_REQUIRED');
  }
  return {entries, total, root};
}

async function runArchive(executable, args, {signal, output, maxBytes}) {
  signal.throwIfAborted();
  const child = spawn(executable, args, {shell: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']});
  let failure;
  const stop = () => { failure = signal.reason; child.kill('SIGKILL'); };
  signal.addEventListener('abort', stop, {once: true});
  const closed = new Promise((resolve, reject) => {
    child.once('error', () => { failure = importError('IMPORT_ARCHIVER_UNAVAILABLE', 503); });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (failure) reject(failure);
      else if (code !== 0) reject(importError('IMPORT_INVALID'));
      else resolve();
    });
  });
  // Observe immediately: a stream failure and process exit can happen in either order.
  closed.catch(() => {});
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes > 65536) { failure = importError('IMPORT_LIMIT_EXCEEDED', 413); child.kill('SIGKILL'); }
  });
  let bytes = 0;
  const chunks = [];
  const bounded = new Transform({transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > maxBytes) return callback(importError('IMPORT_LIMIT_EXCEEDED', 413));
    if (!output) chunks.push(chunk);
    callback(null, chunk);
  }});
  try {
    const sink = output || new (require('node:stream').Writable)({write(_chunk, _encoding, callback) {callback();}});
    await pipeline(child.stdout, bounded, sink, {signal});
    await closed;
  } catch (error) {
    child.kill('SIGKILL');
    await closed.catch(() => {});
    throw signal.aborted ? signal.reason : error;
  }
  return output ? bytes : Buffer.concat(chunks).toString('utf8');
}

async function verifyExtracted(directory, manifest) {
  const expected = new Map(manifest.entries.filter(entry => !entry.directory).map(entry => [entry.name, entry.size]));
  const directories = new Set(manifest.entries.filter(entry => entry.directory).map(entry => entry.name));
  const walk = async (current, prefix = '') => {
    for (const name of await fsp.readdir(current)) {
      const relative = prefix + name;
      safeArchivePath(relative);
      const file = path.join(current, name);
      const info = await fsp.lstat(file);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || info.nlink > 1 && info.isFile()) {
        throw importError('IMPORT_UNSAFE_ENTRY');
      }
      if (info.isDirectory()) {
        if (!directories.has(relative)) throw importError('IMPORT_UNEXPECTED_FILE');
        await walk(file, relative + '/');
      }
      else {
        if (expected.get(relative) !== info.size) throw importError('IMPORT_INVALID');
        expected.delete(relative);
      }
    }
  };
  await walk(directory);
  if (expected.size) throw importError('IMPORT_INVALID');
}

async function extractArchive(archive, directory, limits, signal, {xmlOnly = false} = {}) {
  const handle = await fsp.open(archive, 'r');
  try {
    const header = Buffer.alloc(6);
    await handle.read(header, 0, 6, 0);
    if (!header.equals(signature)) throw importError('UNSUPPORTED_FORMAT', 415);
  } finally { await handle.close(); }
  const common = ['-t7z', '-p', '-bd', '-sccUTF-8'];
  const listing = await runArchive(limits.executable, ['l', '-slt', '-ba', ...common, '--', archive],
    {signal, maxBytes: Math.min(16 * 1024 ** 2, limits.files * 2048)});
  const manifest = archiveManifest(listing, limits);
  // Validate every member and the complete expanded budget before selecting XML.
  // ERP import does not consume archive photos; spawning 7z for each solid member
  // repeatedly decompresses the same blocks and delays both upload and preparation.
  const prefix = manifest.root ? manifest.root + '/' : '';
  const selected = xmlOnly ? {
    ...manifest,
    entries: manifest.entries.filter(entry =>
      entry.name === prefix + 'import.xml' || entry.name === prefix + 'offers.xml' ||
      entry.directory && entry.name === manifest.root),
  } : manifest;
  await requireDisk(path.dirname(directory), manifest.total, limits.reserveBytes);
  await fsp.mkdir(directory, {mode: 0o700});
  for (const entry of selected.entries) {
    signal.throwIfAborted();
    const destination = path.join(directory, entry.name);
    if (entry.directory) {
      await fsp.mkdir(destination, {recursive: true, mode: 0o700});
      continue;
    }
    await requireDisk(directory, entry.size, limits.reserveBytes);
    await fsp.mkdir(path.dirname(destination), {recursive: true, mode: 0o700});
    // 7z never writes paths or creates links: only stdout for one exact approved member.
    // Node creates every destination with exclusive open, and enforces the declared size.
    const output = fs.createWriteStream(destination, {flags: 'wx', mode: 0o600});
    const bytes = await runArchive(limits.executable,
      ['x', '-so', '-spd', '-mmt=1', ...common, '--', archive, entry.name],
      {signal, output, maxBytes: entry.size});
    if (bytes !== entry.size) throw importError('IMPORT_INVALID');
  }
  await verifyExtracted(directory, selected);
  return {files: manifest.entries.filter(entry => !entry.directory).length, bytes: manifest.total, root: manifest.root};
}

module.exports = {requireDisk, safeArchivePath, archiveManifest, runArchive, verifyExtracted, extractArchive};
