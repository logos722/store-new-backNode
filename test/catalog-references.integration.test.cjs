const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const References = require('../models/catalog-references.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const {mutateReferences, loadReferences, validateContent, withReferenceWrite} = require('../services/catalog-references');
const {saveProductDraft, prepareCatalogStorage} = require('../services/catalog-storage');
const catalog = require('../services/catalog-reader');
const app = require('../app');

const paging = {limit: 100, skip: 0, sort: {name: 1, externalId: 1, _id: 1}};

test('AC-04 references, production adapter, HTTP access and query plans on isolated Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-references-'));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-references-'));
    fs.rmSync(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await mongoose.connect(`mongodb://127.0.0.1:${port}`, {dbName: 'references_test', serverSelectionTimeoutMS: 500});
      break;
    } catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'first', catalogVersion: 'erp-first'});
  const mutate = (kind, operation, id, body) => mutateReferences(kind, operation, id, body, 'staff-test');
  const createCategory = async (slug, parentId = null, extra = {}) => (await mutate('categories', 'create', undefined,
    {name: slug, slug, parentId, sortOrder: 0, active: true, ...extra})).item;
  let root = await createCategory('PVC', null, {legacyGroupIds: ['936a16d1-79a7-11e6-ab15-d017c2d57ada']});
  let leaf = await createCategory('fittings', root.id);
  const empty = await createCategory('empty', root.id);
  const inactive = await createCategory('inactive', null, {active: false});
  const createDefinition = async (type, extra = {}) => (await mutate('definitions', 'create', undefined,
    {name: type, type, unit: type === 'number' ? 'мм' : null, options: type === 'enum' ? [{id: 'red', label: 'Красный'}] : [],
      categoryIds: [root.id], filterable: true, ...extra})).item;
  const definitions = await Promise.all(['text', 'number', 'enum', 'bool'].map(type => createDefinition(type)));
  const attributes = definitions.map(definition => ({definitionId: definition.id, type: definition.type,
    value: {text: '$text', number: 20, enum: 'red', bool: false}[definition.type]}));
  const content = {name: 'Published', description: '', categoryId: leaf.id, gallery: [], attributes};
  const makeCard = (externalId, published = true) => ({externalId, slug: `url-${externalId}`, schemaVersion: 2,
    draft: {...content, name: 'PRIVATE', attributes: [{definitionId: definitions[1].id, type: 'number', value: 999}]},
    published: published ? {revision: 1, content, publishedAt: new Date(), publishedBy: 'PRIVATE'} : null,
    revision: 1, createdAt: new Date(), updatedAt: new Date(), createdBy: 'PRIVATE', updatedBy: 'PRIVATE'});
  await ProductCard.collection.insertMany([makeCard('a'), makeCard('zero'), makeCard('missing'), makeCard('draft', false)]);
  const row = (externalId, price, quantity) => ({importId: 'first', externalId, price, quantity, schemaVersion: 2,
    sourceName: 'ERP', currency: 'RUB', priceTypeId: 'retail', unit: 'шт', unitCode: '796'});
  await ProductErp.insertMany([row('a', 10, 0), row('zero', 0, 3), row('draft', 999, 999)]);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async endpoint => {
    const response = await fetch(base + endpoint);
    return {response, body: await response.json()};
  };

  await t.test('legacy composition does not independently enable new endpoints', async () => {
    assert.equal((await get('/catalog-tree')).response.status, 503);
    assert.equal((await get('/catalog-tree?unknown=1')).response.status, 400);
    assert.equal((await get('/catalog-filters/%24bad')).response.status, 400);
  });
  let lastPipeline;
  const readerFactory = catalog.createCatalogReader({mode: 'persistent', cardModel: {
    aggregate(pipeline) {lastPipeline = pipeline; return ProductCard.aggregate(pipeline);},
  }});
  t.mock.method(catalog, 'pin', readerFactory.pin);

  await t.test('tree, filters, aliases, parent catalog and published DTO agree', async () => {
    const {response, body} = await get('/catalog-tree');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(body.categories.find(node => node.id === root.id).productCount, 3);
    assert.equal(body.categories.find(node => node.id === leaf.id).productCount, 3);
    assert.equal(body.categories.find(node => node.id === empty.id).productCount, 0);
    assert.ok(!body.categories.some(node => node.id === inactive.id));
    const filters = (await get('/catalog-filters/' + root.id)).body;
    assert.deepEqual(filters.price, {min: 0, max: 10});
    assert.deepEqual(filters.categories, [{id: leaf.id, name: leaf.name, count: 3}]);
    assert.equal(filters.attributes.find(value => value.type === 'number').unit, 'мм');
    assert.deepEqual(filters.attributes.find(value => value.type === 'number').values, [{value: 20, count: 3}]);
    assert.ok(!JSON.stringify(filters).includes('999'));
    for (const id of [root.id, 'PVC', '936a16d1-79a7-11e6-ab15-d017c2d57ada']) {
      assert.equal((await (await readerFactory.pin()).page(paging, id)).total, 3);
    }
    assert.equal((await get('/catalog-filters/unknown')).response.status, 404);
    assert.equal((await get('/catalog-filters/' + inactive.id)).response.status, 404);
    assert.deepEqual((await get('/catalog-filters/' + empty.id)).body.price, {min: null, max: null});
    const dto = (await get('/product/a')).body;
    assert.deepEqual(dto.categoryPath, [root.id, leaf.id]);
    assert.equal(dto.characteristics.number, '20 мм');
    assert.equal(dto.characteristics.enum, 'Красный');
    assert.equal(dto.characteristics.bool, 'Нет');
    assert.equal(dto.characteristics.text, '$text');
    assert.equal(dto.availability, 'on_request');
    assert.equal((await get('/product/missing')).body.price, null);
    assert.equal((await get('/product/zero')).body.price, 0);
    assert.equal((await get('/product/draft')).response.status, 404);
    const fixtures = require('./fixtures/catalog-v1-references.json');
    for (const productCase of fixtures.productCases) {
      const {body: product} = await get('/product/' + productCase.id);
      const normalized = {...product, categoryId: 'leaf', categoryPath: ['root', 'leaf'],
        catalogVersion: JSON.stringify(['erp-first', 'reference-version']),
        attributes: product.attributes.map(attribute => ({...attribute, definitionId: attribute.type + '-definition'}))};
      assert.deepEqual(normalized, {...fixtures.productBase, ...productCase});
    }
    const emptyResult = (await get('/catalog/' + empty.id)).body;
    assert.deepEqual({...emptyResult, category: 'empty', catalogVersion: JSON.stringify(['erp-first', 'reference-version'])},
      fixtures.emptyCategory);
  });

  await t.test('rename, move, namespace and concurrent cycle checks preserve identities', async () => {
    const pinned = await readerFactory.pin();
    root = (await mutate('categories', 'patch', root.id, {revision: root.revision, slug: 'pipes', name: 'Pipes'})).item;
    assert.ok(root.aliases.includes('PVC'));
    assert.equal((await (await readerFactory.pin()).page(paging, 'PVC')).total, 3);
    assert.notEqual((await readerFactory.pin()).version, pinned.version);
    assert.equal((await pinned.tree()).find(node => node.id === root.id).name, 'PVC');
    await assert.rejects(createCategory('PVC'), {code: 'CATEGORY_IDENTIFIER_CONFLICT'});
    await assert.rejects(mutate('categories', 'patch', root.id, {revision: root.revision, parentId: leaf.id}), {code: 'CATEGORY_CYCLE'});
    await assert.rejects(mutate('categories', 'patch', root.id, {revision: root.revision, active: false}), {code: 'REFERENCE_IN_USE'});
    await assert.rejects(createCategory('child', leaf.id), {code: 'REFERENCE_IN_USE'});
    await assert.rejects(mutate('categories', 'delete', leaf.id, {revision: leaf.revision}), {code: 'REFERENCE_IN_USE'});
    const other = await createCategory('other');
    // Definitions apply to root descendants, so moving a used leaf outside their scope fails.
    await assert.rejects(mutate('categories', 'patch', leaf.id, {revision: leaf.revision, parentId: other.id}), {code: 'REFERENCE_IN_USE'});
    const movable = await createCategory('movable', root.id);
    const moved = (await mutate('categories', 'patch', movable.id, {revision: movable.revision, parentId: other.id})).item;
    assert.equal(moved.id, movable.id);
    const races = await Promise.allSettled([
      mutate('categories', 'patch', other.id, {revision: other.revision, parentId: moved.id}),
      mutate('categories', 'patch', moved.id, {revision: moved.revision, parentId: other.id}),
    ]);
    assert.ok(races.some(result => result.status === 'rejected' && result.reason.code === 'CATEGORY_CYCLE'));
    await assert.rejects(mutate('categories', 'patch', root.id, {revision: 1, name: 'stale'}), {code: 'REVISION_CONFLICT'});
    await mutate('categories', 'delete', empty.id, {revision: empty.revision});
  });

  await t.test('definition changes validate both snapshots and strict scalar values', async () => {
    const numeric = definitions.find(definition => definition.type === 'number');
    const enumeration = definitions.find(definition => definition.type === 'enum');
    for (const changes of [{type: 'text', unit: null}, {unit: 'м'}]) {
      await assert.rejects(mutate('definitions', 'patch', numeric.id, {revision: numeric.revision, ...changes}),
        error => error.status === 409);
    }
    await assert.rejects(mutate('definitions', 'delete', numeric.id, {revision: numeric.revision}), {code: 'REFERENCE_IN_USE'});
    await assert.rejects(mutate('definitions', 'patch', enumeration.id, {revision: enumeration.revision,
      options: [{id: 'blue', label: 'Синий'}]}), {code: 'REFERENCE_IN_USE'});
    const updated = await mutate('definitions', 'patch', enumeration.id, {revision: enumeration.revision,
      options: [...enumeration.options, {id: 'blue', label: 'Синий'}]});
    assert.equal(updated.invalidation, 'pending');
    const registry = await loadReferences();
    for (const attribute of attributes) {
      assert.throws(() => validateContent({...content, attributes: [{...attribute, value: {bad: 1}}]}, registry),
        {code: 'INVALID_ATTRIBUTE'});
    }
    await assert.rejects(saveProductDraft({externalId: 'a', revision: 1, actor: 'staff',
      draft: {attributes: [{definitionId: numeric.id, type: 'number', value: '20'}]}}), {code: 'INVALID_ATTRIBUTE'});
    // The persistent gate also covers draft writers, not just HTTP reference edits.
    await withReferenceWrite(async () => {
      await assert.rejects(mutate('definitions', 'patch', numeric.id, {revision: numeric.revision, name: 'blocked'}),
        {code: 'REFERENCE_BUSY'});
    });
    assert.equal(await References.WriteLock.countDocuments(), 0);
  });

  await t.test('unresolved media cannot produce invented public URLs before AC-11', async () => {
    await ProductCard.collection.updateOne({externalId: 'a'}, {$set: {
      'published.content.gallery': [{assetId: 'PRIVATE-UPLOAD', alt: 'Private upload'}],
    }});
    try {
      const {response, body} = await get('/product/a');
      assert.equal(response.status, 503);
      assert.ok(!JSON.stringify(body).includes('PRIVATE-UPLOAD'));
      assert.equal((await get('/catalog-tree')).response.status, 200);
      assert.equal((await get('/catalog-filters/' + root.id)).response.status, 200);
    } finally {
      await ProductCard.collection.updateOne({externalId: 'a'}, {$set: {'published.content.gallery': []}});
    }
  });

  await t.test('all reference endpoints enforce staff cookie and CSRF before handlers', async () => {
    const previousEnv = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL};
    process.env.NODE_ENV = 'test'; process.env.PUBLIC_URL = 'http://shop.example.test';
    try {
      const staff = await Staff.create({email: 'fixture@example.invalid', password: 'unused-hash', name: 'Fixture',
        role: 'staff', active: true, sessionVersion: 1});
      const token = 'a'.repeat(43);
      await StaffSession.create({_id: digestToken(token), staffId: staff._id, sessionVersion: 1,
        csrfToken: 'b'.repeat(43), expiresAt: new Date(Date.now() + 60000)});
      for (const resource of ['categories', 'attribute-definitions']) {
        for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
          const suffix = ['PATCH', 'DELETE'].includes(method) ? '/any-id' : '';
          const url = `${base}/admin/${resource}${suffix}`;
          for (const headers of [{}, {authorization: 'Bearer buyer-token'}])
            assert.equal((await fetch(url, {method, headers})).status, 401);
          if (method !== 'GET') assert.equal((await fetch(url, {method, headers: {cookie: `gelion-staff=${token}`}})).status, 403);
        }
        const headers = {cookie: `gelion-staff=${token}`};
        assert.equal((await fetch(`${base}/admin/${resource}`, {headers})).status, 200);
        const invalid = await fetch(`${base}/admin/${resource}`, {method: 'POST', headers: {...headers,
          origin: process.env.PUBLIC_URL, 'x-csrf-token': 'b'.repeat(43), 'content-type': 'application/json'},
          body: JSON.stringify({name: 'invalid', actor: 'injected'})});
        assert.equal(invalid.status, 400);
      }
      for (const role of ['staff', 'admin']) {
        await Staff.updateOne({_id: staff._id}, {$set: {role}});
        const headers = {cookie: `gelion-staff=${token}`, origin: process.env.PUBLIC_URL,
          'x-csrf-token': 'b'.repeat(43), 'content-type': 'application/json'};
        const createdResponse = await fetch(`${base}/admin/categories`, {method: 'POST', headers,
          body: JSON.stringify({name: role, slug: role, parentId: null, sortOrder: 1, active: true})});
        assert.equal(createdResponse.status, 201);
        const created = await createdResponse.json();
        assert.equal(created.category.updatedBy, String(staff._id));
        assert.equal(created.invalidation, 'pending');
        const renamedResponse = await fetch(`${base}/admin/categories/${created.category.id}`, {method: 'PATCH', headers,
          body: JSON.stringify({revision: created.category.revision, name: role + ' renamed'})});
        assert.equal(renamedResponse.status, 200);
        const renamed = await renamedResponse.json();
        const deletedResponse = await fetch(`${base}/admin/categories/${created.category.id}`, {method: 'DELETE', headers,
          body: JSON.stringify({revision: renamed.category.revision})});
        assert.equal(deletedResponse.status, 204);
      }
      await Staff.updateOne({_id: staff._id}, {$set: {role: 'admin'}});
      assert.equal((await fetch(`${base}/admin/categories`, {headers: {cookie: `gelion-staff=${token}`}})).status, 200);
      await Staff.updateOne({_id: staff._id}, {$set: {active: false}});
      assert.equal((await fetch(`${base}/admin/categories`, {headers: {cookie: `gelion-staff=${token}`}})).status, 401);
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  await t.test('real reference adapter explain with 3000 published cards', async () => {
    await ProductCard.collection.insertMany(Array.from({length: 2997}, (_, index) => makeCard('bulk-' + index)));
    const reader = await readerFactory.pin();
    const started = performance.now();
    const result = await reader.page({...paging, sort: {price: 1, externalId: 1, _id: 1}}, root.id);
    assert.equal(result.total, 3000);
    const pagePipeline = lastPipeline;
    const explain = await ProductCard.aggregate(pagePipeline).explain('executionStats');
    const erp = explain.stages.find(stage => stage.$lookup?.from === 'product_erp');
    assert.ok(erp.indexesUsed.includes('importId_1_externalId_1'));
    assert.equal(erp.collectionScans, 0);
    const pageMs = performance.now() - started;
    await reader.detail('a');
    const detailExplain = await ProductCard.aggregate(lastPipeline).explain('executionStats');
    assert.equal(detailExplain.stages[0].$cursor.executionStats.totalDocsExamined, 1);
    t.diagnostic(`3000 cards, production references: page+explain ${pageMs.toFixed(1)}ms; ERP index used, zero ERP scans; detail examines 1 card`);
  });
});
