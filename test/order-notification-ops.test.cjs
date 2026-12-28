const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('../scripts/order-notifications.cjs');
test('operator CLI validates before database access and requires explicit single-order retry', () => {
  for (const args of [[], ['retry'], ['retry', '--order', '507f1f77bcf86cd799439011'],
    ['retry', '--order', 'bad', '--confirm'], ['status', '--limit', '101'], ['status', '--limit', '2', '--limit', '3'],
    ['status', '--stale-minutes', '0'], ['status', '--unknown']]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(['status', '--check']).check, true);
  assert.equal(parseArgs(['retry', '--order', '507f1f77bcf86cd799439011', '--confirm']).confirmed, true);
  const child = spawnSync(process.execPath, ['scripts/order-notifications.cjs', '--help'], {
    encoding: 'utf8', env: { ...process.env, MONGO_URI: 'invalid-must-not-be-used' } });
  assert.equal(child.status, 0);
  assert.match(child.stdout, /status/);
  assert.doesNotMatch(child.stdout + child.stderr, /invalid-must-not-be-used/);
});
