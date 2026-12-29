const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const Product = require('../models/product.model');
const app = require('../app');

test('public product API rejects writes regardless of claimed role; reads remain available', async t => {
  const save = t.mock.method(Product.prototype, 'save', async () => ({ externalId: 'fixture' }));
  const find = t.mock.method(Product, 'find', () => ({select() {return this;}, sort() {return this;},
    skip() {return this;}, limit() {return this;}, lean: async () => []}));
  t.mock.method(Product, 'countDocuments', async () => 0);
  const lookup = t.mock.method(Product, 'findOne', () => ({select() {return this;}, lean: async () => null}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/product`;
  const secret = 'fixture-only-not-a-production-secret';
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  });
  const tokens = [null, 'invalid', ...['user', 'admin'].map(role =>
    jwt.sign({ userId: 'fixture', roles: [role] }, secret, { expiresIn: '1m' }))];
  for (const token of tokens) {
    for (const suffix of ['', '/']) {
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetch(base + suffix, {
        method: 'POST', headers,
        body: JSON.stringify({ externalId: 'fixture', name: 'Injected', price: 1, quantity: 99 }),
      });
      assert.equal(response.status, 404);
    }
  }
  assert.equal(save.mock.callCount(), 0);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(lookup.mock.callCount(), 0);
  const response = await fetch(base);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
  assert.equal(find.mock.callCount(), 1);
  assert.equal((await fetch(base + '/missing')).status, 404);
  assert.equal(lookup.mock.callCount(), 2, 'externalId lookup precedes slug fallback');
});
