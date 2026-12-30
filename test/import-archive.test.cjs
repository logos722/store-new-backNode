const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {importLimits} = require('../services/import-limits');
const {archiveManifest, safeArchivePath, requireDisk, runArchive, verifyExtracted} = require('../services/import-archive');
const {Writable} = require('node:stream');

const limits = {files: 10000, extractedBytes: 300 * 1024 ** 2};
const entry = (name, size = 8, extra = '') =>
  `Path = ${name}\nSize = ${size}\nAttributes = A -rw-r--r--\nEncrypted = -\n${extra}`;
const minimal = entry('import.xml') + '\n' + entry('offers.xml');

test('import configuration requires private absolute paths and bounded integer budgets', () => {
  assert.throws(() => importLimits({}), {code: 'IMPORT_CONFIGURATION'});
  const env = {IMPORT_UPLOAD_ROOT: path.resolve('.tools/import-test'), IMPORT_7Z_PATH: process.execPath};
  assert.equal(importLimits(env).archiveBytes, 52428800);
  for (const root of [path.resolve('public'), path.resolve('public/images/imports'), 'relative']) {
    assert.throws(() => importLimits({...env, IMPORT_UPLOAD_ROOT: root}), {code: 'IMPORT_CONFIGURATION'});
  }
  for (const value of ['0', '-1', 'NaN', '1e3', '5000000000', '1.5', '']) {
    assert.throws(() => importLimits({...env, IMPORT_MAX_FILES: value}), {code: 'IMPORT_CONFIGURATION'});
  }
});

test('manifest accepts required XML without photos and rejects unsafe/ambiguous member metadata', () => {
  assert.deepEqual(archiveManifest(minimal, limits).entries.map(value => value.name), ['import.xml', 'offers.xml']);
  for (const name of ['../import.xml', '/import.xml', 'C:/import.xml', 'import_files/../x',
    'import_files\\..\\x', 'import_files/a:b', 'import_files//x', 'import_files/CON', 'import_files/a.',
    'import_files/a\nPath = import.xml', 'import_files/x*', 'unrelated.txt']) {
    assert.throws(() => safeArchivePath(name), undefined, name);
  }
  for (const listing of [minimal + '\n' + entry('import.xml'), minimal + '\n' + entry('IMPORT.XML'),
    minimal + '\n' + entry('import_files/a', 1, 'Symbolic Link = ../../target\n'),
    minimal + '\n' + entry('import_files/a', 1, 'Hard Link = import.xml\n'),
    minimal.replace('A -rw-r--r--', 'A lrwxrwxrwx'), minimal.replace('Encrypted = -', 'Encrypted = +'),
    minimal.replace('Size = 8', 'Size = -1'), minimal.replace('Size = 8', 'Size = 1\nSize = 8'),
    entry('import.xml'), minimal + '\n' + entry('import_files/a') + '\n' + entry('import_files/a/b')]) {
    assert.throws(() => archiveManifest(listing, limits), undefined, listing);
  }
  assert.throws(() => archiveManifest(minimal, {...limits, files: 1}), {code: 'IMPORT_LIMIT_EXCEEDED'});
  assert.throws(() => archiveManifest(minimal, {...limits, extractedBytes: 15}), {code: 'IMPORT_LIMIT_EXCEEDED'});
  assert.throws(() => archiveManifest(minimal + '\n' + entry('import_files/a/b/c'), {...limits, files: 4}),
    {code: 'IMPORT_LIMIT_EXCEEDED'});
  assert.throws(() => archiveManifest(minimal + '\n' + entry('import_files/A/x') + '\n' + entry('import_files/a/y'), limits),
    {code: 'IMPORT_DUPLICATE_PATH'});
});

test('subprocess stdout quotas, timeout, nonzero exit and unavailable utility fail safely', async () => {
  const signal = () => new AbortController().signal;
  assert.equal(await runArchive(process.execPath, ['-e', 'process.stdout.write("ok")'],
    {signal: signal(), maxBytes: 2}), 'ok');
  await assert.rejects(runArchive(process.execPath, ['-e', 'process.stdout.write("too much")'],
    {signal: signal(), maxBytes: 2}), {code: 'IMPORT_LIMIT_EXCEEDED'});
  await assert.rejects(runArchive(process.execPath, ['-e', 'process.exit(2)'],
    {signal: signal(), maxBytes: 2}), {code: 'IMPORT_INVALID'});
  await assert.rejects(runArchive(path.resolve('missing-archive-executable'), [],
    {signal: signal(), maxBytes: 2}), {code: 'IMPORT_ARCHIVER_UNAVAILABLE'});
  const diskError = new Writable({write(_chunk, _encoding, callback) {
    callback(Object.assign(new Error('disk error'), {code: 'ENOSPC'}));
  }});
  await assert.rejects(runArchive(process.execPath, ['-e', 'process.stdout.write("ok")'],
    {signal: signal(), maxBytes: 2, output: diskError}), {code: 'ENOSPC'});
  const controller = new AbortController();
  const pending = runArchive(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
    {signal: controller.signal, maxBytes: 2});
  setTimeout(() => controller.abort(Object.assign(new Error('timeout'), {code: 'IMPORT_TIMEOUT'})), 100);
  await assert.rejects(pending, {code: 'IMPORT_TIMEOUT'});
});

test('disk reserve and actual tree check reject disk exhaustion, extra files and changed lengths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac06-tree-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  await assert.rejects(requireDisk(root, Number.MAX_SAFE_INTEGER, 1), {code: 'IMPORT_DISK_FULL'});
  const manifest = archiveManifest(minimal, limits);
  for (const name of ['import.xml', 'offers.xml']) await fs.writeFile(path.join(root, name), '12345678');
  await verifyExtracted(root, manifest);
  await fs.writeFile(path.join(root, 'offers.xml'), 'short');
  await assert.rejects(verifyExtracted(root, manifest), {code: 'IMPORT_INVALID'});
  await fs.writeFile(path.join(root, 'offers.xml'), '12345678');
  await fs.writeFile(path.join(root, 'extra'), '');
  await assert.rejects(verifyExtracted(root, manifest), {code: 'IMPORT_UNEXPECTED_FILE'});
  await fs.unlink(path.join(root, 'extra'));
  await fs.unlink(path.join(root, 'offers.xml'));
  await fs.link(path.join(root, 'import.xml'), path.join(root, 'offers.xml'));
  await assert.rejects(verifyExtracted(root, manifest), {code: 'IMPORT_UNSAFE_ENTRY'});
});
