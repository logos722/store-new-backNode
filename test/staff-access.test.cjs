const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {parseArgs, promptSecret} = require('../scripts/staff-access.cjs');
const {normalizeStaffEmail, validateStaffPassword} = require('../services/staff-access');

test('staff CLI accepts explicit operations and rejects secret arguments and ambiguous options', async () => {
  assert.deepEqual(parseArgs(['--help']), {command: 'help'});
  assert.equal(parseArgs(['bootstrap', '--email', 'admin@example.test', '--name', 'Admin', '--confirm']).command, 'bootstrap');
  for (const command of ['reset-password', 'block', 'unblock', 'revoke']) {
    assert.equal(parseArgs([command, '--actor', 'admin@example.test', '--email', 'staff@example.test', '--confirm']).command, command);
  }
  const valid = ['create', '--actor', 'admin@example.test', '--email', 'staff@example.test', '--name', 'Editor', '--role', 'staff', '--confirm'];
  assert.equal(parseArgs(valid).role, 'staff');
  for (const args of [valid.concat('--password', 'secret'), valid.concat('--confirm'), valid.slice(0, -1),
    ['block', '--email', 'staff@example.test', '--confirm'],
    ['bootstrap', '--actor', 'admin@example.test', '--email', 'staff@example.test', '--name', 'Name', '--confirm'],
    ['create', '--actor', 'a', '--email', 'b', '--name', 'Name', '--role', 'owner', '--confirm']]) {
    assert.throws(() => parseArgs(args));
  }
  assert.equal(await normalizeStaffEmail('  Mixed.Case+Tag@Example.Test '), 'mixed.case+tag@example.test');
  for (const email of [null, [], {}, 'bad', 'x'.repeat(255) + '@example.test']) {
    await assert.rejects(normalizeStaffEmail(email));
  }
  validateStaffPassword('я'.repeat(36));
  for (const password of ['short', 'я'.repeat(37), 'a'.repeat(73), null]) {
    assert.throws(() => validateStaffPassword(password));
  }
});

test('CLI password input does not echo and restores terminal after success, cancellation and paste rejection', async () => {
  for (const mode of ['success', 'cancel', 'paste', 'end']) {
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = output.isTTY = true;
    input.setRawMode = raw => {input.isRaw = raw;};
    let printed = '';
    output.on('data', chunk => {printed += chunk;});
    const result = promptSecret('Password', input, output);
    input.write('fixture-secret');
    if (mode === 'success') input.write('\r');
    else if (mode === 'cancel') input.write('\u0003');
    else if (mode === 'paste') input.write('pasted\ncommand');
    else input.emit('end');
    if (mode === 'success') assert.equal(await result, 'fixture-secret');
    else await assert.rejects(result);
    assert.equal(printed, 'Password: \n');
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount('data'), 0);
  }
  assert.throws(() => promptSecret('Password', new PassThrough(), new PassThrough()), /terminal/);
});
