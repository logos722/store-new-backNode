const {test} = require('node:test');
const assert = require('node:assert/strict');
const {variantsEnabled, variantsVersion, pinVariants} = require('../services/catalog-variants');
const {createConfiguredCatalogReader} = require('../services/catalog-reader');

test('public variants require explicit boolean flag and mode participates in version', () => {
  assert.equal(variantsEnabled({}), false);
  assert.equal(variantsEnabled({CATALOG_VARIANTS_ENABLED: 'true'}), true);
  assert.equal(variantsEnabled({CATALOG_VARIANTS_ENABLED: 'false'}), false);
  for (const value of ['TRUE', '1', '', true]) {
    assert.throws(() => createConfiguredCatalogReader({CATALOG_VARIANTS_ENABLED: value}),
      {code: 'CATALOG_READER_CONFIGURATION'});
  }
  assert.equal(variantsVersion('base', '0', false), 'base');
  assert.notEqual(variantsVersion('base', '0', false), variantsVersion('base', '0', true));
  assert.notEqual(variantsVersion('base', '4', false), variantsVersion('base', '4', true));
});

test('pin versions include unpublished groups, ignore drafts and use exact integer sum', async () => {
  const documents = [{_id: 'unpublished', publicationRevision: Number.MAX_SAFE_INTEGER, published: null},
    {_id: 'published', publicationRevision: 10, draft: {name: 'PRIVATE'},
      published: {content: {name: '$literal', option: {name: 'Size', unit: null}, members: [{id: 'a', label: '1'}]}}}];
  const model = {find: () => ({select: () => ({lean: async () => documents})})};
  const pinned = await pinVariants({enabled: true, model});
  assert.equal(pinned.revision, '9007199254741001');
  assert.equal(pinned.byMember.get('a').name, '$literal');
  assert.ok(!JSON.stringify(pinned.stages).includes('PRIVATE'));
  assert.equal((await pinVariants({enabled: false, model})).byMember.size, 0);
});
