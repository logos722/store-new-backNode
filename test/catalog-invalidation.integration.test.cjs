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
const References = require('../models/catalog-references.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const {prepareCatalogStorage, ensureProductCard, saveProductDraft} = require('../services/catalog-storage');
const {mutateReferences} = require('../services/catalog-references');
const {publish} = require('../services/admin-products');
const {reconcileCatalogInvalidation, getCatalogFreshness} = require('../services/catalog-invalidation');
const catalog = require('../services/catalog-reader');
const app = require('../app');

test('AC-20 durable intents, public callers and staff diagnostics on isolated Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ac20-mongo-'));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('ac20-mongo-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  const uri = `mongodb://127.0.0.1:${port}/freshness_test`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const previous = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL};
  Object.assign(process.env, {NODE_ENV: 'test', PUBLIC_URL: 'http://shop.example.test'});
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'first', catalogVersion: 'erp-first', invalidation: 'pending'});
  const created = await mutateReferences('categories', 'create', undefined,
    {name: 'Root', slug: 'root', parentId: null, sortOrder: 0, active: true}, 'staff');
  let category = created.item;
  await ensureProductCard({externalId: 'p', sourceName: 'Initial', actor: 'staff'});
  const card = await ProductCard.findOne({externalId: 'p'}).lean();
  const draft = {name: 'Published', description: '', categoryId: category.id, gallery: [], attributes: []};
  // Use the real editor mutations, not direct writes of publication intents.
  const saved = await saveProductDraft({externalId: 'p', revision: card.revision, draft, actor: 'staff'});
  await publish('p', saved.revision, 'staff');
  await ProductErp.create({importId: 'first', externalId: 'p', sourceName: 'ERP', price: 10,
    quantity: 3, priceTypeId: 'retail', currency: 'RUB', unit: 'шт', unitCode: '796'});
  const persistent = catalog.createCatalogReader({mode: 'persistent'});
  t.mock.method(catalog, 'pin', persistent.pin);
  const token = 'a'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
    {staffId: staff._id, expiresAt: new Date(Date.now() + 600000), sessionVersion: 1} : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async endpoint => {
    const response = await fetch(base + endpoint, {headers: {cookie: `gelion-staff=${token}`}});
    return {response, body: await response.json()};
  };
  const callers = ['/product/p', `/catalog/${category.id}`, '/search?q=Published', '/categories',
    '/catalog-tree', `/catalog-filters/${category.id}`, '/product'];
  const versions = async () => {
    const result = [];
    for (const endpoint of callers) {
      const {response, body} = await get(endpoint);
      assert.equal(response.status, 200, endpoint);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      result.push(body.catalogVersion || response.headers.get('x-catalog-version'));
    }
    assert.ok(result[0]);
    assert.ok(result.every(version => version === result[0]));
    return result[0];
  };

  await t.test('failure remains pending, retry completes without changing the public version or published content', async () => {
    const before = await versions();
    const published = await ProductCard.findOne({externalId: 'p'}).lean();
    await assert.rejects(reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'publication') throw new Error('injected ack failure');
    }}), /injected/);
    assert.equal((await getCatalogFreshness()).pending.publications, 1);
    assert.equal((await ProductCard.findOne({externalId: 'p'}).lean()).publicationInvalidation, 'pending');
    await mongoose.disconnect();
    await mongoose.connect(uri);
    await reconcileCatalogInvalidation();
    assert.equal((await getCatalogFreshness()).invalidation, 'complete');
    assert.equal(await versions(), before);
    const acknowledged = await ProductCard.findOne({externalId: 'p'}).lean();
    assert.equal(acknowledged.publicationInvalidation, 'complete');
    assert.deepEqual(acknowledged.published, published.published);
    assert.equal(acknowledged.revision, published.revision);
    await reconcileCatalogInvalidation();
    assert.equal(await versions(), before);
  });

  await t.test('category changes reach all public callers; a newer registry intent survives a stale acknowledgement', async () => {
    const before = await versions();
    const rename = async name => {
      const result = await mutateReferences('categories', 'patch', category.id,
        {revision: category.revision, name}, 'staff');
      category = result.item;
    };
    await rename('Renamed');
    const after = await versions();
    assert.notEqual(after, before);
    assert.equal((await get('/product/p')).body.category, 'Renamed');
    await reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'references') await rename('Newer');
    }});
    assert.equal((await References.findById('catalog').lean()).invalidation, 'pending');
    await reconcileCatalogInvalidation();
    assert.equal((await getCatalogFreshness()).invalidation, 'complete');
    assert.equal((await get('/catalog-tree')).body.categories[0].name, 'Newer');
  });

  await t.test('draft save leaves public token untouched; concurrent publish is not acknowledged by its predecessor', async () => {
    const before = await versions();
    const current = await ProductCard.findOne({externalId: 'p'}).lean();
    const saved = await saveProductDraft({externalId: 'p', revision: current.revision,
      draft: {...draft, name: 'New published'}, actor: 'staff'});
    assert.equal(await versions(), before);
    assert.equal((await getCatalogFreshness()).pending.publications, 0);
    const published = await publish('p', saved.revision, 'staff');
    const version = (await persistent.pin()).version;
    assert.notEqual(version, before);
    await reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'publication') await publish('p', published.product.revision, 'staff');
    }});
    assert.equal((await getCatalogFreshness()).pending.publications, 1);
    await reconcileCatalogInvalidation();
    assert.equal((await get('/product/p')).body.name, 'New published');
    assert.equal((await get('/search?q=New')).body.results[0].name, 'New published');
  });

  await t.test('staff diagnostics reject unauthorized callers/query and sanitize storage failures', async st => {
    const result = await get('/admin/catalog-freshness');
    assert.equal(result.response.status, 200);
    assert.equal(result.response.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.body.scope, 'backend');
    assert.equal(result.body.policy, 'no-store');
    assert.equal(result.body.invalidation, 'complete');
    assert.equal((await get('/admin/catalog-freshness?limit=1')).response.status, 400);
    staff.role = 'user';
    assert.equal((await get('/admin/catalog-freshness')).response.status, 403);
    staff.role = 'staff';
    st.mock.method(CatalogState, 'countDocuments', () => {throw new Error('secret db failure');});
    const failure = await get('/admin/catalog-freshness');
    assert.equal(failure.response.status, 503);
    assert.equal(failure.body.error.code, 'CATALOG_UNAVAILABLE');
    assert.ok(!JSON.stringify(failure.body).includes('secret'));
  });

  await t.test('a killed consumer leaves its intent durable and a restarted consumer acknowledges it', async st => {
    const current = await ProductCard.findOne({externalId: 'p'}).lean();
    await publish('p', current.revision, 'staff');
    const version = (await persistent.pin()).version;
    const script = `
      const mongoose = require('mongoose');
      const {reconcileCatalogInvalidation} = require('./services/catalog-invalidation');
      (async () => {
        await mongoose.connect(process.argv[1]);
        await reconcileCatalogInvalidation({beforeAcknowledge: async () => {
          if (process.argv[2] === 'pause') {console.log('READY'); await new Promise(() => {});}
        }});
        await mongoose.disconnect();
      })().catch(() => process.exit(1));
    `;
    const child = spawn(process.execPath, ['-e', script, uri, 'pause'],
      {stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true});
    st.after(() => {if (child.exitCode === null) child.kill();});
    const exited = once(child, 'exit');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Consumer did not reach checkpoint')), 5000);
      child.once('error', reject);
      exited.then(() => reject(new Error('Consumer exited before checkpoint')));
      child.stdout.on('data', data => {
        if (String(data).includes('READY')) {clearTimeout(timeout); resolve();}
      });
    });
    child.kill();
    await exited;
    assert.equal((await getCatalogFreshness()).pending.publications, 1);
    const restarted = spawn(process.execPath, ['-e', script, uri, 'resume'],
      {stdio: 'ignore', windowsHide: true});
    st.after(() => {if (restarted.exitCode === null) restarted.kill();});
    const [exitCode] = await once(restarted, 'exit');
    assert.equal(exitCode, 0);
    assert.equal((await getCatalogFreshness()).invalidation, 'complete');
    assert.equal((await persistent.pin()).version, version);
  });
});
