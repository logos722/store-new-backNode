const {test} = require('node:test');
const assert = require('node:assert/strict');
const {isolatedUri, argumentsFor} = require('../scripts/catalog-migration.cjs');
const {legacyImages} = require('../services/catalog-migration');
const {createConfiguredCatalogReader} = require('../services/catalog-reader');

test('runtime reader accepts only the two explicit deployment modes', () => {
  assert.throws(() => createConfiguredCatalogReader({CATALOG_READER_MODE: 'persisent'}), {code: 'CATALOG_READER_CONFIGURATION'});
});

test('AC-23 CLI refuses implicit/remote/production databases before connecting', () => {
  for (const uri of [undefined, 'mongodb://127.0.0.1:27017/gelion', 'mongodb://production:27017/ac23_copy',
    'mongodb://127.0.0.1:27017/ac23_copy?replicaSet=production', 'mongodb://127.0.0.1:0/ac23_copy',
    'mongodb://user:password@127.0.0.1:27017/ac23_copy']) {
    assert.throws(() => isolatedUri(uri), /ISOLATED_DATABASE_REQUIRED/);
  }
  assert.equal(isolatedUri('mongodb://127.0.0.1:27019/ac23_copy'), 'mongodb://127.0.0.1:27019/ac23_copy');
  assert.throws(() => argumentsFor(['apply', '--plan', 'plan.json']), /INVALID_ARGUMENTS/);
});

test('legacy gallery preserves singleton/ordered array and rejects escaping paths', () => {
  assert.deepEqual(legacyImages({image: '/import_files/a.jpg'}), ['import_files/a.jpg']);
  assert.deepEqual(legacyImages({image: ['import_files/a.jpg', 'import_files/b.jpg']}), ['import_files/a.jpg', 'import_files/b.jpg']);
  for (const image of ['../secret', 'a/../secret', 'C:/secret', '//etc/passwd', 'a\\b', 'https://example.invalid/a']) {
    assert.throws(() => legacyImages({image}), {code: 'INVALID_LEGACY_IMAGE'});
  }
});
