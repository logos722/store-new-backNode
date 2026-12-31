const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');

const script = path.resolve(__dirname, '../scripts/catalog-maintenance.cjs');
const privateValue = 'private-fixture-credential';
const invoke = args => spawnSync(process.execPath, [script, ...args], {
  encoding: 'utf8', timeout: 10000,
  env: {...process.env, MONGO_URI: privateValue, CATALOG_OFFLINE_MAINTENANCE: ''},
});

test('maintenance CLI reports safe failure codes before database access', () => {
  const invalid = invoke(['invalid', privateValue]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Catalog maintenance failed: INVALID_ARGUMENTS;/);
  assert.doesNotMatch(invalid.stderr, new RegExp(privateValue));

  const offline = invoke(['cleanup', '--execute']);
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /Catalog maintenance failed: OFFLINE_MAINTENANCE_REQUIRED;/);
  assert.doesNotMatch(offline.stderr, new RegExp(privateValue));
});

test('maintenance CLI suppresses unexpected driver errors and private configuration', () => {
  // Invalid URI rejects before any network connection. Its raw error is private.
  const failed = invoke(['diagnose']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Catalog maintenance failed: MAINTENANCE_FAILED;/);
  assert.doesNotMatch(failed.stderr, new RegExp(privateValue));
  assert.doesNotMatch(failed.stderr, /MongoParseError|\n\s+at /);
});
