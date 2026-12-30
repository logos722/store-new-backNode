const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const sharp = require('sharp');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const References = require('../models/catalog-references.model');
const Asset = require('../models/media-asset.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const {prepareCatalogStorage} = require('../services/catalog-storage');
const {mutateReferences, withReferenceWrite} = require('../services/catalog-references');
const products = require('../services/admin-products');
const {publicationVersion} = require('../services/catalog-publication');
const catalog = require('../services/catalog-reader');
const app = require('../app');

test('AC-12 editor API: real CAS, references/media, preview and publication isolation', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gelion-editor-'));
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-editor-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  const uri = `mongodb://127.0.0.1:${port}/editor_test`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const previous = Object.fromEntries(['MEDIA_ROOT', 'PUBLIC_URL', 'NODE_ENV'].map(key => [key, process.env[key]]));
  process.env.MEDIA_ROOT = path.join(temp, 'assets');
  process.env.PUBLIC_URL = 'http://shop.example.test';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'first', catalogVersion: 'erp-first'});
  const mutate = (kind, operation, id, body) => mutateReferences(kind, operation, id, body, 'staff-test');
  const category = async (slug, extra = {}) => (await mutate('categories', 'create', undefined,
    {name: slug, slug, parentId: null, sortOrder: 0, active: true, ...extra})).item;
  const root = await category('root');
  const leaf = await category('leaf', {parentId: root.id});
  const inactive = await category('inactive', {active: false});
  const definitions = await Promise.all(['text', 'number', 'enum', 'bool'].map(type => mutate('definitions', 'create', undefined,
    {name: type, type, unit: type === 'number' ? 'мм' : null, options: type === 'enum' ? [{id: 'red', label: 'Красный'}] : [],
      categoryIds: [root.id], filterable: true}).then(result => result.item)));
  const attributes = definitions.map(definition => ({definitionId: definition.id, type: definition.type,
    value: {text: 'plain', number: 12, enum: 'red', bool: false}[definition.type]}));
  const now = new Date();
  const content = {name: 'Old name', description: '', categoryId: leaf.id, attributes: [], gallery: []};
  for (const externalId of ['p', 'draft', 'missing', 'other']) {
    await ProductCard.create({externalId, slug: `url-${externalId}`, draft: externalId === 'draft' ? {name: ''} : content,
      published: externalId === 'p' ? {revision: 1, content, publishedAt: now, publishedBy: 'fixture'} : null,
      createdAt: now, updatedAt: now, createdBy: 'fixture', updatedBy: 'fixture'});
  }
  const row = (importId, externalId, price = 10) => ({importId, externalId, sourceName: 'ERP source',
    article: externalId === 'p' ? 'ЁЖ-42' : 'different', price, quantity: 0, priceTypeId: 'retail',
    currency: 'RUB', unit: 'шт', unitCode: '796', groupId: 'erp-group'});
  await ProductErp.insertMany([row('first', 'p'), row('first', 'draft'), row('first', 'other'), row('old', 'missing', 999)]);
  const token = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  const session = {staffId: staff._id, expiresAt: new Date(Date.now() + 600000), sessionVersion: 1, csrfToken: csrf};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ? session : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf};
  const request = async (endpoint, method = 'GET', body, extraHeaders = {}) => {
    const response = await fetch(base + endpoint, {method, headers: {...headers, ...extraHeaders,
      ...(body === undefined ? {} : {'content-type': 'application/json'})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, headers: response.headers, body: await response.json()};
  };
  const get = id => request('/admin/products/' + id);
  const save = (id, revision, draft) => request('/admin/products/' + id, 'PATCH', {revision, draft});
  const publish = (id, revision) => request('/admin/products/' + id + '/publish', 'POST', {revision});
  const persistent = catalog.createCatalogReader({mode: 'persistent'});
  t.mock.method(catalog, 'pin', persistent.pin);

  await t.test('access matrix, no-store, admin DTO and inactive ERP snapshot exclusion', async () => {
    for (const actor of [{}, {authorization: 'Bearer buyer-token'}]) {
      for (const suffix of ['', '/p', '/p/preview']) {
        assert.equal((await fetch(base + '/admin/products' + suffix, {headers: actor})).status, 401);
      }
    }
    staff.active = false;
    assert.equal((await get('p')).status, 401);
    staff.active = true;
    staff.role = 'user';
    assert.equal((await get('p')).status, 403);
    staff.role = 'admin';
    assert.equal((await get('p')).status, 200);
    staff.role = 'staff';
    session.expiresAt = new Date(0);
    assert.equal((await get('p')).status, 401);
    session.expiresAt = new Date(Date.now() + 600000);
    const result = await get('p');
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.body.erp.sourceName, 'ERP source');
    assert.equal(result.body.erp.quantity, 0);
    assert.equal(result.body.hasUnpublishedChanges, false);
    assert.ok(!JSON.stringify(result.body).includes('schemaVersion'));
    assert.ok(!Object.hasOwn(result.body, '_id'));
    const missing = (await get('missing')).body;
    assert.equal(missing.erp.presence, 'missing');
    assert.equal(missing.erp.price, null);
    assert.equal(missing.erp.quantity, null);
    assert.equal((await get('unknown')).status, 404);
    assert.equal((await get('url-p')).status, 404);
    assert.equal((await request('/product/draft')).status, 404);
  });

  await t.test('literal normalized search, filters, stable bounded pages and summaries', async () => {
    for (const query of ['q=old', 'q=P', 'q=' + encodeURIComponent('еж-42')]) {
      const result = await request('/admin/products?' + query);
      assert.equal(result.status, 200);
      assert.ok(result.body.items.some(item => item.id === 'p'));
    }
    assert.equal((await request('/admin/products?q=.*')).body.total, 0);
    assert.equal((await request('/admin/products?publication=published')).body.total, 1);
    assert.equal((await request('/admin/products?publication=draft')).body.total, 3);
    assert.deepEqual((await request('/admin/products?erp=missing')).body.items.map(item => item.id), ['missing']);
    assert.equal((await request('/admin/products?categoryId=' + leaf.id)).body.total, 3);
    const pages = await Promise.all([1, 2, 3, 4].map(page => request('/admin/products?limit=1&page=' + page)));
    assert.equal(new Set(pages.flatMap(result => result.body.items.map(item => item.id))).size, 4);
    assert.deepEqual((await request('/admin/products?page=10000')).body.items, []);
    const empty = (await request('/admin/products?q=absent')).body;
    assert.equal(empty.totalPages, 0);
    assert.deepEqual(Object.keys(pages[0].body.items[0]).sort(), ['id', 'slug', 'name', 'article', 'publication',
      'hasUnpublishedChanges', 'revision', 'updatedAt', 'updatedBy', 'erpPresence'].sort());
  });

  await t.test('save isolates public content, preview uses draft, publish commits and invalidates atomically', async () => {
    const before = (await request('/product/p')).body;
    const saved = await save('p', 1, {name: 'New name', description: '<b>literal text</b>', attributes});
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, 2);
    assert.equal(saved.body.updatedBy, staff._id);
    assert.equal(saved.body.hasUnpublishedChanges, true);
    assert.deepEqual((await request('/product/p')).body, before);
    const preview = await get('p/preview');
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(preview.body.product.name, 'New name');
    assert.equal(preview.body.product.description, '<b>literal text</b>');
    assert.equal(preview.body.product.characteristics.bool, 'Нет');
    assert.equal(preview.body.product.attributes[1].unit, 'мм');
    const published = await publish('p', 2);
    assert.equal(published.status, 200);
    assert.equal(published.body.product.revision, 3);
    assert.equal(published.body.product.published.revision, 3);
    assert.equal(published.body.product.published.publishedBy, staff._id);
    assert.equal(published.body.product.hasUnpublishedChanges, false);
    assert.equal(published.body.invalidation, 'pending');
    const visible = (await request('/product/p')).body;
    assert.equal(visible.name, 'New name');
    assert.equal(visible.publishedRevision, 3);
    assert.equal(visible.catalogVersion, published.body.catalogVersion);
    assert.notEqual(visible.catalogVersion, before.catalogVersion);
    assert.equal(visible.stock, 0);
    assert.equal((await ProductCard.findOne({externalId: 'p'}).lean()).publicationInvalidation, 'pending');
    const intent = (await ProductCard.findOne({externalId: 'p'}).lean()).publicationInvalidation;
    await mongoose.disconnect();
    await mongoose.connect(uri);
    assert.equal((await get('p')).body.published.revision, 3);
    assert.equal((await ProductCard.findOne({externalId: 'p'}).lean()).publicationInvalidation, intent);
  });

  await t.test('parallel editors, stale publish and no-op CAS cannot overwrite a winner', async () => {
    const results = await Promise.all(['Editor A', 'Editor B'].map(name => save('p', 3, {name})));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const winner = results.find(result => result.status === 200).body;
    assert.equal((await publish('p', 3)).status, 409);
    assert.equal((await get('p')).body.draft.name, winner.draft.name);
    assert.equal((await request('/product/p')).body.name, 'New name');
    const noop = await save('p', 4, {name: winner.draft.name});
    assert.equal(noop.body.revision, 5);
    assert.equal((await save('p', 4, {name: 'lost'})).status, 409);
    const simultaneous = await Promise.all([publish('p', 5), save('p', 5, {description: 'concurrent'})]);
    assert.deepEqual(simultaneous.map(result => result.status).sort(), [200, 409]);
    assert.equal((await get('p')).body.revision, 6);
  });

  await t.test('optional fields empty, incomplete preview, category/type checks and ERP missing publication', async () => {
    const preview = await get('draft/preview');
    assert.equal(preview.status, 200);
    assert.equal(preview.body.product.name, '');
    assert.equal(preview.body.product.categoryId, null);
    assert.deepEqual(preview.body.product.gallery, []);
    assert.equal((await publish('draft', 1)).status, 422);
    for (const draft of [{categoryId: 'unknown'}, {attributes: [{definitionId: definitions[1].id, type: 'text', value: 'wrong'}]},
      {attributes: [{definitionId: definitions[2].id, type: 'enum', value: 'unknown'}]}]) {
      assert.equal((await save('missing', 1, draft)).status, 422);
    }
    assert.equal((await save('missing', 1, {categoryId: root.id})).status, 409);
    assert.equal((await save('missing', 1, {categoryId: inactive.id})).status, 200);
    assert.equal((await publish('missing', 2)).status, 422);
    assert.equal((await save('missing', 2, {name: '   ', categoryId: leaf.id})).status, 200);
    assert.equal((await publish('missing', 3)).status, 422);
    const saved = await save('missing', 3, {name: 'Missing but published', description: '', attributes: [], gallery: []});
    assert.equal(saved.status, 200);
    assert.equal((await publish('missing', 4)).status, 200);
    assert.equal((await publish('missing', 4)).status, 409);
    const missing = (await request('/product/missing')).body;
    assert.equal(missing.price, null);
    assert.equal(missing.stock, null);
    assert.equal(missing.canPurchase, false);
    assert.equal(missing.reason, 'ERP_MISSING');
  });

  await t.test('gallery ownership, staff-only draft media and publication revalidation', async () => {
    const png = await sharp({create: {width: 8, height: 8, channels: 3, background: '#ff0000'}}).png().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([png], {type: 'image/png'}), 'test.png');
    form.append('productExternalId', 'draft');
    const uploaded = await fetch(base + '/admin/media', {method: 'POST', headers, body: form});
    assert.equal(uploaded.status, 201);
    const asset = (await uploaded.json()).asset;
    assert.equal((await save('other', 1, {gallery: [{assetId: asset.id}]})).status, 422);
    assert.equal((await save('draft', 1, {name: 'Gallery', categoryId: leaf.id,
      gallery: [{assetId: asset.id, alt: 'Photo'}]})).status, 200);
    assert.equal((await fetch(base + '/media/' + asset.id)).status, 404);
    const preview = (await get('draft/preview')).body;
    assert.equal(preview.product.gallery[0].url, '/api/admin/media/' + asset.id + '/preview');
    assert.equal((await fetch(new URL(preview.product.image, base))).status, 401);
    // Use native collection to simulate a missing/corrupt foreign reference from maintenance.
    await Asset.collection.updateOne({_id: asset.id}, {$set: {productExternalId: 'other'}});
    assert.equal((await publish('draft', 2)).status, 422);
    assert.equal((await get('draft')).body.published, null);
    await Asset.collection.updateOne({_id: asset.id}, {$set: {productExternalId: 'draft'}});
    assert.equal((await publish('draft', 2)).status, 200);
    assert.equal((await fetch(base + '/media/' + asset.id)).status, 200);
    assert.equal((await request('/product/draft')).body.gallery[0].id, asset.id);
  });

  await t.test('reference mutations and publish share the durable gate', async () => {
    const isolated = await category('concurrent');
    assert.equal((await save('other', 1, {categoryId: isolated.id})).status, 200);
    const results = await Promise.all([
      publish('other', 2),
      request('/admin/categories/' + isolated.id, 'PATCH', {revision: 1, active: false}),
    ]);
    assert.ok(results.some(result => result.status === 200));
    const card = (await get('other')).body;
    const registry = await References.findById('catalog').lean();
    const active = registry.categories.find(node => node.id === isolated.id).active;
    assert.ok(!card.published || active);
    await withReferenceWrite(async () => {
      assert.equal((await References.WriteLock.findById('catalog').lean())._id, 'catalog');
    });
  });

  await t.test('storage failure leaves content, revision and publication intent unchanged', async st => {
    const before = (await get('p')).body;
    const version = (await request('/product/p')).body.catalogVersion;
    st.mock.method(ProductCard, 'findOneAndUpdate', () => {throw new Error('PRIVATE database details');});
    for (const result of [await publish('p', before.revision), await save('p', before.revision, {name: 'lost'})]) {
      assert.equal(result.status, 503);
      assert.equal(result.body.error.code, 'STORAGE_UNAVAILABLE');
      assert.ok(!JSON.stringify(result.body).includes('PRIVATE'));
    }
    assert.deepEqual((await get('p')).body, before);
    assert.equal((await request('/product/p')).body.catalogVersion, version);
    assert.equal(await References.WriteLock.countDocuments(), 0);
  });

  await t.test('publish rejects malformed persisted draft before Mongoose casting', async () => {
    const before = (await get('p')).body;
    await ProductCard.collection.updateOne({externalId: 'p'}, {$set: {'draft.description': 42}});
    try {
      assert.equal((await publish('p', before.revision)).status, 422);
      const current = (await get('p')).body;
      assert.equal(current.revision, before.revision);
      assert.deepEqual(current.published, before.published);
    } finally {
      await ProductCard.collection.updateOne({externalId: 'p'}, {$set: {'draft.description': before.draft.description}});
    }
  });

  await t.test('list facet contains only summaries, independent of large snapshot content', async () => {
    const {_id, ...template} = await ProductCard.findOne({externalId: 'p'}).lean();
    const ids = Array.from({length: 100}, (_, index) => `payload-${index}`);
    await ProductCard.collection.insertMany(ids.map(externalId => ({...template, externalId, slug: externalId,
      draft: {...template.draft, description: 'x'.repeat(20000)},
      published: {...template.published, content: {...template.published.content, description: 'y'.repeat(20000)}},
    })));
    const [result] = await ProductCard.aggregate(products.listPipeline(await CatalogState.findById('catalog').lean(),
      {page: 1, limit: 100, skip: 0}));
    assert.equal(result.items.length, 100);
    assert.ok(JSON.stringify(result).length < 50000);
    assert.ok(result.items.every(item => !Object.hasOwn(item, 'draft') && !Object.hasOwn(item, 'published')));
    await ProductCard.collection.deleteMany({externalId: {$in: ids}});
  });

  await t.test('bounded list and ERP lookup use explicit indexes on representative data', async () => {
    const example = await ProductCard.findOne({externalId: 'p'}).lean();
    const {_id, ...template} = example;
    await ProductCard.collection.insertMany(Array.from({length: 3000}, (_, index) => ({
      ...template, externalId: `scale-${index}`, slug: `scale-${index}`,
    })));
    const started = performance.now();
    const plan = await ProductCard.aggregate(products.listPipeline(await CatalogState.findById('catalog').lean(),
      {page: 1, limit: 20, skip: 0, q: 'p'})).explain('executionStats');
    const lookup = plan.stages.find(stage => stage.$lookup);
    assert.ok(lookup.indexesUsed.includes('importId_1_externalId_1'));
    assert.equal(lookup.collectionScans, 0);
    assert.ok(JSON.stringify(plan.stages[0]).includes('schemaVersion_1_updatedAt_-1_externalId_1'));
    t.diagnostic(`Admin search explain on 3004 cards: ${Math.round(performance.now() - started)} ms; ERP collectionScans=0`);
    let versionPipeline;
    const versionStarted = performance.now();
    const version = await publicationVersion({aggregate(pipeline) {
      versionPipeline = pipeline;
      return ProductCard.aggregate(pipeline);
    }});
    assert.match(version, /^\d+$/);
    const versionPlan = await ProductCard.aggregate(versionPipeline).explain('executionStats');
    const stats = versionPlan.stages[0].$cursor.executionStats;
    t.diagnostic(`Publication version aggregate+explain: ${Math.round(performance.now() - versionStarted)} ms; documentsExamined=${stats.totalDocsExamined}, keysExamined=${stats.totalKeysExamined}`);
  });
});
