const {test} = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const {startCatalogInvalidationWorker} = require('../services/catalog-invalidation');
const app = require('../app');

test('invalidation worker retries failures, never overlaps and waits for shutdown', {timeout: 5000}, async () => {
  let ready = false;
  let attempts = 0;
  let errors = 0;
  let release;
  let entered;
  const started = new Promise(resolve => {entered = resolve;});
  const hold = new Promise(resolve => {release = resolve;});
  let runSignal;
  const stop = startCatalogInvalidationWorker({intervalMs: 5, ready: () => ready,
    reportError: () => {errors++;}, run: async ({signal}) => {
      attempts++;
      if (attempts === 1) throw new Error('injected failure');
      runSignal = signal;
      entered();
      await hold;
    }});
  try {
    await delay(20);
    assert.equal(attempts, 0);
    ready = true;
    await started;
    await delay(20);
    assert.equal(attempts, 2);
    assert.equal(errors, 1);
    let stopped = false;
    const stopping = stop().then(() => {stopped = true;});
    assert.equal(runSignal.aborted, true);
    await delay(10);
    assert.equal(stopped, false);
    release();
    await stopping;
    await delay(20);
    assert.equal(attempts, 2);
  } finally {
    release();
    await stop();
  }
});

test('catalog no-store covers routing/parser errors and conditional requests', async t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  });
  const catalog = require('../services/catalog-reader');
  t.mock.method(catalog, 'pin', async () => ({version: 'pinned-old-version',
    detail: async () => ({id: 'p', name: 'Published'})}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  for (const endpoint of ['/product/p', '/catalog/a?limit=invalid', '/categories/unknown',
    '/catalog-tree/unknown', '/catalog-filters', '/search/unknown']) {
    const response = await fetch(base + endpoint);
    assert.equal(response.headers.get('cache-control'), 'no-store', endpoint);
    assert.equal(response.headers.get('etag'), null, endpoint);
    await response.text();
  }
  const conditional = await fetch(base + '/product/p', {headers: {'if-none-match': '*'}});
  assert.equal(conditional.status, 200);
  assert.equal((await conditional.json()).catalogVersion, 'pinned-old-version');
  const malformed = await fetch(base + '/product/p', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: '{'});
  assert.equal(malformed.status, 400);
  assert.equal(malformed.headers.get('cache-control'), 'no-store');
  await malformed.text();
  const privateResponse = await fetch(base + '/admin/catalog-freshness');
  assert.equal(privateResponse.status, 401);
  assert.equal(privateResponse.headers.get('cache-control'), 'private, no-store');
  await privateResponse.text();
});
