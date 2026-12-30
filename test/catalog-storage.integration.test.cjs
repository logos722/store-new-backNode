const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const LegacyProduct = require('../models/product.model');
const {ProductCard, ProductErp, CatalogState, ImportJob, CatalogIdentifier} = require('../models/catalog-storage.model');
const {
  ensureProductCard, saveProductDraft, insertErpRow, prepareCatalogStorage,
  inspectCatalogIdentifiers, productSlug, assertLegacyReplacementAllowed,
} = require('../services/catalog-storage');

test('persistent catalog on isolated standalone Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 60000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-catalog-'));
  const mongo = spawn(process.env.MONGOD_BINARY, [
    '--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port),
    '--logpath', path.join(temp, 'mongo.log'),
  ], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {
      const exited = once(mongo, 'exit');
      mongo.kill();
      await exited;
    }
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-catalog-'));
    fs.rmSync(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await mongoose.connect(`mongodb://127.0.0.1:${port}`, {
        dbName: 'catalog_storage_test', serverSelectionTimeoutMS: 500,
      });
      break;
    } catch (error) {
      if (attempt > 30 || mongo.exitCode !== null) throw error;
    }
  }

  await t.test('legacy collision preflight is read-only and refuses unique index', async () => {
    // Include the real legacy indexes: new unique slug must coexist with slug_1.
    await LegacyProduct.init();
    await ProductCard.collection.insertMany([
      {externalId: 'old-a', slug: 'old-url', name: 'Old A', price: 5},
      {externalId: 'old-b', slug: 'old-url', name: 'Old B', price: 6},
    ]);
    const report = await inspectCatalogIdentifiers();
    assert.equal(report.conflicts.length, 1);
    await assert.rejects(prepareCatalogStorage(), {code: 'LEGACY_IDENTIFIER_CONFLICT'});
    assert.equal((await ProductCard.collection.findOne({externalId: 'old-b'})).slug, 'old-url');
    assert.equal((await ProductCard.collection.indexes()).some(index => index.unique && index.key.slug), false);
    await ProductCard.collection.deleteOne({externalId: 'old-b'});
    await ProductCard.collection.insertOne({externalId: 'cross-id', slug: 'old-a'});
    assert.ok((await inspectCatalogIdentifiers()).conflicts.length);
    await ProductCard.collection.deleteOne({externalId: 'cross-id'});
  });

  await t.test('explicit preparation is repeatable and preserves legacy IDs and URL', async () => {
    const before = await ProductCard.collection.findOne({externalId: 'old-a'});
    await prepareCatalogStorage();
    await prepareCatalogStorage();
    assert.deepEqual(await ProductCard.collection.findOne({externalId: 'old-a'}), before);
    const indexes = await ProductCard.collection.indexes();
    assert.ok(indexes.some(index => index.name === 'slug_1' && !index.unique));
    assert.ok(indexes.some(index => index.name === 'catalog_slug_unique' && index.unique));
    await assert.rejects(ensureProductCard({externalId: 'x', sourceName: 'X', actor: 'import'}),
      {code: 'CATALOG_NOT_INITIALIZED'});
    await CatalogState.create({catalogVersion: 'initial'});
    await assert.rejects(ensureProductCard({externalId: 'old-a', sourceName: 'Changed', actor: 'import'}),
      {code: 'LEGACY_PRODUCT_NOT_MIGRATED'});
    await assert.rejects(ProductCard.collection.insertOne({externalId: 'other', slug: 'old-url'}), {code: 11000});
    await assert.rejects(ProductCard.collection.insertOne({externalId: 'old-a'}), {code: 11000});
  });

  let card;
  await t.test('concurrent imports create one draft and preserve identity on rename', async () => {
    const cards = await Promise.all(Array.from({length: 12}, () => ensureProductCard({
      externalId: 'erp-a', sourceName: 'Труба', actor: 'import-1',
    })));
    card = cards[0];
    assert.ok(cards.every(value => String(value._id) === String(card._id)));
    assert.equal(await ProductCard.countDocuments({externalId: 'erp-a'}), 1);
    assert.equal(card.published, null);
    const renamed = await ensureProductCard({externalId: 'erp-a', sourceName: 'New ERP name', actor: 'import-2'});
    assert.equal(renamed.slug, card.slug);
    assert.equal(renamed.draft.name, 'Труба');
    assert.equal(renamed.revision, 1);
    const second = await ensureProductCard({externalId: 'erp-b', sourceName: 'Труба', actor: 'import-1'});
    assert.notEqual(second.slug, card.slug);
  });

  await t.test('identifier registry prevents concurrent slug/ID ambiguity', async () => {
    const slug = productSlug('Collision', 'collision-owner');
    const results = await Promise.allSettled([
      ensureProductCard({externalId: 'collision-owner', sourceName: 'Collision', actor: 'import'}),
      ensureProductCard({externalId: slug, sourceName: 'Other', actor: 'import'}),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') assert.equal(result.reason.code, 'IDENTIFIER_CONFLICT');
    }
    const products = await ProductCard.find({schemaVersion: 2}).lean();
    for (const product of products) {
      assert.equal(products.some(other => other.externalId !== product.externalId && other.externalId === product.slug), false);
    }
    // Simulates another writer winning the first deterministic candidate.
    await CatalogIdentifier.create({_id: productSlug('Fallback', 'fallback'), externalId: 'reserved'});
    const fallback = await ensureProductCard({externalId: 'fallback', sourceName: 'Fallback', actor: 'import'});
    assert.equal(fallback.slug, productSlug('Fallback', 'fallback', 1));
  });

  await t.test('draft CAS changes neither published snapshot, legacy fields nor catalog version', async () => {
    const published = {revision: 1, content: card.draft, publishedAt: new Date(), publishedBy: 'migration'};
    await ProductCard.collection.updateOne({_id: card._id}, {$set: {published, name: 'Legacy name', price: 15}});
    const results = await Promise.allSettled(['First', 'Second'].map(name => saveProductDraft({
      externalId: card.externalId, revision: 1, draft: {name}, actor: 'staff',
    })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'REVISION_CONFLICT');
    const current = await ProductCard.findOne({externalId: card.externalId}).lean();
    assert.equal(current.revision, 2);
    assert.deepEqual(current.published, published);
    assert.equal(current.name, 'Legacy name');
    assert.equal(current.price, 15);
    assert.equal((await CatalogState.findById('catalog')).catalogVersion, 'initial');
    await assert.rejects(saveProductDraft({externalId: card.externalId, revision: 1,
      draft: {name: 'Stale'}, actor: 'staff'}), {code: 'REVISION_CONFLICT'});
    const noop = await saveProductDraft({externalId: card.externalId, revision: 2,
      draft: {name: current.draft.name, gallery: []}, actor: 'staff-2'});
    assert.equal(noop.revision, 3);
    assert.equal(noop.updatedBy, 'staff-2');
    assert.deepEqual(noop.published, published);
    await assert.rejects(saveProductDraft({externalId: card.externalId, revision: 3,
      draft: {gallery: [{assetId: 'a'}, {assetId: 'a'}]}, actor: 'staff'}),
    {code: 'VALIDATION_FAILED'});
    assert.equal((await ProductCard.findById(card._id)).revision, 3);
    await assert.rejects(saveProductDraft({externalId: 'missing', revision: 1,
      draft: {name: 'X'}, actor: 'staff'}), {code: 'PRODUCT_NOT_FOUND'});
  });

  await t.test('ERP rows are independent, unique per snapshot and retry without overwrite', async () => {
    const before = await ProductCard.findOne({externalId: card.externalId}).lean();
    const row = {importId: 'import-1', externalId: card.externalId, sourceName: 'ERP name',
      price: 10, quantity: 0, priceTypeId: 'retail', currency: 'RUB', unit: 'шт', unitCode: '796'};
    await Promise.all(Array.from({length: 8}, () => insertErpRow(row)));
    assert.equal(await ProductErp.countDocuments({importId: row.importId}), 1);
    await assert.rejects(insertErpRow({...row, price: 20}), {code: 'ERP_SNAPSHOT_CONFLICT'});
    await insertErpRow({...row, importId: 'import-2', price: 20});
    assert.equal((await ProductErp.findOne({importId: 'import-1'})).price, 10);
    assert.deepEqual(await ProductCard.findOne({externalId: card.externalId}).lean(), before);
    assert.equal((await CatalogState.findById('catalog')).activeImportId, null);
    const now = new Date();
    await ImportJob.create({_id: 'job-1', state: 'uploaded', createdAt: now, updatedAt: now,
      createdBy: 'staff', archiveChecksum: 'fixture', storageKey: 'fixture.7z'});
    assert.equal((await ImportJob.findById('job-1')).schemaVersion, 2);
  });

  await t.test('legacy replacement is blocked by either marker, including interrupted migration', async () => {
    await assert.rejects(assertLegacyReplacementAllowed(mongoose.connection.db),
      {code: 'PERSISTENT_CATALOG_REPLACEMENT_FORBIDDEN'});
    await CatalogState.deleteMany({});
    await assert.rejects(assertLegacyReplacementAllowed(mongoose.connection.db),
      {code: 'PERSISTENT_CATALOG_REPLACEMENT_FORBIDDEN'});
    await ProductCard.collection.deleteMany({schemaVersion: 2});
    await assertLegacyReplacementAllowed(mongoose.connection.db);
  });
});
