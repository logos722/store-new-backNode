const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {checkStorage} = require('../services/storage-check');

test('storage preflight keeps disabled features optional and validates private durable roots', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac21-storage-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  assert.deepEqual(await checkStorage({}), {imports: false, media: false});
  assert.deepEqual(await checkStorage({MEDIA_ROOT: root}), {imports: false, media: true});
  assert.deepEqual(await fs.readdir(root), []);
  await assert.rejects(checkStorage({MEDIA_ROOT: path.join(root, 'missing')}), {code: 'ENOENT'});
  await assert.rejects(checkStorage({MEDIA_ROOT: path.resolve('public')}), {code: 'STORAGE_UNAVAILABLE'});
  await assert.rejects(checkStorage({IMPORT_UPLOAD_ROOT: root}), {code: 'IMPORT_CONFIGURATION'});
  await assert.rejects(checkStorage({IMPORT_WORKER_ENABLED: 'true'}), {code: 'IMPORT_CONFIGURATION'});
  await assert.rejects(checkStorage({IMPORT_UPLOAD_ROOT: root, IMPORT_7Z_PATH: path.join(root, 'missing')}),
    {code: 'IMPORT_ARCHIVER_UNAVAILABLE'});
  const config = {IMPORT_UPLOAD_ROOT: root, IMPORT_7Z_PATH: process.execPath};
  await assert.rejects(checkStorage({...config, MEDIA_ROOT: path.join(root, 'nested')}), {code: 'STORAGE_CONFIGURATION'});
  await assert.rejects(checkStorage({...config, IMPORT_WORKER_ENABLED: 'true'}), {code: 'IMPORT_CONFIGURATION'});
  const disk = t.mock.method(fs, 'statfs', async () => ({bavail: 0n, bsize: 4096n}));
  try {await assert.rejects(checkStorage({MEDIA_ROOT: root}), {code: 'IMPORT_DISK_FULL'});}
  finally {disk.mock.restore();}
  if (process.platform !== 'win32') {
    const link = root + '-link';
    await fs.symlink(root, link);
    try {await assert.rejects(checkStorage({MEDIA_ROOT: link}), {code: 'STORAGE_CONFIGURATION'});}
    finally {await fs.unlink(link);}
  }
});
