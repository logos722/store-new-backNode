const {test} = require('node:test');
const assert = require('node:assert/strict');
const {validDraftPatch, revision} = require('../services/catalog-content');
const {ProductCard, CatalogState} = require('../models/catalog-storage.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const app = require('../app');

test('editor content preserves exact types and rejects nested ownership/ERP fields', () => {
  assert.ok(validDraftPatch({name: '', description: '', categoryId: null, attributes: [], gallery: []}));
  for (const draft of [null, [], {}, {name: null}, {description: 123}, {name: 'x'.repeat(301)},
    {description: 'x'.repeat(20001)}, {categoryId: ''}, {attributes: null}, {gallery: null},
    {price: 5}, {externalId: 'other'}, {gallery: [{assetId: 'a', alt: false}]},
    {gallery: [{assetId: 'a', productExternalId: 'other'}]},
    {attributes: [{definitionId: 'd', type: 'number', value: '2'}]},
    {attributes: [{definitionId: 'd', type: 'bool', value: 1}]},
    {attributes: [{definitionId: 'd', type: 'text', value: 'v', unit: 'm'}]},
    {attributes: [{definitionId: 'd', type: 'number', value: Infinity}]},
    {attributes: [{definitionId: 'd', type: 'enum', value: {id: 'option'}}]},
    {gallery: [{assetId: 'a'}, {assetId: 'a'}]}]) assert.equal(validDraftPatch(draft), false, JSON.stringify(draft));
  for (const value of ['1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER, NaN]) assert.equal(revision(value), false);
});

test('admin product HTTP validation rejects malformed requests before catalog IO', async t => {
  const previous = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL};
  process.env.NODE_ENV = 'test';
  process.env.PUBLIC_URL = 'http://shop.example.test';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const token = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
    {staffId: staff._id, expiresAt: new Date(Date.now() + 600000), sessionVersion: 1, csrfToken: csrf} : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const noIO = () => {assert.fail('Catalog IO on malformed input');};
  t.mock.method(CatalogState, 'findOne', noIO);
  t.mock.method(ProductCard, 'findOne', noIO);
  t.mock.method(ProductCard, 'aggregate', noIO);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api/admin/products`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`,
    'x-csrf-token': csrf, 'content-type': 'application/json'};
  for (const query of ['page=0', 'limit=101', 'q=', 'q=a&q=b', 'q[x]=a', 'q=' + 'a'.repeat(201),
    'publication=changed', 'erp=old', 'sort=name', 'categoryId=', 'limit=1.5', 'page=10001']) {
    assert.equal((await fetch(base + '?' + query, {headers})).status, 400, query);
  }
  for (const body of [null, [], {}, {revision: '1', draft: {name: 'x'}}, {revision: 1},
    {revision: 1, draft: {name: 42}}, {revision: 1, draft: {price: 42}},
    {revision: 1, draft: {name: 'x'}, author: 'other'}]) {
    assert.equal((await fetch(base + '/p', {method: 'PATCH', headers, body: JSON.stringify(body)})).status, 400);
  }
  for (const body of [{revision: 0}, {revision: 1, published: {}}, {revision: Number.MAX_SAFE_INTEGER}]) {
    assert.equal((await fetch(base + '/p/publish', {method: 'POST', headers, body: JSON.stringify(body)})).status, 400);
  }
  for (const endpoint of ['/p?x=1', '/p/preview?x=1']) {
    assert.equal((await fetch(base + endpoint, {headers})).status, 400);
  }
  assert.equal((await fetch(base + '/p/preview')).status, 401);
  assert.equal((await fetch(base, {headers: {authorization: 'Bearer buyer-token'}})).status, 401);
  assert.equal((await fetch(base + '/p/publish', {method: 'POST', headers: {...headers, 'x-csrf-token': 'wrong'},
    body: '{"revision":1}'})).status, 403);
});
