const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {randomUUID, createHash} = require('node:crypto');
const {prepareImport} = require('../services/import-preparation');

for (const layout of ['', '1cbitrix']) test(`preparation verifies ${layout || 'flat'} archive and re-extracts into isolated scratch on each attempt`, {
  skip: !process.env.TEST_7Z_PATH,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac07-prepare-'));
  t.after(async () => {
    const target = path.resolve(root);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('ac07-prepare-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  const id = randomUUID();
  const directory = path.join(root, id);
  await fs.mkdir(directory);
  const archive = path.join(directory, 'archive.7z');
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, layout), {recursive: true});
  for (const name of ['import.xml', 'offers.xml']) {
    await fs.copyFile(path.join(__dirname, 'fixtures/commerceml', name), path.join(source, layout, name));
  }
  execFileSync(process.env.TEST_7Z_PATH, ['a', '-t7z', archive, layout || 'import.xml', ...(layout ? [] : ['offers.xml'])], {
    cwd: source, stdio: 'pipe', windowsHide: true,
  });
  const checksum = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  const job = {storageKey: id, archiveChecksum: checksum};
  const controller = new AbortController();
  const options = {priceTypeId: 'retail', signal: controller.signal, limits: {
    root, executable: process.env.TEST_7Z_PATH, archiveBytes: 1024 ** 2, extractedBytes: 1024 ** 2,
    files: 100, reserveBytes: 1024,
  }};
  for (let attempt = 0; attempt < 2; attempt++) {
    const prepared = await prepareImport(job, options);
    assert.equal(prepared.products, 1);
    assert.equal(prepared.errorCount, 0);
    assert.equal(prepared.rows.length, 1);
    assert.equal(prepared.issues[0].code, 'ARTICLE_MISSING');
    assert.deepEqual(await fs.readdir(directory), ['archive.7z']);
  }
  await assert.rejects(prepareImport({...job, storageKey: '../escape'}, options), {code: 'IMPORT_INPUT_INVALID'});
  await fs.appendFile(archive, 'tampered');
  await assert.rejects(prepareImport(job, options), {code: 'IMPORT_CHECKSUM_MISMATCH'});
  controller.abort(new Error('stopped'));
  await assert.rejects(prepareImport(job, options), /stopped/);
  assert.deepEqual(await fs.readdir(directory), ['archive.7z']);
});
