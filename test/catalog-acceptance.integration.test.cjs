const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {performance} = require('node:perf_hooks');
const {randomUUID} = require('node:crypto');
const mongoose = require('mongoose');
const sharp = require('sharp');
const bcrypt = require('bcryptjs');

test('AC-24 real archive to published catalog, repeat, disappear/return and 3000 products', {
  skip: !process.env.MONGOD_BINARY || !process.env.TEST_7Z_PATH,
  timeout: process.env.AC24_BROWSER_FRONTEND_ROOT ? 1800000 : process.env.AC24_REAL_ARCHIVE ? 600000 : 180000,
}, async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ac24-acceptance-'));
  const dbpath = path.join(temporary, 'mongo');
  await fs.mkdir(dbpath);
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', dbpath, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temporary, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temporary);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('ac24-acceptance-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(`mongodb://127.0.0.1:${port}/ac24_fixture`, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const apiProbe = createServer();
  await new Promise(resolve => apiProbe.listen(0, '127.0.0.1', resolve));
  const apiPort = apiProbe.address().port;
  await new Promise(resolve => apiProbe.close(resolve));
  const settings = {NODE_ENV: 'test', PUBLIC_URL: 'http://shop.example.test',
    IMPORT_UPLOAD_ROOT: path.join(temporary, 'uploads'), IMPORT_7Z_PATH: process.env.TEST_7Z_PATH,
    IMPORT_DISK_RESERVE_BYTES: '1024', MEDIA_ROOT: path.join(temporary, 'media'),
    CATALOG_READER_MODE: 'persistent', IMAGE_HOST: `http://127.0.0.1:${apiPort}`};
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const {prepareCatalogStorage, ensureProductCard} = require('../services/catalog-storage');
  const {CatalogState, ProductCard, ProductErp} = require('../models/catalog-storage.model');
  const {Staff} = require('../models/staff.model');
  const {mutateReferences} = require('../services/catalog-references');
  const {runImportOnce} = require('../services/import-worker');
  const {reconcileCatalogInvalidation} = require('../services/catalog-invalidation');
  const {importLimits} = require('../services/import-limits');
  t.mock.method(require('nodemailer'), 'createTransport', () => ({sendMail: async () => ({messageId: 'fixture'})}));
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'initial-fixture', catalogVersion: 'initial'});
  // This fixture starts after migration. Migration/restore has its own real suite.
  await mongoose.connection.db.collection('catalog_migrations').insertOne({_id: 'fixture', status: 'complete'});
  const category = (await mutateReferences('categories', 'create', undefined,
    {name: 'ПВХ', slug: 'PVC', parentId: null, sortOrder: 0, active: true}, 'fixture')).item;
  const definition = (await mutateReferences('definitions', 'create', undefined,
    {name: 'Материал', type: 'text', unit: null, options: [], categoryIds: [category.id], filterable: true}, 'fixture')).item;
  const existing = await ensureProductCard({externalId: 'existing', sourceName: 'Existing', actor: 'fixture'});
  const content = {name: 'Existing published', description: 'Keep content', categoryId: category.id, attributes: [], gallery: []};
  await ProductCard.updateOne({_id: existing._id}, {$set: {draft: content,
    published: {revision: 1, content, publishedAt: new Date(), publishedBy: 'fixture'}}});
  const app = require('../app');
  const server = app.listen(apiPort, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const actors = [];
  for (let index = 0; index < 3; index++) {
    const email = `ac24-${index}@example.invalid`, password = 'Fixture-only-24!';
    await Staff.create({email, name: `Fixture ${index}`, password: await bcrypt.hash(password, 4), role: 'staff'});
    const login = await fetch(base + '/api/admin/session', {method: 'POST',
      headers: {origin: settings.PUBLIC_URL, 'content-type': 'application/json'}, body: JSON.stringify({email, password})});
    assert.equal(login.status, 200);
    actors.push({origin: settings.PUBLIC_URL, cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await login.json()).csrfToken});
  }
  async function request(route, {method = 'GET', body, actor = 0, expected = 200, publicRequest = false, extraHeaders = {}} = {}) {
    const multipart = body instanceof FormData;
    const response = await fetch(base + '/api' + route, {method,
      headers: {...(publicRequest ? {} : actors[actor]), ...extraHeaders,
        ...(body !== undefined && !multipart ? {'content-type': 'application/json'} : {})},
      ...(body === undefined ? {} : {body: multipart ? body : JSON.stringify(body)})});
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
    if (route.startsWith('/admin')) assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return result;
  }
  const timings = [];
  async function prepare(ids, price = 12.5, quantity = '0') {
    const started = performance.now();
    const directory = await fs.mkdtemp(path.join(temporary, 'xml-'));
    const products = ids.map(id => `<Товар><Ид>${id}</Ид><Наименование>ERP ${id}</Наименование><Артикул>A-${id}</Артикул><БазоваяЕдиница Код="796">шт</БазоваяЕдиница><Картинка>missing.jpg</Картинка></Товар>`).join('');
    const quantityXml = quantity === null ? '' : `<Количество>${quantity}</Количество>`;
    const priceXml = price === null ? '' : `<Цены><Цена><ИдТипаЦены>retail</ИдТипаЦены><ЦенаЗаЕдиницу>${price}</ЦенаЗаЕдиницу><Валюта>RUB</Валюта></Цена></Цены>`;
    const offers = ids.map(id => `<Предложение><Ид>${id}</Ид>${quantityXml}${priceXml}</Предложение>`).join('');
    await fs.writeFile(path.join(directory, 'import.xml'), `<КоммерческаяИнформация><Каталог СодержитТолькоИзменения="false"><Товары>${products}</Товары></Каталог></КоммерческаяИнформация>`);
    await fs.writeFile(path.join(directory, 'offers.xml'), `<КоммерческаяИнформация><ПакетПредложений СодержитТолькоИзменения="false"><Предложения>${offers}</Предложения></ПакетПредложений></КоммерческаяИнформация>`);
    const archive = path.join(directory, 'catalog.7z');
    execFileSync(process.env.TEST_7Z_PATH, ['a', '-t7z', archive, 'import.xml', 'offers.xml'], {cwd: directory, stdio: 'pipe', windowsHide: true});
    const prepared = await prepareArchive(archive, 'retail');
    timings.push({phase: 'archive-upload-prepare-review', products: ids.length, ms: Math.round(performance.now() - started)});
    return prepared;
  }
  async function prepareArchive(archive, priceTypeId) {
    const form = new FormData();
    form.append('file', new Blob([await fs.readFile(archive)]), 'catalog.7z');
    const {job} = await request('/admin/imports', {method: 'POST', body: form, expected: 202});
    assert.equal(await runImportOnce({limits: importLimits(), priceTypeId}), true);
    const report = await request(`/admin/imports/${job.id}/report`);
    assert.equal(report.summary.errors, 0);
    const review = await request(`/admin/imports/${job.id}/review`, {method: 'POST', body: {reportVersion: report.reportVersion}});
    return {id: job.id, report, body: {reportVersion: review.reportVersion, reviewId: review.reviewId}};
  }
  async function apply(job) {
    const started = performance.now();
    await request(`/admin/imports/${job.id}/apply`, {method: 'POST', body: job.body, expected: 202});
    await reconcileCatalogInvalidation();
    timings.push({phase: 'apply-invalidation', ms: Math.round(performance.now() - started)});
  }
  const product = id => request('/product/' + id, {publicRequest: true});
  const detail = id => request('/admin/products/' + id);
  const save = async (id, draft, actor = 0, revision) => request('/admin/products/' + id, {method: 'PATCH', actor,
    body: {revision: revision ?? (await detail(id)).revision, draft}});
  const publish = async id => request('/admin/products/' + id + '/publish', {method: 'POST', body: {revision: (await detail(id)).revision}});

  await t.test('existing+new, real upload/review/apply, private gallery, CAS, publish and repeat', async () => {
    const first = await prepare(['existing', 'new']);
    assert.equal((await product('existing')).price, null);
    await apply(first);
    assert.equal((await product('existing')).price, 12.5);
    assert.equal((await product('existing')).slug, existing.slug);
    await request('/product/new', {publicRequest: true, expected: 404});
    assert.equal((await request('/catalog/PVC', {publicRequest: true})).total, 1);
    const png = await sharp({create: {width: 12, height: 8, channels: 3, background: 'red'}}).png().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([png], {type: 'image/png'}), 'photo.png');
    form.append('productExternalId', 'new');
    const {asset} = await request('/admin/media', {method: 'POST', body: form, expected: 201});
    const initialRevision = (await detail('new')).revision;
    await save('new', {name: 'Manual new', description: 'Manual description', categoryId: category.id,
      attributes: [{definitionId: definition.id, type: 'text', value: 'ПВХ'}],
      gallery: [{assetId: asset.id, alt: 'Photo'}]}, 0, initialRevision);
    await request('/admin/products/new', {method: 'PATCH', actor: 1, expected: 409,
      body: {revision: initialRevision, draft: {name: 'Lost write'}}});
    await request('/product/new', {publicRequest: true, expected: 404});
    assert.equal((await fetch(base + `/api/media/${asset.id}`)).status, 404);
    assert.equal((await request('/admin/products/new/preview')).product.name, 'Manual new');
    assert.equal((await fetch(base + '/api/admin/products/new/preview')).status, 401);
    await publish('new');
    assert.equal((await product('new')).name, 'Manual new');
    assert.equal((await fetch(base + `/api/media/${asset.id}`)).status, 200);
    const published = await product('new');
    await save('new', {description: 'Unpublished edit'}, 2);
    assert.equal((await product('new')).description, published.description);
    const second = await prepare(['existing', 'new'], 25);
    assert.equal((await product('new')).price, 12.5);
    await apply(second);
    const after = await product('new');
    assert.equal(after.price, 25);
    for (const key of ['id', 'slug', 'name', 'description', 'gallery', 'categoryId', 'attributes']) assert.deepEqual(after[key], published[key]);
    assert.equal((await detail('new')).draft.description, 'Unpublished edit');
    assert.equal(await ProductCard.countDocuments(), 2);
    assert.equal((await ProductCard.findOne({externalId: 'existing'}))._id.toString(), existing._id.toString());
    await request(`/admin/imports/${second.id}/apply`, {method: 'POST', body: second.body});
    assert.equal(await ProductCard.countDocuments(), 2);
  });
  await t.test('missing/negative quantity becomes on_request; missing price blocks new orders and preserves replay/content', async () => {
    const before = await product('new');
    const noQuantity = await prepare(['existing', 'new'], 12.5, null);
    assert.equal(noQuantity.report.summary.warnings, 2);
    assert.ok(noQuantity.report.items.every(item => item.issues.some(issue => issue.code === 'QUANTITY_MISSING')));
    await apply(noQuantity);
    assert.equal((await product('new')).stock, 0);
    assert.equal((await product('new')).availability, 'on_request');
    const key = randomUUID();
    const body = {items: [{id: 'new', quantity: 3}], customerInfo: {name: 'Fixture',
      email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: true}};
    const order = await request('/orders', {method: 'POST', body, publicRequest: true, expected: 201,
      extraHeaders: {'Idempotency-Key': key}});
    assert.equal(order.total, 37.5);
    assert.equal(order.items[0].availability, 'on_request');
    const noPrice = await prepare(['existing', 'new'], null, '-3');
    assert.equal(noPrice.report.summary.warnings, 4);
    await apply(noPrice);
    const unavailable = await product('new');
    assert.equal(unavailable.price, null);
    assert.equal(unavailable.canPurchase, false);
    assert.equal(unavailable.reason, 'PRICE_MISSING');
    for (const field of ['id', 'slug', 'name', 'description', 'gallery', 'attributes', 'categoryId']) {
      assert.deepEqual(unavailable[field], before[field]);
    }
    const admin = await detail('new');
    assert.equal(admin.erp.presence, 'present');
    assert.equal(admin.erp.price, null);
    assert.equal(admin.erp.quantity, 0);
    assert.equal((await request('/admin/products/new/preview')).product.reason, 'PRICE_MISSING');
    const search = await request('/search?q=Manual', {publicRequest: true});
    assert.equal(search.results.find(item => item.id === 'new').reason, 'PRICE_MISSING');
    const rejected = await request('/orders', {method: 'POST', body, publicRequest: true, expected: 422,
      extraHeaders: {'Idempotency-Key': randomUUID()}});
    assert.equal(rejected.error, 'PRODUCT_UNAVAILABLE');
    const replay = await request('/orders', {method: 'POST', body, publicRequest: true, expected: 201,
      extraHeaders: {'Idempotency-Key': key}});
    assert.equal(replay.orderId, order.orderId);
    assert.equal(replay.total, 37.5);
    assert.equal(await mongoose.connection.db.collection('orders').countDocuments(), 1);
    await apply(await prepare(['existing', 'new'], 30, '-0.5'));
    const restored = await product('new');
    assert.equal(restored.price, 30);
    assert.equal(restored.stock, 0);
    assert.equal(restored.availability, 'on_request');
    assert.equal(restored.canPurchase, true);
    assert.equal(restored.slug, before.slug);
  });
  await t.test('missing keeps content/media/URL, return restores price; stale reports cannot apply', async () => {
    const before = await product('new');
    const stale = await prepare(['existing', 'new'], 30);
    await apply(await prepare(['existing']));
    await request(`/admin/imports/${stale.id}/apply`, {method: 'POST', body: stale.body, expected: 409});
    const missing = await product('new');
    assert.equal(missing.price, null); assert.equal(missing.canPurchase, false); assert.equal(missing.reason, 'ERP_MISSING');
    assert.deepEqual(missing.gallery, before.gallery);
    assert.equal(missing.slug, before.slug);
    await apply(await prepare(['existing', 'new'], 50));
    assert.equal((await product('new')).price, 50);
    assert.deepEqual((await product('new')).gallery, before.gallery);
  });
  await t.test('3000 XML rows and concurrent HTTP reads by three independent staff sessions', async () => {
    const ids = ['existing', 'new', ...Array.from({length: 2998}, (_, index) => `scale-${index}`)];
    await apply(await prepare(ids));
    assert.equal(await ProductCard.countDocuments(), 3000);
    // Fixture publication of the extra cards isolates the public read budget from 2998 UI clicks.
    await ProductCard.updateMany({externalId: /^scale-/}, {$set: {draft: content,
      published: {revision: 1, content, publishedAt: new Date(), publishedBy: 'fixture'}}});
    const started = performance.now();
    const responses = await Promise.all(actors.map((_, actor) => request('/admin/products?limit=100', {actor})));
    assert.ok(responses.every(result => result.total === 3000 && result.items.length === 100));
    const catalog = await request('/catalog/PVC?limit=100', {publicRequest: true});
    assert.equal(catalog.total, 3000); assert.equal(catalog.products.length, 100);
    timings.push({phase: 'three-staff-lists-and-public-page', products: 3000, ms: Math.round(performance.now() - started)});
    t.diagnostic(JSON.stringify(timings));
  });
  if (process.env.AC24_REAL_ARCHIVE) {
    await t.test('original 1cbitrix archive applies twice without repacking, preserving normalized offers and content', async () => {
      assert.ok(path.isAbsolute(process.env.AC24_REAL_ARCHIVE));
      assert.ok(process.env.AC24_REAL_PRICE_TYPE_ID, 'Explicit real export price type required');
      const archive = process.env.AC24_REAL_ARCHIVE;
      const first = await prepareArchive(archive, process.env.AC24_REAL_PRICE_TYPE_ID);
      assert.equal(first.report.preparedCount, 556);
      assert.equal(first.report.summary.warnings, 706);
      await apply(first);
      const state = await CatalogState.findById('catalog').lean();
      const rows = await ProductErp.find({importId: state.activeImportId}).lean();
      assert.equal(rows.length, 556);
      assert.equal(rows.filter(row => row.quantity === 0).length, 115);
      assert.equal(rows.filter(row => row.price === null).length, 35);
      const unpriced = rows.find(row => row.price === null);
      const onRequest = rows.find(row => row.price !== null && row.quantity === 0);
      for (const row of [unpriced, onRequest]) {
        await request('/product/' + row.externalId, {publicRequest: true, expected: 404});
        await save(row.externalId, {description: 'Manual real archive content', categoryId: category.id});
        await publish(row.externalId);
      }
      const before = await Promise.all([unpriced, onRequest].map(row => product(row.externalId)));
      assert.equal(before[0].reason, 'PRICE_MISSING');
      assert.equal(before[0].canPurchase, false);
      assert.equal(before[1].availability, 'on_request');
      const repeated = await prepareArchive(archive, process.env.AC24_REAL_PRICE_TYPE_ID);
      assert.equal(repeated.report.summary.unchanged, 556);
      await apply(repeated);
      const after = await Promise.all([unpriced, onRequest].map(row => product(row.externalId)));
      assert.notEqual(after[0].catalogVersion, before[0].catalogVersion);
      const withoutVersion = products => products.map(({catalogVersion, ...product}) => product);
      assert.deepEqual(withoutVersion(after), withoutVersion(before));
      assert.equal(await ProductCard.countDocuments(), 3556);
      t.diagnostic('Real archive: 556 ERP rows; 115 quantity=0; 35 price=null; repeat preserves cards/publication/content');
    });
  }
  if (process.env.AC24_BROWSER_FRONTEND_ROOT) {
    await t.test('optional real Next browser fixture (stop by creating the printed stop file)', async browserTest => {
      const frontend = path.resolve(process.env.AC24_BROWSER_FRONTEND_ROOT);
      await ensureProductCard({externalId: 'browser-draft', sourceName: 'Private draft', actor: 'fixture'});
      const probe = createServer();
      await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
      const nextPort = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      const origin = `http://127.0.0.1:${nextPort}`;
      process.env.PUBLIC_URL = origin;
      const {startImportWorker} = require('../services/import-worker');
      const {startCatalogInvalidationWorker} = require('../services/catalog-invalidation');
      const stopImports = startImportWorker({env: {...process.env, IMPORT_WORKER_ENABLED: 'true', COMMERCE_ML_PRICE_TYPE_ID: 'retail'}});
      const stopInvalidation = startCatalogInvalidationWorker();
      browserTest.after(async () => {await stopImports(); await stopInvalidation();});
      const next = spawn(process.execPath, [path.join(frontend, 'node_modules/next/dist/bin/next'),
        'start', '-H', '127.0.0.1', '-p', String(nextPort)], {cwd: frontend, windowsHide: true,
        env: {...process.env, NODE_ENV: 'production', API_BASE_URL: base, NEXT_TELEMETRY_DISABLED: '1'}, stdio: ['ignore', 'pipe', 'pipe']});
      let output = '';
      next.stdout.on('data', data => {output = (output + data).slice(-8000);});
      next.stderr.on('data', data => {output = (output + data).slice(-8000);});
      browserTest.after(async () => {if (next.exitCode === null) {const exited = once(next, 'exit'); next.kill(); await exited;}});
      for (let attempt = 0; ; attempt++) {
        browserTest.signal.throwIfAborted();
        if (next.exitCode !== null || attempt > 100) throw new Error('Next fixture failed: ' + output);
        try {if ((await fetch(origin + '/health', {signal: AbortSignal.timeout(1000)})).ok) break;} catch {}
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      const stopFile = path.join(temporary, 'browser.stop');
      console.log(JSON.stringify({browserFixture: origin, backend: base, stopFile,
        productSlug: (await ProductCard.findOne({externalId: 'new'})).slug}));
      while (!browserTest.signal.aborted && !await fs.access(stopFile).then(() => true, () => false)) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      browserTest.signal.throwIfAborted();
    });
  }
});
