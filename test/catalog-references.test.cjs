const {test} = require('node:test');
const assert = require('node:assert/strict');
const {calculateObjectSize} = require('mongoose').mongo.BSON;
const {categoryPaths, createReferenceContext, validateContent} = require('../services/catalog-references');
const {createReferenceReader} = require('../services/catalog-reference-reader');

test('prepared reference context validates 6000 snapshots on the full 1000-node MVP tree', t => {
  const categories = Array.from({length: 1000}, (_, index) => ({
    id: 'category-' + index, name: 'Category ' + index, parentId: index ? 'category-' + (index - 1) : null,
    active: true, aliases: [], legacyGroupIds: [], slug: 'slug-' + index,
  }));
  const registry = {categories, definitions: []};
  const started = performance.now();
  const context = createReferenceContext(registry);
  for (let index = 0; index < 6000; index++) {
    validateContent({name: 'Product', categoryId: 'category-999', attributes: []}, registry, {published: true, context});
  }
  assert.equal(context.paths.get('category-999').length, 1000);
  assert.throws(() => validateContent({name: 'Product', categoryId: 'category-998', attributes: []},
    registry, {published: true, context}), {code: 'CATEGORY_IN_USE'});
  assert.throws(() => categoryPaths([{id: 'a', parentId: 'b'}, {id: 'b', parentId: 'a'}]), {code: 'CATEGORY_CYCLE'});
  t.diagnostic(`1000-node chain, prepared context + 6000 validations: ${(performance.now() - started).toFixed(1)}ms`);
});

test('deep 1000-node reference paths fit inside a Mongo aggregation command', async () => {
  const categories = Array.from({length: 1000}, (_, index) => ({
    id: String(index).padStart(200, 'c'), name: 'Category ' + index,
    parentId: index ? String(index - 1).padStart(200, 'c') : null,
    active: true, aliases: [], legacyGroupIds: [], slug: 'slug-' + index,
  }));
  const reader = await createReferenceReader({load: async () => ({revision: 1, version: 'test', categories, definitions: []})}).pin();
  assert.ok(calculateObjectSize({aggregate: 'products', pipeline: reader.stages}) < 16 * 1024 * 1024);
});
