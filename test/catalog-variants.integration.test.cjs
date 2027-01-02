const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const {prepareCatalogStorage, ensureProductCard, saveProductDraft} = require('../services/catalog-storage');
const {mutateReferences} = require('../services/catalog-references');
const {publish} = require('../services/admin-products');
const groups = require('../services/variant-groups');
const {reconcileCatalogInvalidation, getCatalogFreshness} = require('../services/catalog-invalidation');
const catalog = require('../services/catalog-reader');
const app = require('../app');

const paging = {page: 1, limit: 20, skip: 0, sort: {name: 1, externalId: 1, _id: 1}};

test('public variants: pinned detail, grouped listings/facets, SKU feed and durable versions', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gelion-public-variants-'));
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
    assert.ok(path.basename(target).startsWith('gelion-public-variants-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  const uri = `mongodb://127.0.0.1:${port}/public_variants_test`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'first', catalogVersion: 'first'});
  const category = async (slug, parentId = null) => (await mutateReferences('categories', 'create', undefined,
    {name: slug, slug, parentId, sortOrder: 0, active: true}, 'fixture')).item;
  const root = await category('root');
  const leaf = await category('leaf', root.id);
  const other = await category('other', root.id);
  const definition = (await mutateReferences('definitions', 'create', undefined,
    {name: 'Material', type: 'text', unit: null, options: [], categoryIds: [root.id], filterable: true}, 'fixture')).item;
  const ids = ['a', 'b', 'c', 'missing', 'single', 'other', 'draft'];
  for (const id of ids) {
    await ensureProductCard({externalId: id, sourceName: `SKU ${id}`, actor: 'fixture'});
    const card = await ProductCard.findOne({externalId: id}).lean();
    const saved = await saveProductDraft({externalId: id, revision: card.revision, actor: 'fixture', draft: {
      name: id === 'single' ? 'A standalone' : `SKU ${id}`, categoryId: id === 'other' ? other.id : leaf.id,
      attributes: [{definitionId: definition.id, type: 'text', value: id === 'b' ? 'metal' : 'plastic'}],
    }});
    if (id !== 'draft') await publish(id, saved.revision, 'fixture');
  }
  const row = (importId, id, price, quantity) => ({importId, externalId: id, sourceName: `ERP ${id}`,
    price, quantity, currency: 'RUB', priceTypeId: 'retail', unit: 'шт', unitCode: '796'});
  await ProductErp.create([
    row('first', 'a', 5, 0), row('first', 'b', 20, 2), row('first', 'c', 10, 4),
    row('first', 'single', 15, 1), row('first', 'other', 100, 1),
    row('second', 'a', 50, 1), row('second', 'b', 200, 0), row('second', 'c', 100, 0),
  ]);
  const content = {name: 'Ёлка краны', option: {name: 'Диаметр', unit: 'мм'},
    members: ['missing', 'a', 'b', 'c'].map((id, i) => ({id, label: String(i + 1)}))};
  let group = await groups.mutate('create', undefined, {draft: content}, 'fixture');
  const factory = catalog.createCatalogReader({mode: 'persistent', variants: true});
  const disabled = catalog.createCatalogReader({mode: 'persistent'});
  const before = (await factory.pin()).version;
  const publication = await groups.mutate('publish', group.id, {revision: group.revision}, 'fixture');
  group = publication.group;
  const pinned = await factory.pin();
  assert.notEqual(pinned.version, before);
  assert.equal(publication.catalogVersion, (await disabled.pin()).version);
  t.mock.method(catalog, 'pin', factory.pin);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const get = async endpoint => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${endpoint}`);
    assert.equal(response.status, 200, endpoint);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return {body: await response.json(), headers: response.headers};
  };

  await t.test('detail preserves requested SKU, ordered variants, availability and public DTO boundary', async () => {
    const detail = (await get('/product/a')).body;
    assert.equal(detail.id, 'a'); assert.equal(detail.name, 'SKU a'); assert.equal(detail.price, 5);
    assert.deepEqual(detail.variantGroup, {id: group.id, name: content.name, option: content.option});
    assert.deepEqual(detail.variants.map(item => [item.id, item.label, item.availability]), [
      ['missing', '1', 'unavailable'], ['a', '2', 'on_request'], ['b', '3', 'available'], ['c', '4', 'available'],
    ]);
    const slug = (await ProductCard.findOne({externalId: 'a'}).lean()).slug;
    assert.deepEqual((await get('/product/' + slug)).body, detail);
    assert.equal((await get('/product/single')).body.variantGroup, undefined);
    assert.equal((await disabled.pin()).version === pinned.version, false);
    assert.equal((await (await disabled.pin()).detail('a')).variants, undefined);
    assert.ok(!JSON.stringify(detail).includes('publishedBy'));
    assert.deepEqual((await pinned.orderProducts(['a', 'b'])).map(item => item.id).sort(), ['a', 'b']);
    assert.ok((await pinned.orderProducts(['a', 'b'])).every(item => !item.variantGroup));
  });

  await t.test('filter then representative then sort/count/page; text includes group prefix', async () => {
    const page = (await get(`/catalog/${leaf.id}`)).body;
    assert.equal(page.total, 2);
    assert.deepEqual(page.products.map(item => item.id), ['single', 'b']);
    assert.equal(page.products[1].variants, undefined);
    assert.equal((await get(`/catalog/${leaf.id}?maxPrice=10`)).body.products[0].id, 'c');
    assert.equal((await get(`/catalog/${leaf.id}?maxPrice=5`)).body.products[0].id, 'a');
    assert.equal((await get(`/catalog/${leaf.id}?inStock=true`)).body.products.at(-1).id, 'b');
    for (const direction of ['asc', 'desc']) {
      const sorted = (await get(`/catalog/${leaf.id}?sort=price-${direction}`)).body.products;
      assert.deepEqual(sorted.map(item => item.price), direction === 'asc' ? [15, 20] : [20, 15]);
    }
    const first = (await get(`/catalog/${root.id}?limit=1&page=1`)).body;
    const second = (await get(`/catalog/${root.id}?limit=1&page=2`)).body;
    const third = (await get(`/catalog/${root.id}?limit=1&page=3`)).body;
    assert.equal(first.totalPages, 3);
    assert.equal(new Set([first, second, third].map(page => page.products[0].id)).size, 3);
    assert.equal((await get(`/catalog/${root.id}?limit=1&page=4`)).body.products.length, 0);
    assert.deepEqual((await pinned.search(/^елка/, paging)).map(item => item.id), ['b']);
    assert.deepEqual((await pinned.search(/^sku a/, paging)).map(item => item.id), ['a']);
    const search = (await get('/search?q=' + encodeURIComponent('ЁЛКА'))).body;
    assert.deepEqual(search.results.map(item => item.id), ['b']);
    const all = await get('/product?limit=100');
    assert.equal(all.headers.get('x-total'), '6');
    assert.equal(all.body.length, 6);
    assert.ok(all.body.every(item => !item.variantGroup && !item.variants));
    const skuPages = [];
    for (let page = 1; page <= 6; page++) {
      const result = await get(`/product?limit=1&page=${page}`);
      assert.equal(result.headers.get('x-catalog-version'), pinned.version);
      skuPages.push(result.body[0].id);
    }
    assert.equal(new Set(skuPages).size, 6);
    const rollbackPage = await (await disabled.pin()).page(paging, leaf.id);
    assert.equal(rollbackPage.total, 5);
    assert.ok(rollbackPage.products.every(item => !item.variantGroup));
  });

  await t.test('on-request ties follow editor order; unavailable representative has null price last', async () => {
    await ProductErp.create(['a', 'b', 'c', 'single'].map(id => row('requests', id, 15, 0)));
    await ProductErp.create(row('none', 'single', 15, 1));
    for (const [importId, representative] of [['requests', 'a'], ['none', 'missing']]) {
      await CatalogState.updateOne({_id: 'catalog'}, {$set: {activeImportId: importId, catalogVersion: importId}});
      const reader = await factory.pin();
      for (const direction of [1, -1]) {
        const page = await reader.page({...paging, sort: {price: direction, externalId: 1, _id: 1}}, leaf.id);
        assert.equal(page.products.find(item => item.variantGroup).id, representative);
        if (importId === 'none') assert.equal(page.products.at(-1).price, null);
      }
      assert.equal((await reader.detail('missing')).variants[0].availability, 'unavailable');
    }
    await CatalogState.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'first', catalogVersion: 'first'}});
  });

  await t.test('tree/facets deduplicate per node/value while price range uses all valid SKU', async () => {
    const tree = await pinned.tree();
    assert.equal(tree.find(item => item.id === root.id).productCount, 3);
    assert.equal(tree.find(item => item.id === leaf.id).productCount, 2);
    const filters = await pinned.filters(leaf.id);
    assert.deepEqual(filters.price, {min: 5, max: 20});
    assert.equal(filters.categories[0].count, 2);
    assert.deepEqual(filters.attributes[0].values, [{value: 'metal', count: 1}, {value: 'plastic', count: 2}]);
  });

  await t.test('draft does not change version; pinned groups/ERP survive concurrent publish and switch', async () => {
    const saved = await groups.mutate('save', group.id, {revision: group.revision,
      draft: {...content, name: 'New name', members: [...content.members].reverse()}}, 'fixture');
    assert.equal((await factory.pin()).version, pinned.version);
    group = (await groups.mutate('publish', group.id, {revision: saved.revision}, 'fixture')).group;
    await CatalogState.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'second', catalogVersion: 'second'}});
    const [oldDetail, oldPage, next] = await Promise.all([
      pinned.detail('a'), pinned.page(paging, leaf.id), factory.pin(),
    ]);
    assert.deepEqual(oldDetail.variants.map(item => item.id), content.members.map(item => item.id));
    assert.equal(oldDetail.price, 5);
    assert.equal(oldPage.products.at(-1).id, 'b');
    assert.notEqual(next.version, pinned.version);
    const nextDetail = await next.detail('a');
    assert.equal(nextDetail.variantGroup.name, 'New name');
    assert.equal(nextDetail.price, 50);
    assert.deepEqual(nextDetail.variants.map(item => item.id), [...content.members].reverse().map(item => item.id));
    assert.equal((await next.page(paging, leaf.id)).products.find(item => item.variantGroup).id, 'a');
    await groups.mutate('unpublish', group.id, {revision: group.revision}, 'fixture');
    const ungrouped = await factory.pin();
    assert.notEqual(ungrouped.version, next.version);
    assert.equal((await ungrouped.page(paging, leaf.id)).total, 5);
    assert.equal((await ungrouped.detail('a')).variants, undefined);
    assert.equal((await next.detail('a')).variantGroup.name, 'New name');
  });

  await t.test('durable invalidation survives restart and acknowledgement leaves token unchanged', async () => {
    const version = (await factory.pin()).version;
    await assert.rejects(reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'variant-group') throw new Error('injected failure');
    }}), /injected failure/);
    assert.equal((await getCatalogFreshness()).pending.variantGroups, 1);
    await mongoose.disconnect();
    await mongoose.connect(uri);
    await reconcileCatalogInvalidation();
    assert.equal((await getCatalogFreshness()).pending.variantGroups, 0);
    assert.equal((await factory.pin()).version, version);
  });
});
