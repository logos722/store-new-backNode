const {test} = require('node:test');
const assert = require('node:assert/strict');
const Product = require('../models/product.model');
const app = require('../app');

test('catalog/search reject malformed scalar queries before database access', async t => {
  const find = t.mock.method(Product, 'find', () => { throw new Error('Invalid query reached Mongo'); });
  const count = t.mock.method(Product, 'countDocuments', () => { throw new Error('Invalid query reached Mongo'); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const catalogQueries = [
    'limit=abc', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=5001',
    'page=abc', 'page=0', 'page=10001', 'page=2&page=3', 'limit=1&limit=2',
    'minPrice=NaN', 'minPrice=-1', 'maxPrice=Infinity', 'minPrice=2&maxPrice=1',
    'minPrice=1&minPrice=2', 'inStock=maybe', 'inStock=0&inStock=1', 'sort=unsupported',
    'category=a&category=b', 'category=a&categories=b', 'categories=', 'page[$gt]=1',
    'page=10000&limit=5000', Array.from({length: 51}, (_, i) => `categories=${i}`).join('&'),
  ];
  for (const query of catalogQueries) {
    assert.equal((await fetch(base + '/catalog/group?' + query)).status, 400, query);
  }
  for (const query of ['q=a&q=b', 'query=a&query=b', 'q=ab&query=cd', 'q[x]=ab', 'q=ab&limit=abc', 'q=ab&limit=51', 'q=ab&page=-1', 'q=ab&page=1&page=2', 'q=a', 'q=']) {
    assert.equal((await fetch(base + '/search?' + query)).status, 400, query);
  }
  assert.equal(find.mock.callCount(), 0);
  assert.equal(count.mock.callCount(), 0);
});

test('validated values drive filters, bounds, finite metadata and stable sorting', async t => {
  let total = 25, filter, sort, skip, limit;
  t.mock.method(Product, 'countDocuments', async () => total);
  t.mock.method(Product, 'find', value => {
    filter = value;
    const chain = {sort(value) {sort = value; return this;}, skip(value) {skip = value; return this;},
      select() {return this;}, lean() {return Promise.resolve([]);}, limit(value) {limit = value; return this;}};
    return chain;
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let response = await fetch(base + '/catalog/group?page=4&limit=10&minPrice=0&maxPrice=0&inStock=true&categories=a&categories=b&categories=a&sort=price-desc');
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.totalPages, 3);
  assert.equal(body.page, 4);
  assert.deepEqual(body.products, []);
  assert.deepEqual(filter, {groupId: 'group', category: {$in: ['a','b']}, price: {$ne: null, $gte: 0, $lte: 0}, quantity: {$gt: 0}, schemaVersion: {$exists: false}});
  assert.deepEqual(sort, {price: -1, externalId: 1, _id: 1});
  assert.equal(skip, 30); assert.equal(limit, 10);
  assert.equal((await fetch(base + '/catalog/group?limit=5000&inStock=0')).status, 200);
  assert.equal(limit, 5000, 'preserve bounded sitemap request');
  total = 0;
  assert.equal((await fetch(base + '/catalog/group')).status, 404, 'preserve empty-category contract');
  response = await fetch(base + '/search?query=' + encodeURIComponent('ТРУБА.*') + '&page=2&limit=5');
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.query, 'труба.*');
  assert.equal(body.limit, 5); assert.equal(skip, 5);
  assert.equal(filter.$or[0].name_search.source, '^труба\\.\\*');
  assert.deepEqual(sort, {name: 1, externalId: 1, _id: 1});
});
