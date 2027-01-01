const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const http = require('node:http');
const {createHash} = require('node:crypto');
const {uploadImport} = require('../services/import-upload');
const {importError} = require('../services/import-limits');

test('streaming upload: strict multipart, checksum, cleanup, timeout, admission and ambiguous DB insert', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac06-upload-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const limits = {root, executable: process.execPath, archiveBytes: 1024, extractedBytes: 2048,
    files: 10, reserveBytes: 1, timeoutMs: 2000};
  const jobs = [];
  let extractFailure;
  let insertFailure;
  let blocked;
  const app = express();
  app.post('/', async (req, res) => {
    req.staff = {_id: 'server-staff-id', name: 'Сотрудник'};
    try {
      res.status(202).json(await uploadImport(req, res, {limits,
        extractArchive: async (_archive, _directory, _limits, signal, options) => {
          assert.deepEqual(options, {xmlOnly: true});
          if (blocked) await blocked(signal);
          if (extractFailure) throw extractFailure;
          return {bytes: 10, files: 2};
        }, createJob: async job => {
          if (insertFailure) throw insertFailure;
          jobs.push(job);
        }}));
    } catch (error) {res.status(error.status || 503).json({code: error.code || 'STORAGE_UNAVAILABLE'});}
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const form = (data = 'archive-bytes', name = 'file', filename = '../../client.7z') => {
    const body = new FormData();
    body.append(name, new Blob([data]), filename);
    return body;
  };
  const send = body => fetch(url, {method: 'POST', body});
  let response = await send(form());
  assert.equal(response.status, 202);
  const dto = await response.json();
  assert.equal(dto.createdBy, 'server-staff-id');
  assert.equal(dto.createdByName, 'Сотрудник');
  assert.equal(dto.history[0].actorName, 'Сотрудник');
  assert.equal(dto.state, 'uploaded');
  assert.equal(dto.canApply, false);
  assert.equal('storageKey' in dto, false);
  assert.equal(jobs[0].archiveChecksum, createHash('sha256').update('archive-bytes').digest('hex'));
  assert.equal(jobs[0].archiveBytes, 13);
  assert.equal(await fs.readFile(path.join(root, dto.id, 'archive.7z'), 'utf8'), 'archive-bytes');
  const initial = await fs.readdir(root);
  for (const body of [form('x', 'wrong'), form('x', 'file', 'a.zip'), form('x'.repeat(1025)), new FormData()]) {
    response = await send(body);
    assert.ok([400, 413, 415].includes(response.status), String(response.status));
    assert.deepEqual(await fs.readdir(root), initial);
  }
  for (const extra of ['file', 'field']) {
    const body = form();
    if (extra === 'file') body.append('file', new Blob(['extra']), 'b.7z'); else body.append('author', 'forged');
    assert.equal((await send(body)).status, 400);
    assert.deepEqual(await fs.readdir(root), initial);
  }
  response = await fetch(url, {method: 'POST', headers: {'content-type': 'multipart/form-data; boundary=broken'}, body: 'bad'});
  assert.equal(response.status, 400);
  assert.deepEqual(await fs.readdir(root), initial);
  extractFailure = importError('IMPORT_INVALID');
  assert.equal((await send(form())).status, 422);
  assert.deepEqual(await fs.readdir(root), initial);
  extractFailure = null;
  blocked = signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  limits.timeoutMs = 100;
  const pending = send(form());
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal((await send(form())).status, 409);
  assert.equal((await pending).status, 422);
  assert.deepEqual(await fs.readdir(root), initial);
  blocked = null;
  limits.timeoutMs = 2000;
  const interrupted = http.request(url, {method: 'POST', headers: {
    'content-type': 'multipart/form-data; boundary=interrupted',
  }});
  interrupted.on('error', () => {});
  interrupted.write('--interrupted\r\nContent-Disposition: form-data; name="file"; filename="a.7z"\r\n\r\npartial');
  const waitUntil = async condition => {
    const deadline = Date.now() + 1500;
    while (!await condition()) {
      assert.ok(Date.now() < deadline, 'upload cleanup did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await waitUntil(async () => (await fs.readdir(root)).length > initial.length);
  interrupted.destroy();
  await waitUntil(async () => (await fs.readdir(root)).length === initial.length);
  insertFailure = new Error('PRIVATE database host/path');
  response = await send(form());
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /PRIVATE/);
  const retained = (await fs.readdir(root)).filter(id => !initial.includes(id));
  assert.equal(retained.length, 1);
  const receipt = JSON.parse(await fs.readFile(path.join(root, retained[0], 'upload.json'), 'utf8'));
  assert.equal(receipt.archiveChecksum, jobs[0].archiveChecksum);
  assert.equal(jobs.length, 1);
});
