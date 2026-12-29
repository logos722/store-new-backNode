const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const mongoose = require('mongoose');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const {prepareCatalogStorage} = require('../services/catalog-storage');
const catalog = require('../services/catalog-reader');
const {snapshot} = require('../services/order-contract');
const {createOrder} = require('../controllers/order.controller');
const app = require('../app');

const paging = {page: 1, limit: 20, skip: 0, sort: {name: 1, externalId: 1, _id: 1}};
// AC-04/11 are separate tasks. This deterministic adapter is deliberately a fixture,
// not a guessed production category/asset schema or an automatic legacy mapping.
const references = {pin: async () => ({
  stages: [{$set: {
    category: 'Published category', categoryPath: ['root', 'leaf'],
    gallery: {$map: {input: '$published.content.gallery', as: 'asset', in: {
      id: '$$asset.assetId', url: {$concat: ['https://shop.example.invalid/images/', '$$asset.assetId', '.jpg']},
      alt: '$$asset.alt',
    }}},
    attributes: '$published.content.attributes', characteristics: {},
  }}],
  categoryMatch: async id => ['root', 'leaf', 'legacy-group'].includes(id)
    ? {'published.content.categoryId': 'leaf'}
    : id === 'empty' ? {'published.content.categoryId': 'empty'} : null,
})};

test('public catalog reader on isolated Mongo: visibility, DTO, pinned switch, order and query plans', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-reader-'));
  const mongo = spawn(process.env.MONGOD_BINARY, [
    '--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port),
    '--logpath', path.join(temp, 'mongo.log'),
  ], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-reader-'));
    fs.rmSync(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await mongoose.connect(`mongodb://127.0.0.1:${port}`, {
        dbName: 'catalog_reader_test', serverSelectionTimeoutMS: 500,
      });
      break;
    } catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  await prepareCatalogStorage();
  const content = {name: 'Труба published', description: 'Public description', categoryId: 'leaf',
    attributes: [{definitionId: 'diameter', type: 'number', value: 20}],
    gallery: [{assetId: 'public-photo', alt: 'Published photo'}]};
  const card = (externalId, published = true) => ({externalId, slug: `url-${externalId}`, schemaVersion: 2,
    // Include old fields to prove the legacy path cannot accidentally expose a migrated card.
    name: 'PRIVATE OLD NAME', price: 999, category: 'PRIVATE OLD CATEGORY', image: 'PRIVATE OLD IMAGE',
    draft: {...content, name: 'PRIVATE DRAFT', gallery: [{assetId: 'PRIVATE PHOTO'}]},
    published: published ? {revision: 2, content, publishedBy: 'PRIVATE AUTHOR', publishedAt: new Date()} : null,
    revision: 3, createdBy: 'PRIVATE AUTHOR', createdAt: new Date(), updatedBy: 'PRIVATE AUTHOR', updatedAt: new Date()});
  await ProductCard.collection.insertMany([
    card('a'), card('b'), card('missing'), card('invalid'), card('draft', false),
    {externalId: 'legacy', slug: 'old-url', name: 'Legacy product', price: 5, quantity: 1,
      category: 'Legacy category', groupId: 'old-group', name_search: 'legacy product', hidden: 'PRIVATE'},
  ]);
  const row = (importId, externalId, price, quantity) => ({schemaVersion: 2, importId, externalId,
    sourceName: 'ТРУБА ERP', article: 'ART-1', price, quantity, currency: 'RUB', priceTypeId: 'retail',
    unit: 'шт', unitCode: '796', groupId: 'legacy-group'});
  await ProductErp.collection.insertMany([
    row('first', 'a', 10.075, 0), row('first', 'b', 20, 2), row('first', 'draft', 1, 1),
    row('first', 'invalid', null, 2),
    row('second', 'a', 100, 10), row('second', 'b', 200, 20), row('second', 'missing', 300, 30),
  ]);
  await CatalogState.collection.insertOne({_id: 'catalog', schemaVersion: 2,
    activeImportId: 'first', catalogVersion: 'version-first'});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async endpoint => {
    const response = await fetch(base + endpoint);
    return {response, body: await response.json()};
  };

  await t.test('legacy public endpoints are bounded and hide every schemaVersion=2 card', async () => {
    const {response, body} = await get('/product?limit=1');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-total'), '1');
    assert.equal(response.headers.get('x-limit'), '1');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(body.map(product => product.id), ['legacy']);
    assert.ok(!JSON.stringify(body).includes('PRIVATE'));
    assert.equal((await get('/product/url-draft')).response.status, 404);
    assert.equal((await get('/product/a')).response.status, 404);
    assert.deepEqual((await get('/categories')).body.categories, ['Legacy category']);
    for (const query of ['limit=101', 'page=0', 'page=1&page=2', 'sort=name-asc'])
      assert.equal((await get('/product?' + query)).response.status, 400);
    assert.deepEqual((await get('/product?page=2')).body, []);
  });

  let lastPipeline;
  const persistent = catalog.createCatalogReader({mode: 'persistent', references,
    cardModel: {aggregate(pipeline) {lastPipeline = pipeline; return ProductCard.aggregate(pipeline);}}});
  t.mock.method(catalog, 'pin', persistent.pin);

  await t.test('HTTP detail/all/catalog/search/categories expose published DTO only', async () => {
    const {response, body} = await get('/product/url-a');
    assert.equal(response.status, 200);
    assert.equal(body.id, 'a'); assert.equal(body.slug, 'url-a');
    assert.equal(body.price, 10.08); assert.equal(body.stock, 0);
    assert.equal(body.availability, 'on_request'); assert.equal(body.canPurchase, true);
    assert.equal(body.inStock, false); assert.equal(body.publishedRevision, 2);
    assert.equal(body.contractVersion, 1); assert.equal(body.catalogVersion, 'version-first');
    assert.equal(body.article, 'ART-1'); assert.equal(body.gallery[0].id, 'public-photo');
    assert.deepEqual(body.categoryPath, ['root', 'leaf']);
    assert.equal(body.attributes[0].value, 20);
    for (const endpoint of ['/product/draft', '/product/url-draft', '/product/unknown'])
      assert.equal((await get(endpoint)).response.status, 404);
    for (const endpoint of ['/product', '/catalog/root', '/catalog/legacy-group?limit=5000',
      '/search?q=' + encodeURIComponent('ТрУбА'), '/categories']) {
      const {response: result, body: data} = await get(endpoint);
      assert.equal(result.status, 200, endpoint);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.ok(!JSON.stringify(data).includes('PRIVATE'), endpoint);
      assert.ok(!JSON.stringify(data).includes('"_id"'), endpoint);
      assert.ok(!JSON.stringify(data).includes('"id":"draft"'), endpoint);
    }
    const all = await get('/product');
    assert.equal(all.response.headers.get('x-catalog-contract-version'), '1');
    assert.equal(all.response.headers.get('x-catalog-version'), 'version-first');
    assert.equal(all.response.headers.get('x-total'), '4');
    assert.match(all.response.headers.get('access-control-expose-headers'), /X-Catalog-Version/);
    const missing = (await get('/product/missing')).body;
    assert.equal(missing.price, null); assert.equal(missing.stock, null);
    assert.equal(missing.canPurchase, false); assert.equal(missing.reason, 'ERP_MISSING');
    assert.equal((await get('/product/invalid')).body.reason, 'INVALID_ERP_DATA');
    assert.equal((await get('/catalog/empty')).body.totalPages, 0);
    assert.equal((await get('/catalog/unknown')).response.status, 404);
    const filtered = (await get('/catalog/root?minPrice=0')).body;
    assert.equal(filtered.total, 2);
    for (const direction of ['asc', 'desc']) {
      const products = (await get('/catalog/root?sort=price-' + direction)).body.products;
      assert.ok(products.slice(0, 2).every(product => product.price !== null));
      assert.ok(products.slice(2).every(product => product.price === null));
    }
    assert.equal((await get('/catalog/root?inStock=true')).body.total, 1);
    const pages = [];
    for (let page = 1; page <= 4; page++)
      pages.push(...(await get(`/product?page=${page}&limit=1`)).body.map(product => product.id));
    assert.equal(new Set(pages).size, 4);
  });

  await t.test('switch after pin cannot change rows, counts or version; next request sees new snapshot', async () => {
    const stateReads = t.mock.method(CatalogState, 'findById', CatalogState.findById);
    const pinned = await persistent.pin();
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'second', catalogVersion: 'version-second'}});
    const [page, detail, search, order] = await Promise.all([
      pinned.page(paging, 'root'), pinned.detail('a'), pinned.search(/^труба/, paging), pinned.orderProducts(['a', 'b']),
    ]);
    assert.equal(pinned.version, 'version-first');
    assert.equal(page.total, 4); assert.equal(page.products.find(product => product.id === 'a').price, 10.08);
    assert.equal(detail.price, 10.08);
    assert.equal(search.find(product => product.id === 'b').price, 20);
    assert.deepEqual(order.map(product => product.price).sort((a, b) => a - b), [10.08, 20]);
    assert.equal(stateReads.mock.callCount(), 1);
    const next = await persistent.pin();
    assert.equal((await next.detail('a')).price, 100); assert.equal(next.version, 'version-second');
    stateReads.mock.restore();
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'first', catalogVersion: 'version-first'}});
  });

  await t.test('zero stays purchasable; malformed ERP fails closed; Cyrillic source-name search is normalized', async () => {
    await ProductErp.collection.updateOne({importId: 'first', externalId: 'a'}, {$set: {price: 0}});
    const zero = (await get('/product/a')).body;
    assert.equal(zero.price, 0); assert.equal(zero.canPurchase, true);
    for (const fields of [{price: NaN}, {price: Infinity}, {price: -1}, {quantity: NaN},
      {quantity: Infinity}, {quantity: -1}, {currency: 'USD'}, {unit: ''}, {unitCode: null}, {sourceName: null}]) {
      await ProductErp.collection.replaceOne({importId: 'first', externalId: 'a'}, {...row('first', 'a', 10.075, 0), ...fields});
      const {body} = await get('/product/a');
      assert.equal(body.price, null, JSON.stringify(fields)); assert.equal(body.stock, null);
      assert.equal(body.canPurchase, false); assert.equal(body.reason, 'INVALID_ERP_DATA');
    }
    await ProductErp.collection.replaceOne({importId: 'first', externalId: 'a'}, {
      ...row('first', 'a', 10.075, 0), sourceName: 'ЁЛКА ERP',
    });
    const search = await get('/search?q=' + encodeURIComponent('ёлка'));
    assert.deepEqual(search.body.results.map(product => product.id), ['a']);
  });

  await t.test('new orders use pinned public data; invalid lines never persist; replay survives disappearance', async () => {
    const invoke = async (ids, key = randomUUID()) => {
      const res = {set() {return this;}, status(value) {this.code = value; return this;}, json(value) {this.body = value; return this;}};
      await createOrder({body: {items: ids.map(id => ({id, quantity: 1})), customerInfo: {
        name: 'Fixture', email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: true,
      }}, get: () => key}, res);
      return res;
    };
    for (const [id, code] of [['draft', 'UNKNOWN_PRODUCT'], ['missing', 'PRODUCT_UNAVAILABLE'], ['invalid', 'INVALID_PRODUCT_PRICE']]) {
      const result = await invoke(['a', id]);
      assert.equal(result.code, 422); assert.equal(result.body.error, code);
    }
    assert.equal(await mongoose.connection.collection('orders').countDocuments(), 0);
    const key = randomUUID();
    const result = await invoke(['a', 'b'], key);
    assert.equal(result.code, 201); assert.equal(result.body.total, 30.08);
    assert.equal(result.body.items.find(item => item.id === 'a').availability, 'on_request');
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'empty-snapshot', catalogVersion: 'empty'}});
    const replay = await invoke(['a', 'b'], key);
    assert.equal(replay.code, 201); assert.equal(replay.body.orderId, result.body.orderId);
    assert.equal((await invoke(['a'])).body.error, 'PRODUCT_UNAVAILABLE');
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'first', catalogVersion: 'version-first'}});
  });

  await t.test('uninitialized reader fails closed instead of falling back to legacy prices', async () => {
    await assert.rejects(catalog.createCatalogReader({mode: 'persistent'}).pin(), {code: 'CATALOG_UNAVAILABLE'});
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: null}});
    assert.equal((await get('/product/a')).response.status, 503);
    await CatalogState.collection.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'first'}});
  });

  await t.test('explain on 3000 published cards measures scans and compound ERP index use', async () => {
    const cards = Array.from({length: 2996}, (_, i) => card(`load-${i}`));
    await ProductCard.collection.insertMany(cards);
    await ProductErp.collection.insertMany(cards.map(product => row('first', product.externalId, 25, 1)));
    const reader = await persistent.pin();
    const measurements = [];
    for (const [name, run] of [
      ['detail', () => reader.detail('a')],
      ['catalog-price', () => reader.page({...paging, sort: {price: -1, externalId: 1, _id: 1}}, 'root')],
      ['search', () => reader.search(/^труба/, paging)],
    ]) {
      await run();
      const plan = await ProductCard.aggregate(lastPipeline).collation({locale: 'simple'}).explain('executionStats');
      const cursor = plan.stages.find(stage => stage.$cursor)?.$cursor;
      const lookup = plan.stages.find(stage => stage.$lookup);
      assert.ok(lookup.indexesUsed.includes('importId_1_externalId_1'), JSON.stringify(lookup));
      assert.equal(Number(lookup.collectionScans), 0);
      measurements.push({query: name, productsExamined: cursor.executionStats.totalDocsExamined,
        erpExamined: Number(lookup.totalDocsExamined), erpIndexes: lookup.indexesUsed,
        milliseconds: cursor.executionStats.executionTimeMillis});
    }
    assert.ok(measurements[0].productsExamined <= 1, 'externalId lookup must use unique index');
    t.diagnostic(JSON.stringify(measurements));
  });
});
