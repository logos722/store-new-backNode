const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const app = require('../app');
const Product = require('../models/product.model');
const { requestContext, errorHandler, rateLimitHandler } = require('../middleware/http-errors');

async function listen(t, application) {
  const server = application.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('parser/404/413 errors are JSON with generated correlation IDs and no private data', async t => {
  const logs = [];
  t.mock.method(console, 'error', value => logs.push(String(value)));
  const base = await listen(t, app);
  const privateValue = 'fixture-private@example.invalid';
  const cases = [
    ['/api/orders', {method: 'POST', headers: {'content-type': 'application/json'}, body: `{"contact":"${privateValue}",`}, 400, 'INVALID_JSON'],
    ['/api/orders', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({value: 'x'.repeat(270000)})}, 413, 'PAYLOAD_TOO_LARGE'],
    [`/missing?contact=${privateValue}`, {headers: {'X-Request-ID': 'untrusted-client-id'}}, 404, 'NOT_FOUND'],
  ];
  const ids = new Set();
  for (const [url, options, status, code] of cases) {
    const response = await fetch(base + url, options);
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.match(body.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(response.headers.get('x-request-id'), body.requestId);
    assert.ok(logs.some(line => line.includes(body.requestId)));
    assert.ok(!JSON.stringify(body).includes(privateValue));
    assert.ok(!('stack' in body));
    ids.add(body.requestId);
  }
  assert.equal(ids.size, cases.length);
  assert.ok(!logs.join('').includes(privateValue));
  assert.ok(!logs.join('').includes('untrusted-client-id'));
});

test('unhandled exception/DB/rate-limit errors are safe; caught controller failures retain status', async t => {
  const logs = [];
  t.mock.method(console, 'error', value => logs.push(String(value)));
  const fixture = express();
  fixture.use(requestContext);
  fixture.get('/error', () => { throw new Error('private-fixture-token'); });
  fixture.get('/db', () => { throw Object.assign(new Error('private-fixture-token'), {name: 'MongoNetworkError'}); });
  fixture.get('/limit', rateLimitHandler);
  fixture.use(errorHandler);
  const base = await listen(t, fixture);
  for (const [route, status] of [['/error', 500], ['/db', 503], ['/limit', 429]]) {
    const response = await fetch(base + route);
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.requestId, response.headers.get('x-request-id'));
    assert.ok(!JSON.stringify(body).includes('private-fixture-token'));
  }
  const application = await listen(t, app);
  t.mock.method(Product, 'findOne', async () => { throw new Error('private-fixture-token'); });
  const response = await fetch(application + '/api/product/fixture');
  assert.equal(response.status, 500);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const id = response.headers.get('x-request-id');
  assert.ok(logs.some(line => line.includes(id)));
  assert.ok(!logs.join('').includes('private-fixture-token'));
});
