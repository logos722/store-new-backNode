const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {Staff, StaffSession} = require('../models/staff.model');
const {ImportJob} = require('../models/catalog-storage.model');
const {digestToken} = require('../services/staff-session');
const {randomBytes} = require('node:crypto');
const app = require('../app');

test('imports HTTP boundary denies anonymous/customer/CSRF before IO and keeps metadata private', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac06-http-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const keys = ['PUBLIC_URL', 'NODE_ENV', 'IMPORT_UPLOAD_ROOT', 'IMPORT_7Z_PATH'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.PUBLIC_URL = 'http://shop.example.test';
  process.env.NODE_ENV = 'test';
  process.env.IMPORT_UPLOAD_ROOT = path.join(root, 'private');
  process.env.IMPORT_7Z_PATH = process.env.TEST_7Z_PATH || process.execPath;
  const token = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
    {staffId: staff._id, expiresAt: new Date(Date.now() + 60000), sessionVersion: 1, csrfToken: csrf} : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const jobs = [];
  t.mock.method(ImportJob, 'create', async job => {
    await new ImportJob(job).validate();
    jobs.push(job);
    return job;
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf};
  for (const actor of [{}, {authorization: 'Bearer buyer-token'}]) {
    for (const [method, url] of [['POST', '/api/admin/imports'], ['GET', '/api/admin/imports/id/report'],
      ['GET', '/api/admin/imports/id'], ['GET', '/api/admin/imports']]) {
      const response = await fetch(base + url, {method, headers: actor});
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }
  }
  assert.deepEqual(await fs.readdir(root), []);
  let response = await fetch(base + '/api/admin/imports', {method: 'POST', headers: {...headers, 'x-csrf-token': 'wrong'}});
  assert.equal(response.status, 403);
  response = await fetch(base + '/api/admin/imports?actor=injected', {method: 'POST', headers});
  assert.equal(response.status, 400);
  response = await fetch(base + '/api/admin/imports', {method: 'POST', headers: {...headers, 'content-type': 'application/json'}, body: '{}'});
  assert.equal(response.status, 415);
  assert.equal(jobs.length, 0);
  assert.deepEqual(await fs.readdir(root), []);
  const form = bytes => {
    const body = new FormData();
    body.append('file', new Blob([bytes]), 'catalog.7z');
    return body;
  };
  response = await fetch(base + '/api/admin/imports', {method: 'POST', headers, body: form('wrong-format')});
  assert.equal(response.status, 415);
  assert.deepEqual(await fs.readdir(process.env.IMPORT_UPLOAD_ROOT), []);
  for (const [diskCode, responseCode] of [['ENOSPC', 'IMPORT_DISK_FULL'], ['EDQUOT', 'IMPORT_DISK_FULL'],
    ['EIO', 'STORAGE_UNAVAILABLE']]) {
    const diskProbe = t.mock.method(fs, 'statfs', async () => {
      throw Object.assign(new Error('PRIVATE storage details'), {code: diskCode});
    });
    try {
      response = await fetch(base + '/api/admin/imports', {method: 'POST', headers, body: form('fixture')});
      assert.equal(response.status, 503);
      const error = await response.json();
      assert.equal(error.error.code, responseCode);
      assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
    } finally {diskProbe.mock.restore();}
  }
  if (process.env.TEST_7Z_PATH) {
    const archive = path.join(root, 'fixture.7z');
    execFileSync(process.env.TEST_7Z_PATH, ['a', '-t7z', archive, 'import.xml', 'offers.xml'],
      {cwd: path.join(__dirname, 'fixtures/commerceml'), stdio: 'pipe'});
    for (const role of ['staff', 'admin']) {
      staff.role = role;
      if (role === 'admin') {
        const photos = path.join(root, 'large-source/import_files');
        await fs.mkdir(photos, {recursive: true});
        for (const name of ['import.xml', 'offers.xml']) {
          await fs.copyFile(path.join(__dirname, 'fixtures/commerceml', name), path.join(root, 'large-source', name));
        }
        await fs.writeFile(path.join(photos, 'photo.jpg'), randomBytes(300 * 1024));
        execFileSync(process.env.TEST_7Z_PATH, ['a', '-t7z', archive, '.'],
          {cwd: path.join(root, 'large-source'), stdio: 'pipe'});
        assert.ok((await fs.stat(archive)).size > 256 * 1024);
      }
      response = await fetch(base + '/api/admin/imports', {method: 'POST', headers, body: form(await fs.readFile(archive))});
      assert.equal(response.status, 202, await response.clone().text());
      const dto = await response.json();
      assert.equal(dto.contractVersion, 1);
      assert.equal(dto.job.state, 'uploaded');
      assert.equal(dto.job.canApply, false);
      assert.equal(dto.job.createdBy, staff._id);
      assert.doesNotMatch(JSON.stringify(dto), /storageKey|archiveChecksum|private|fixture\.7z/);
      assert.ok(await fs.readFile(path.join(process.env.IMPORT_UPLOAD_ROOT, dto.job.id, 'extracted/import.xml')));
    }
    assert.equal(jobs.length, 2);
  }
  response = await fetch(base + '/images/' + (jobs[0]?._id || 'missing'));
  assert.equal(response.status, 404);
});
