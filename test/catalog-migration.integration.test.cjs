const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const {createWriteStream} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID, createHash} = require('node:crypto');
const mongoose = require('mongoose');
const sharp = require('sharp');
const {inspectMigration, migrateCatalog, verifyMigration, fingerprint} = require('../services/catalog-migration');
const {createManifest, verifyReferences} = require('../services/catalog-maintenance');
const catalog = require('../services/catalog-reader');
const {saveProductDraft} = require('../services/catalog-storage');
const nodemailer = require('nodemailer');

test('AC-23 isolated migration: collision gates, crash recovery, rerun, HTTP and restore', {
  skip: !process.env.MONGOD_BINARY, timeout: 120000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ac23-'));
  const roots = {images: path.join(temporary, 'images'), media: path.join(temporary, 'media')};
  for (const directory of [path.join(temporary, 'mongo'), ...Object.values(roots)]) await fs.mkdir(directory);
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', path.join(temporary, 'mongo'), '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temporary, 'mongo.log'), '--setParameter', 'ttlMonitorEnabled=false'], {stdio: 'ignore', windowsHide: true});
  let spawnError;
  mongo.on('error', error => {spawnError = error;});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.pid && mongo.exitCode === null && mongo.signalCode === null) {
      const exited = once(mongo, 'exit'); mongo.kill(); await exited;
    }
    assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(temporary).startsWith('ac23-'));
    await fs.rm(temporary, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  for (let attempt = 0; ; attempt++) {
    if (spawnError) throw spawnError;
    try {await mongoose.connect(`mongodb://127.0.0.1:${port}/ac23_fixture`, {autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const db = mongoose.connection.db;
  const images = [];
  for (let index = 0; index < 2; index++) {
    const relative = `sample-${index}.png`;
    const bytes = await sharp({create: {width: 3 + index, height: 3, channels: 3, background: index ? 'blue' : 'red'}}).png().toBuffer();
    await fs.writeFile(path.join(roots.images, relative), bytes);
    images.push({path: relative, sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: 'image/png'});
  }
  const categoryId = 'leaf';
  const plan = {version: 1, id: 'fixture', priceTypeId: 'retail-confirmed', allowEmptyCurrencyRUB: true,
    expectedCategoryCount: 2, categories: [
      {id: 'pvc-root', name: 'ПВХ', slug: 'PVC', parentId: null, sortOrder: 0, active: true, aliases: [],
        legacyGroupIds: ['936a16d1-79a7-11e6-ab15-d017c2d57ada']},
      {id: categoryId, name: 'Трубы', slug: 'pipes', parentId: 'pvc-root', sortOrder: 1, active: true, aliases: ['old-pipes'], legacyGroupIds: []},
    ], legacyWeightDefinitionId: 'weight', definitions: [
      {id: 'weight', name: 'Вес', type: 'number', unit: 'кг', options: [], categoryIds: [], filterable: false},
    ], products: [
      {externalId: 'legacy-a', categoryId, attributes: [], images},
      {externalId: 'legacy-b', categoryId, attributes: [], images: []},
    ], sample: {externalId: 'legacy-a', images: images.map(image => image.path)}};
  const originals = [
    {_id: new mongoose.Types.ObjectId(), externalId: 'legacy-a', slug: 'truba-old', name: 'Труба старая', fullName: 'Труба полная',
      description: 'Существующее описание', price: 12.5, quantity: 0, currency: '', unit: 'м', unitCode: '006', weight: 0.3,
      groupId: '936a16d1-79a7-11e6-ab15-d017c2d57ada', category: 'Трубы', image: images[0].path, createdAt: new Date('2020-01-01')},
    {_id: new mongoose.Types.ObjectId(), externalId: 'legacy-b', name: 'Труба вторая', price: 0, quantity: 4, currency: 'RUB', unit: 'шт', unitCode: '796',
      image: [], category: 'Трубы', groupId: '936a16d1-79a7-11e6-ab15-d017c2d57ada'},
  ];
  await db.collection('products').insertMany(originals);
  await db.collection('products').createIndex({createdAt: 1}, {name: 'legacy-retention', hidden: true, expireAfterSeconds: 86400});
  await db.collection('products').createIndex({'$**': 1}, {name: 'legacy-wildcard', hidden: true, wildcardProjection: {description: 1}});
  await db.collection('products').createIndex({category: 1, description: 'text'}, {
    name: 'legacy-text', weights: {description: 3}, default_language: 'russian', language_override: 'sourceLanguage',
  });
  await t.test('standalone read-only exporter and restore-source preserve BSON identity and bytes on a new copy', async () => {
    const xml = path.join(temporary, 'xml');
    await fs.mkdir(xml);
    await fs.writeFile(path.join(xml, 'import.xml'), '<fixture/>');
    const artifact = path.join(temporary, 'catalog.ndjson');
    const destination = createWriteStream(artifact);
    const exported = spawn(process.execPath, ['-e',
      'require(process.argv[1]).exportCatalog({images:process.argv[2],xml:process.argv[3]}).catch(()=>process.exitCode=1)',
      path.resolve(__dirname, '../scripts/export-catalog-rehearsal.cjs'), roots.images, xml],
    {env: {...process.env, MONGO_URI: `mongodb://127.0.0.1:${port}/ac23_fixture`}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
    exported.stdout.pipe(destination);
    const finished = once(destination, 'finish');
    assert.equal((await once(exported, 'exit'))[0], 0);
    await finished;
    const importedRoots = {images: path.join(temporary, 'source-images'), media: path.join(temporary, 'source-media'), xml: path.join(temporary, 'source-xml')};
    for (const root of Object.values(importedRoots)) await fs.mkdir(root);
    const target = mongoose.connection.client.db('ac23_source_copy');
    const {restoreSource} = require('../services/catalog-rehearsal-source');
    const restored = await restoreSource(target, artifact, importedRoots);
    assert.equal(restored.products, 2);
    assert.equal(restored.files, 3);
    assert.deepEqual(await target.collection('products').find({}).toArray(), originals);
    assert.deepEqual(await target.collection('products').indexes(), await db.collection('products').indexes());
    await assert.rejects(restoreSource(target, artifact, importedRoots), /EMPTY_REHEARSAL_REQUIRED/);
    // Missing terminator never inserts product documents into the target database.
    const truncated = path.join(temporary, 'truncated.ndjson');
    await fs.writeFile(truncated, (await fs.readFile(artifact, 'utf8')).split('\n').slice(0, -2).join('\n') + '\n');
    const emptyRoots = {};
    for (const name of Object.keys(importedRoots)) {emptyRoots[name] = path.join(temporary, `truncated-${name}`); await fs.mkdir(emptyRoots[name]);}
    const empty = mongoose.connection.client.db('ac23_truncated');
    await assert.rejects(restoreSource(empty, truncated, emptyRoots), /INVALID_SOURCE_ARTIFACT/);
    assert.equal(await empty.collection('products').countDocuments(), 0);
  });
  await t.test('preflight rejects incomplete/colliding/invalid mappings without mutating source', async () => {
    const before = await createManifest(db, roots);
    const incomplete = structuredClone(plan); incomplete.products.pop();
    await assert.rejects(inspectMigration(db, incomplete, roots), {code: 'PRODUCT_MAPPING_INCOMPLETE'});
    const missingImage = structuredClone(plan); missingImage.products[0].images[0].sha256 = '0'.repeat(64);
    await assert.rejects(inspectMigration(db, missingImage, roots), {code: 'LEGACY_IMAGE_MISMATCH'});
    const missingGroup = structuredClone(plan); missingGroup.products[0].categoryId = 'pvc-root';
    await assert.rejects(inspectMigration(db, missingGroup, roots));
    const currency = structuredClone(plan); delete currency.allowEmptyCurrencyRUB;
    await assert.rejects(inspectMigration(db, currency, roots), {code: 'CURRENCY_CONFIRMATION_REQUIRED'});
    await db.collection('products').updateOne({externalId: 'legacy-b'}, {$set: {slug: 'truba-old'}});
    await assert.rejects(inspectMigration(db, plan, roots), {code: 'LEGACY_IDENTIFIER_CONFLICT'});
    await db.collection('products').updateOne({externalId: 'legacy-b'}, {$unset: {slug: ''}});
    assert.deepEqual(await createManifest(db, roots), before);
    assert.equal((await inspectMigration(db, plan, roots)).report.currencyFallbacks, 1);
    await assert.rejects(catalog.createConfiguredCatalogReader({CATALOG_READER_MODE: 'persistent'}).pin(), {code: 'CATALOG_UNAVAILABLE'});
  });
  await t.test('server cutover preflight reports only configuration names and never changes data', async () => {
    const auditRoots = {...roots, xml: path.join(temporary, 'xml'), uploads: path.join(temporary, 'uploads')};
    await fs.mkdir(auditRoots.uploads);
    const {inspectCutover} = require('../deploy/checks/catalog-cutover-probe.cjs');
    const before = await createManifest(db, auditRoots);
    const options = {roots: auditRoots, expectedPlanHash: fingerprint(plan),
      archiver: process.env.TEST_7Z_PATH || path.join(temporary, 'absent-archiver'),
      env: {IMPORT_WORKER_ENABLED: 'false', MONGO_URI: 'SENSITIVE_URI_MUST_NOT_LEAK', JWT_SECRET: 'SENSITIVE_SECRET'}};
    const result = await inspectCutover(db, plan, options);
    assert.equal(result.preflight, 'passed');
    assert.equal(result.products, 2);
    assert.equal(result.categories, 2);
    assert.equal(result.sourceUnchanged, true);
    assert.equal(result.configuration.readerMode, 'legacy');
    assert.equal(result.configuration.workerEnabled, false);
    assert.deepEqual(result.configuration.missingOrDifferent,
      ['IMPORT_UPLOAD_ROOT', 'IMPORT_7Z_PATH', 'MEDIA_ROOT', 'COMMERCE_ML_PRICE_TYPE_ID']);
    assert.equal(result.configuration.archiverAvailable, Boolean(process.env.TEST_7Z_PATH));
    assert.equal(result.proposed.COMMERCE_ML_PRICE_TYPE_ID, plan.priceTypeId);
    assert.ok(!JSON.stringify(result).includes('SENSITIVE_'));
    await assert.rejects(inspectCutover(db, {...plan, id: 'unapproved'}, options), /UNAPPROVED_MIGRATION_PLAN/);
    assert.deepEqual(await createManifest(db, auditRoots), before);
  });
  await t.test('interruption before state switch is safe, retry preserves identity and both photos', async () => {
    const {applyCutover} = require('../deploy/checks/catalog-cutover-runner.cjs');
    const approval = {roots, expectedPlanHash: fingerprint(plan),
      expectedSourceHash: (await inspectMigration(db, plan, roots)).report.sourceHash};
    const before = await createManifest(db, roots);
    await assert.rejects(applyCutover(db, plan, approval), /OFFLINE_MAINTENANCE_REQUIRED/);
    await assert.rejects(applyCutover(db, plan, {...approval, offline: true, expectedSourceHash: '0'.repeat(64)}), /CATALOG_SOURCE_CHANGED/);
    assert.deepEqual(await createManifest(db, roots), before);
    await assert.rejects(migrateCatalog(db, plan, roots, {offline: false, actor: 'test'}), {code: 'OFFLINE_MAINTENANCE_REQUIRED'});
    await assert.rejects(migrateCatalog(db, plan, roots, {offline: true, actor: 'test', afterProduct: () => {throw new Error('injected crash');}}), /injected crash/);
    assert.equal((await db.collection('catalog_state').findOne({_id: 'catalog'})).activeImportId, null);
    const first = await db.collection('products').findOne({externalId: 'legacy-a'});
    await db.collection('catalog_reference_write_lock').insertOne({_id: 'catalog', owner: {malformed: true}});
    await assert.rejects(applyCutover(db, plan, {...approval, offline: true, resume: true}), /INVALID_REFERENCE_GATE/);
    assert.deepEqual((await db.collection('catalog_reference_write_lock').findOne({_id: 'catalog'})).owner, {malformed: true});
    await db.collection('catalog_reference_write_lock').updateOne({_id: 'catalog'}, {$set: {owner: 'dead-fixture-writer'}});
    await assert.rejects(applyCutover(db, plan, {...approval, offline: true}), /REFERENCE_GATE_RECOVERY_REQUIRED/);
    const result = await applyCutover(db, plan, {...approval, offline: true, resume: true});
    assert.equal(result.status, 'complete');
    const migrated = await db.collection('products').findOne({externalId: 'legacy-a'});
    assert.deepEqual(migrated, first);
    assert.equal(migrated.draft.gallery.length, 2);
    assert.equal(migrated.draft.description, originals[0].description);
    assert.equal(migrated.published.content.attributes[0].value, 0.3);
    assert.equal(migrated.createdAt.getTime(), originals[0].createdAt.getTime());
    assert.equal(await db.collection('media_assets').countDocuments(), 2);
    assert.equal(await db.collection('product_erp').countDocuments(), 2);
    assert.equal((await verifyMigration(db, plan, roots)).verified, 2);
  });
  await t.test('two completed runs have identical documents, indexes and files; changed plans are rejected', async () => {
    const before = await createManifest(db, roots);
    assert.equal((await migrateCatalog(db, plan, roots, {offline: true, actor: 'test'})).unchanged, true);
    assert.deepEqual(await createManifest(db, roots), before);
    const changed = structuredClone(plan); changed.products[0].attributes.push({definitionId: 'weight', type: 'number', value: 99});
    await assert.rejects(migrateCatalog(db, changed, roots, {offline: true, actor: 'test'}), {code: 'MIGRATION_PLAN_CHANGED'});
    await assert.rejects(verifyMigration(db, changed, roots), {code: 'MIGRATION_PLAN_CHANGED'});
  });
  await t.test('recovery after pointer switch finalizes the journal without reapplying products', async () => {
    await db.collection('catalog_migrations').updateOne({_id: plan.id}, {$set: {status: 'ready'}});
    await assert.rejects(catalog.createConfiguredCatalogReader({CATALOG_READER_MODE: 'persistent'}).pin(), {code: 'CATALOG_UNAVAILABLE'});
    const before = await db.collection('products').find({}).toArray();
    assert.equal((await migrateCatalog(db, plan, roots, {offline: true, actor: 'test'})).recoveredSwitch, true);
    assert.deepEqual(await db.collection('products').find({}).toArray(), before);
  });
  const persistent = catalog.createCatalogReader({mode: 'persistent'});
  // Use the same configured composition that production will select explicitly.
  t.mock.method(catalog, 'pin', catalog.createConfiguredCatalogReader({CATALOG_READER_MODE: 'persistent'}).pin);
  process.env.MEDIA_ROOT = roots.media;
  t.after(() => {delete process.env.MEDIA_ROOT;});
  const app = require('../app');
  app.use('/images', require('express').static(roots.images));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => new Promise(resolve => http.close(resolve)));
  const base = `http://127.0.0.1:${http.address().port}`;
  const json = async route => {const response = await fetch(base + route); assert.equal(response.status, 200, route); return response.json();};
  await t.test('real HTTP product/search/category/cart/order/media and sitemap source use migrated data', async () => {
    const {verifyCutoverHttp} = require('../deploy/checks/catalog-cutover-runner.cjs');
    const cutoverCheck = await verifyCutoverHttp(db, plan, {roots, origin: base, expectedPlanHash: fingerprint(plan),
      expectedSourceHash: (await inspectMigration(db, plan, roots)).report.sourceHash});
    assert.deepEqual(cutoverCheck, {status: 'verified', verified: 2, categories: 2, legacyImages: 2, media: 2});
    const tree = await json('/api/catalog-tree');
    let incorrectTree;
    const faultyHttp = require('node:http').createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/health/ready' ? {} : {categories: incorrectTree}));
    }).listen(0, '127.0.0.1');
    await once(faultyHttp, 'listening');
    try {
      for (const corruption of ['duplicate', 'parent', 'slug', 'name', 'aliases', 'order', 'count']) {
        incorrectTree = structuredClone(tree.categories);
        if (corruption === 'duplicate') incorrectTree[1] = incorrectTree[0];
        if (corruption === 'parent') incorrectTree[0].parentId = 'wrong-parent';
        if (corruption === 'slug') incorrectTree[0].slug = 'wrong-slug';
        if (corruption === 'name') incorrectTree[0].name = 'wrong-name';
        if (corruption === 'aliases') incorrectTree[0].aliases = ['wrong-alias'];
        if (corruption === 'order') incorrectTree.reverse();
        if (corruption === 'count') incorrectTree[0].productCount++;
        await assert.rejects(verifyCutoverHttp(db, plan, {roots, origin: `http://127.0.0.1:${faultyHttp.address().port}`,
          expectedPlanHash: fingerprint(plan), expectedSourceHash: (await inspectMigration(db, plan, roots)).report.sourceHash}),
        /CUTOVER_TREE_MISMATCH/, corruption);
      }
    } finally {await new Promise(resolve => faultyHttp.close(resolve));}
    const product = await json('/api/product/truba-old');
    assert.equal(product.id, 'legacy-a');
    assert.equal(product.availability, 'on_request');
    assert.equal(product.gallery.length, 2);
    assert.equal((await json('/api/search?q=труба')).results.length, 2);
    assert.equal((await json('/api/catalog/PVC')).total, 2);
    assert.equal((await json('/api/catalog/old-pipes')).total, 2);
    assert.equal((await fetch(base + '/api/catalog/pvc')).status, 404);
    const allProducts = await json('/api/product?page=1&limit=100');
    assert.deepEqual(allProducts.map(item => item.slug).sort(), ['legacy-b', 'truba-old']);
    for (const entry of product.gallery) {
      const asset = await db.collection('media_assets').findOne({_id: entry.id});
      const response = await fetch(`${base}/api/media/${entry.id}`);
      assert.equal(response.status, 200);
      assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), asset.migrationOutputHash);
    }
    t.mock.method(nodemailer, 'createTransport', () => ({sendMail: async () => ({messageId: 'fixture'})}));
    const key = randomUUID();
    const body = {items: [{id: 'legacy-a', quantity: 7}], customerInfo: {name: 'Fixture', email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: true}};
    const post = () => fetch(base + '/api/orders', {method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': key}, body: JSON.stringify(body)});
    const created = await post();
    assert.equal(created.status, 201);
    const order = await created.json();
    assert.equal(order.success, true);
    assert.equal((await (await post()).json()).orderId, order.orderId);
    assert.equal(await db.collection('orders').countDocuments(), 1);
  });
  await t.test('actual frontend parsers, persisted cart refresh and sitemap consume the migrated HTTP API', {
    skip: !process.env.AC23_FRONTEND_ROOT,
  }, async () => {
    await require('./fixtures/catalog-frontend-rehearsal.cjs').checkFrontend(t, process.env.AC23_FRONTEND_ROOT, base);
  });
  await t.test('subsequent draft writes and ERP switch survive rerun', async () => {
    await saveProductDraft({externalId: 'legacy-a', revision: 1, draft: {description: 'Редакторское изменение'}, actor: 'staff'});
    const rows = await db.collection('product_erp').find({importId: 'initial-fixture'}).toArray();
    await db.collection('product_erp').insertMany(rows.map(({_id, ...row}) => ({...row, importId: 'later-import', price: 25})));
    await db.collection('catalog_state').updateOne({_id: 'catalog'}, {$set: {activeImportId: 'later-import', previousImportId: 'initial-fixture', catalogVersion: 'later'}});
    const before = await createManifest(db, roots);
    await migrateCatalog(db, plan, roots, {offline: true, actor: 'test'});
    assert.deepEqual(await createManifest(db, roots), before);
  });
  await t.test('restore into second isolated database/files matches exact hashes and real reader', async () => {
    const manifest = await createManifest(db, roots);
    const documents = new Map();
    for (const item of manifest.collections) documents.set(item.name, await db.collection(item.name).find({}).toArray());
    const target = mongoose.connection.client.db('ac23_restored');
    for (const collection of manifest.collections) {
      const rows = documents.get(collection.name);
      await target.createCollection(collection.name);
      if (rows.length) await target.collection(collection.name).insertMany(rows);
      await require('../services/catalog-rehearsal-source').restoreIndexes(target.collection(collection.name),
        collection.indexes.map(({key, ...index}) => ({...index, key: Object.fromEntries(key)})));
    }
    const restoredRoots = {images: path.join(temporary, 'restored-images'), media: path.join(temporary, 'restored-media')};
    for (const key of Object.keys(roots)) await fs.cp(roots[key], restoredRoots[key], {recursive: true});
    assert.deepEqual(await createManifest(target, restoredRoots), manifest);
    await verifyReferences(target, restoredRoots);
    await mongoose.disconnect();
    await mongoose.connect(`mongodb://127.0.0.1:${port}/ac23_restored`, {autoIndex: false, autoCreate: false});
    assert.equal((await verifyMigration(mongoose.connection.db, plan, restoredRoots)).verified, 2);
    const reader = await persistent.pin();
    assert.equal((await reader.detail('truba-old')).price, 25);
    assert.equal(fingerprint(await mongoose.connection.db.collection('orders').find({}).toArray()), fingerprint(documents.get('orders')));
  });
  await t.test('explicit missing ERP preserves the published URL without making legacy placeholder zero purchasable', async () => {
    await mongoose.disconnect();
    await mongoose.connect(`mongodb://127.0.0.1:${port}/ac23_missing`, {autoIndex: false, autoCreate: false});
    const target = mongoose.connection.db;
    const missing = {...originals[1], quantity: 0};
    await target.collection('products').insertMany([originals[0], missing]);
    const missingPlan = structuredClone(plan);
    missingPlan.id = 'missing-fixture';
    missingPlan.products[1].erpPresent = false;
    const media = path.join(temporary, 'missing-media');
    await fs.mkdir(media);
    const missingRoots = {...roots, media};
    await assert.rejects(inspectMigration(target, missingPlan, missingRoots), {code: 'INVALID_LEGACY_ERP_ABSENCE'});
    await target.collection('products').updateOne({externalId: 'legacy-b'}, {$unset: {currency: ''}});
    const result = await migrateCatalog(target, missingPlan, missingRoots, {offline: true, actor: 'test'});
    assert.equal(result.erpRows, 1);
    assert.equal(result.erpMissing, 1);
    assert.equal(await target.collection('products').countDocuments({'published.revision': 1}), 2);
    assert.equal(await target.collection('product_erp').countDocuments(), 1);
    const reader = await persistent.pin();
    const product = await reader.detail('legacy-b');
    assert.equal(product.price, null);
    assert.equal(product.canPurchase, false);
    assert.equal(product.reason, 'ERP_MISSING');
    const body = {items: [{id: 'legacy-b', quantity: 1}], customerInfo: {name: 'Fixture', email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: true}};
    const denied = await fetch(base + '/api/orders', {method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': randomUUID()}, body: JSON.stringify(body)});
    assert.equal(denied.status, 422);
    assert.equal(await target.collection('orders').countDocuments(), 0);
    const manifest = await createManifest(target, missingRoots);
    await migrateCatalog(target, missingPlan, missingRoots, {offline: true, actor: 'test'});
    assert.deepEqual(await createManifest(target, missingRoots), manifest);
  });
});
