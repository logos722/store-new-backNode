const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {importPagination, importJobDto, cancelImport} = require('../services/import-jobs');
const {ImportJob} = require('../models/catalog-storage.model');
const {parseInThread} = require('../services/import-preparation');
const {startImportWorker} = require('../services/import-worker');
const {execFileSync} = require('node:child_process');

test('import pagination is bounded and rejects repeated, nested and unknown fields before IO', async t => {
  assert.deepEqual(importPagination({}), {page: 1, limit: 20, offset: 0});
  assert.deepEqual(importPagination({page: '10000', limit: '100'}), {page: 10000, limit: 100, offset: 999900});
  for (const query of [{page: ['1', '2']}, {page: {}}, {page: '0'}, {limit: '101'},
    {page: '1e2'}, {page: '10001'}, {limit: ''}, {state: 'ready'}]) {
    assert.throws(() => importPagination(query), {code: 'INVALID_QUERY'});
  }
  t.mock.method(ImportJob, 'findOneAndUpdate', () => {throw new Error('unexpected IO');});
  for (const body of [null, [], {}, {revision: 0}, {revision: '1'}, {revision: 1, actor: 'spoofed'}]) {
    await assert.rejects(cancelImport('id', body, 'staff'), {code: 'INVALID_BODY'});
  }
});

test('job DTO exposes durable lifecycle without paths, checksum, XML or lease tokens', () => {
  const dto = importJobDto({_id: 'job', state: 'failed', revision: 3,
    storageKey: '/private', archiveChecksum: 'secret', leaseOwner: 'token',
    errorCode: 'IMPORT_INVALID', validation: {products: 2}, history: [
      {state: 'uploaded', at: new Date(), actor: 'staff'},
    ]});
  assert.equal(dto.canApply, false);
  assert.equal(dto.error.code, 'IMPORT_INVALID');
  assert.equal(dto.progress.processed, 2);
  assert.equal(dto.history[0].actor, 'staff');
  assert.doesNotMatch(JSON.stringify(dto), /private|secret|token|storageKey|archiveChecksum|leaseOwner/);
});

test('real parser runs off the main loop, validates XML and can be terminated', async () => {
  const [importXml, offersXml] = await Promise.all(['import.xml', 'offers.xml'].map(name =>
    fs.readFile(path.join(__dirname, 'fixtures/commerceml', name), 'utf8')));
  const input = {importXml, offersXml, priceTypeId: 'retail'};
  const parsed = await parseInThread(input, new AbortController().signal);
  assert.equal(parsed.products, 1);
  assert.equal(parsed.errorCount, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.issues[0].code, 'ARTICLE_MISSING');
  assert.ok((await parseInThread({...input, offersXml: '<broken'}, new AbortController().signal)).errorCount > 0);
  const controller = new AbortController();
  const pending = parseInThread(input, controller.signal);
  controller.abort(new Error('stopping'));
  await assert.rejects(pending, /stopping/);
});

test('worker stays disabled without explicit opt in', async () => {
  await startImportWorker({env: {}, run: () => {throw new Error('unexpected worker');}})();
});

test('importing app with worker enabled does not connect, listen or start worker', () => {
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const mongoose = require('mongoose');
    mongoose.connect = () => { throw new Error('unexpected connection'); };
    require('./services/import-worker').startImportWorker = () => { throw new Error('unexpected worker'); };
    require('node:http').Server.prototype.listen = () => { throw new Error('unexpected listen'); };
    assert.equal(typeof require('./app'), 'function');
  `], {cwd: path.resolve(__dirname, '..'), env: {...process.env, IMPORT_WORKER_ENABLED: 'true'}, stdio: 'pipe', timeout: 5000});
});
