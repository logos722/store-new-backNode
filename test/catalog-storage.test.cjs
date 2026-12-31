const {test} = require('node:test');
const assert = require('node:assert/strict');
const {productSlug, saveProductDraft} = require('../services/catalog-storage');
const {ProductCard, ProductErp, ImportJob} = require('../models/catalog-storage.model');

test('new slugs are bounded and deterministic for duplicate, empty and long names', () => {
  for (const name of ['Труба', '!!!', 'x'.repeat(1000)]) {
    const slug = productSlug(name, 'erp-1');
    assert.match(slug, /^[a-z0-9-]+$/);
    assert.ok(slug.length <= 100);
    assert.equal(productSlug(name, 'erp-1'), slug);
    assert.notEqual(productSlug(name, 'erp-2'), slug);
    assert.notEqual(productSlug(name, 'erp-1', 1), slug);
  }
});

test('storage views do not create indexes or collections during app import', () => {
  assert.equal(ProductCard.collection.name, 'products');
  assert.equal(ProductCard.schema.options.autoIndex, false);
  assert.equal(ProductCard.schema.options.autoCreate, false);
  assert.equal(ImportJob.schema.path('schemaVersion').defaultValue, 2);
});

test('draft rejects ownership changes and invalid scalar inputs before Mongo', async () => {
  for (const draft of [{price: 5}, {published: {}}, {slug: 'new'}, {name: null},
    {attributes: null}, {gallery: 'file'}, [], {}]) {
    await assert.rejects(saveProductDraft({externalId: 'erp', revision: 1, draft, actor: 'staff'}),
      {code: 'INVALID_DRAFT'});
  }
  await assert.rejects(saveProductDraft({externalId: 'erp', revision: NaN, draft: {name: ''}, actor: 'staff'}),
    {code: 'INVALID_REVISION'});
});

test('ERP model preserves zero/explicit null price and rejects missing/non-finite numbers', async () => {
  const row = {importId: 'i', externalId: 'e', sourceName: 'Product', price: 0,
    quantity: 0, priceTypeId: 'retail', currency: 'RUB', unit: 'шт', unitCode: '796'};
  await new ProductErp(row).validate();
  await new ProductErp({...row, price: null}).validate();
  for (const price of [undefined, NaN, Infinity, -1]) {
    await assert.rejects(new ProductErp({...row, price}).validate());
  }
  for (const quantity of [undefined, null, NaN, Infinity, -1]) {
    await assert.rejects(new ProductErp({...row, quantity}).validate());
  }
  assert.throws(() => new ProductErp({...row, draft: {name: 'bad'}}), /strict mode/);
});
