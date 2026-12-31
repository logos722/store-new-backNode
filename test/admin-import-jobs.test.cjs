const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Staff, StaffSession} = require('../models/staff.model');
const {ImportJob, ImportReportItem, CatalogState} = require('../models/catalog-storage.model');
const {digestToken} = require('../services/staff-session');
const app = require('../app');

test('import history/detail/cancel HTTP boundary validates, serializes and protects private jobs', async t => {
  const keys = ['PUBLIC_URL', 'NODE_ENV'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.PUBLIC_URL = 'http://shop.example.test';
  process.env.NODE_ENV = 'test';
  const token = 'a'.repeat(43), csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
    {staffId: staff._id, expiresAt: new Date(Date.now() + 60000), sessionVersion: 1, csrfToken: csrf} : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const job = {_id: 'job-1', schemaVersion: 2, state: 'uploaded', revision: 1, createdAt: new Date(),
    createdBy: 'staff', updatedAt: new Date(), storageKey: '/private', archiveChecksum: 'hidden', leaseOwner: 'secret'};
  let reads = 0, writes = 0;
  t.mock.method(ImportJob, 'findOne', filter => {reads++; return {lean: async () => filter._id === job._id ? job : null};});
  t.mock.method(ImportJob, 'find', () => {
    reads++;
    const query = {sort: () => query, skip: () => query, limit: () => query, lean: async () => [job]};
    return query;
  });
  t.mock.method(ImportJob, 'countDocuments', async () => 1);
  t.mock.method(ImportJob, 'findOneAndUpdate', (filter, update) => {
    writes++; assert.equal(filter.revision, 1);
    assert.equal(update.$push.history.actor, staff._id);
    return {lean: async () => ({...job, state: 'cancelled', revision: 2})};
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin/imports`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf};
  for (const actor of [{}, {authorization: 'Bearer buyer-token'}]) {
    for (const url of ['', '/job-1', '/job-1/report']) assert.equal((await fetch(base + url, {headers: actor})).status, 401);
    for (const action of ['cancel', 'review', 'recalculate', 'apply']) {
      assert.equal((await fetch(base + '/job-1/' + action, {method: 'POST', headers: actor})).status, 401);
    }
  }
  assert.equal((await fetch(base + '/job-1/cancel', {method: 'POST', headers: {...headers, 'x-csrf-token': 'wrong'}})).status, 403);
  for (const action of ['review', 'recalculate', 'apply']) {
    assert.equal((await fetch(base + '/job-1/' + action, {method: 'POST', headers: {...headers, 'x-csrf-token': 'wrong'}})).status, 403);
    assert.equal((await fetch(base + '/job-1/' + action + '?unknown=1', {method: 'POST', headers})).status, 400);
    assert.equal((await fetch(base + '/job-1/' + action, {method: 'POST', headers: {...headers,
      'content-type': 'application/json'}, body: '{}'})).status, 400);
  }
  assert.equal((await fetch(base + '/job-1/report?limit=101', {headers})).status, 400);
  for (const query of ['?limit=101', '?page=1&page=2', '?actor=client', '?page=1e2']) {
    assert.equal((await fetch(base + query, {headers})).status, 400);
  }
  assert.equal(reads, 0); assert.equal(writes, 0);
  for (const url of ['', '/job-1']) {
    const response = await fetch(base + url, {headers});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json();
    assert.equal(body.contractVersion, 1);
    assert.doesNotMatch(JSON.stringify(body), /hidden|secret|storageKey|archiveChecksum|leaseOwner/);
  }
  assert.equal((await fetch(base + '/missing', {headers})).status, 404);
  for (const body of ['{', '{}', '{"revision":1,"actor":"client"}', '{"revision":"1"}']) {
    assert.equal((await fetch(base + '/job-1/cancel', {method: 'POST',
      headers: {...headers, 'content-type': 'application/json'}, body})).status, 400);
  }
  assert.equal(writes, 0);
  const response = await fetch(base + '/job-1/cancel', {method: 'POST',
    headers: {...headers, 'content-type': 'application/json'}, body: '{"revision":1}'});
  assert.equal(response.status, 202);
  assert.equal((await response.json()).job.state, 'cancelled');
  assert.equal(writes, 1);
  Object.assign(job, {state: 'ready', reportVersion: '12345678-1234-4234-8234-123456789012', baseImportId: 'base',
    report: {summary: {new: 1, missing: 0, changed: 0, unchanged: 0, errors: 0, warnings: 0}, total: 1}});
  t.mock.method(CatalogState, 'findOne', () => ({lean: async () => ({activeImportId: 'base'})}));
  t.mock.method(ImportReportItem, 'find', () => {
    const query = {sort: () => query, skip: () => query, limit: () => query,
      lean: async () => [{item: {externalId: 'product', change: 'new', fields: [], issues: []}, row: {private: true}}]};
    return query;
  });
  t.mock.method(ImportJob, 'updateOne', async (filter, update) => {
    assert.equal(filter.reportVersion, job.reportVersion);
    assert.equal(update.$set.reviewedBy, staff._id);
    Object.assign(job, update.$set); job.revision++;
    return {matchedCount: 1};
  });
  const reportResponse = await fetch(base + '/job-1/report', {headers});
  assert.equal(reportResponse.status, 200);
  assert.equal(reportResponse.headers.get('cache-control'), 'private, no-store');
  const report = await reportResponse.json();
  assert.equal(report.total, 1); assert.equal(report.canApply, false);
  assert.doesNotMatch(JSON.stringify(report), /hidden|secret|storageKey|archiveChecksum|leaseOwner|private/);
  const reviewed = await fetch(base + '/job-1/review', {method: 'POST', headers: {...headers,
    'content-type': 'application/json'}, body: JSON.stringify({reportVersion: report.reportVersion})});
  assert.equal(reviewed.status, 200);
  assert.equal((await reviewed.json()).reportVersion, report.reportVersion);
  assert.equal((await (await fetch(base + '/job-1/report', {headers})).json()).canApply, true);
  t.mock.method(CatalogState, 'findOne', () => ({lean: async () => ({activeImportId: 'new-base'})}));
  const stale = await fetch(base + '/job-1/review', {method: 'POST', headers: {...headers,
    'content-type': 'application/json'}, body: JSON.stringify({reportVersion: report.reportVersion})});
  assert.equal(stale.status, 409); assert.equal((await stale.json()).error.code, 'REPORT_STALE');
  t.mock.method(ImportJob, 'findOne', () => {throw new Error('/private Mongo URI');});
  const failed = await fetch(base + '/job-1', {headers});
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error.code, 'STORAGE_UNAVAILABLE');
});
