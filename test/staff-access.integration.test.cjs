const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const {Staff, StaffSession} = require('../models/staff.model');
const {changeStaffAccess, authenticateAdmin} = require('../services/staff-access');
const {main} = require('../scripts/staff-access.cjs');
const {digestToken} = require('../services/staff-session');
const app = require('../app');

test('staff CLI and HTTP on isolated Mongo: unique bootstrap, admin-only access, CAS, reset/block/revoke', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-staff-'));
  const mongo = spawn(process.env.MONGOD_BINARY, [
    '--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port),
    '--logpath', path.join(temp, 'mongo.log'),
  ], {stdio: 'ignore', windowsHide: true});
  const previous = Object.fromEntries(['NODE_ENV', 'PUBLIC_URL', 'MONGO_URI'].map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.PUBLIC_URL = 'http://shop.example.test';
  process.env.MONGO_URI = `mongodb://127.0.0.1:${port}/staff_access_test`;
  t.after(async () => {
    await mongoose.disconnect();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-staff-'));
    fs.rmSync(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(process.env.MONGO_URI, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  await Staff.init();
  await StaffSession.init();
  const adminEmail = 'admin@example.test';
  const adminPassword = 'admin-fixture-password';
  const first = await Promise.allSettled([1, 2].map(() => changeStaffAccess({
    command: 'bootstrap', email: adminEmail, name: 'Admin', confirmed: true,
  }, {password: adminPassword})));
  assert.equal(first.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(await Staff.countDocuments({}), 1);
  await assert.rejects(changeStaffAccess({command: 'bootstrap', email: 'another@example.test', name: 'Another', confirmed: true},
    {password: adminPassword}));
  const actor = await authenticateAdmin('  ADMIN@Example.Test ', adminPassword);
  assert.equal(actor.role, 'admin');
  assert.equal((await Staff.findById(actor._id).lean()).password, undefined);

  const runCli = async (command, extra = [], passwords = [adminPassword]) => {
    const answers = [...passwords];
    const code = await main([command, '--actor', adminEmail, '--email', 'editor@example.test', '--confirm', ...extra],
      async () => {assert.ok(answers.length); return answers.shift();});
    await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false});
    return code;
  };
  assert.equal(await runCli('create', ['--name', 'Editor', '--role', 'staff'],
    [adminPassword, 'editor-fixture-password', 'editor-fixture-password']), 0);
  await assert.rejects(authenticateAdmin('editor@example.test', 'editor-fixture-password'));
  assert.equal(await runCli('block', [], ['wrong-password']), 1);
  assert.equal((await Staff.findOne({email: 'editor@example.test'})).active, true);
  const editor = await Staff.findOne({email: 'editor@example.test'}).lean();
  await assert.rejects(changeStaffAccess({command: 'create', email: 'intruder@example.test', name: 'Intruder', role: 'admin'},
    {actor: editor, password: 'intruder-fixture-password'}));
  await assert.rejects(changeStaffAccess({command: 'block', email: adminEmail}, {actor}));
  assert.equal(await Staff.countDocuments({}), 2);

  const updateOne = Staff.updateOne;
  const concurrentUpdate = t.mock.method(Staff, 'updateOne', async function(filter, update, options) {
    await updateOne.call(this, {_id: filter._id}, {$inc: {sessionVersion: 1}});
    return updateOne.call(this, filter, update, options);
  });
  await assert.rejects(changeStaffAccess({command: 'block', email: editor.email}, {actor}), /changed concurrently/);
  concurrentUpdate.mock.restore();
  assert.equal((await Staff.findById(editor._id)).active, true, 'stale CAS cannot overwrite concurrent access state');

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  let ip = 0;
  const request = (route, {method = 'GET', body, cookie, csrf} = {}) => fetch(base + route, {method,
    headers: {origin: process.env.PUBLIC_URL, 'x-forwarded-for': `192.0.2.${++ip}`,
      ...(cookie ? {cookie} : {}), ...(csrf ? {'x-csrf-token': csrf} : {}),
      ...(body ? {'content-type': 'application/json'} : {})},
    ...(body ? {body: JSON.stringify(body)} : {}),
  });
  const login = async (email = 'editor@example.test', password = 'editor-fixture-password') => {
    const response = await request('/session', {method: 'POST', body: {email, password}});
    assert.equal(response.status, 200);
    const dto = await response.json();
    return {cookie: response.headers.get('set-cookie').split(';')[0], csrf: dto.csrfToken, dto};
  };
  const before = await login();
  assert.equal((await request('/me', before)).status, 200);
  assert.equal((await request('/me', await login(adminEmail, adminPassword))).status, 200);
  assert.equal(await runCli('reset-password', [], [adminPassword, 'replacement-fixture-password', 'replacement-fixture-password']), 0);
  assert.equal((await request('/me', before)).status, 401);
  assert.equal((await request('/session', {method: 'POST', body: {email: editor.email, password: 'editor-fixture-password'}})).status, 401);
  const reset = await login(editor.email, 'replacement-fixture-password');
  assert.equal(await runCli('block'), 0);
  assert.equal((await request('/me', reset)).status, 401);
  assert.equal((await request('/session', {method: 'POST', body: {email: editor.email, password: 'replacement-fixture-password'}})).status, 401);
  assert.equal(await runCli('unblock'), 0);
  assert.equal((await request('/me', reset)).status, 401, 'unblock cannot resurrect old sessions');
  const unblocked = await login(editor.email, 'replacement-fixture-password');
  assert.equal(await runCli('revoke'), 0);
  assert.equal((await request('/me', unblocked)).status, 401);
  const fresh = await login(editor.email, 'replacement-fixture-password');
  await Staff.updateOne({_id: editor._id}, {$set: {role: 'user'}}, {runValidators: false});
  assert.equal((await request('/me', fresh)).status, 403, 'role reloaded from storage on each operation');
  await Staff.updateOne({_id: editor._id}, {$set: {role: 'staff'}});
  assert.equal((await request('/session', {method: 'DELETE', ...fresh})).status, 204);
  assert.equal((await request('/me', fresh)).status, 401);
  const expired = await login(editor.email, 'replacement-fixture-password');
  await StaffSession.updateOne({_id: digestToken(expired.cookie.split('=')[1])}, {$set: {expiresAt: new Date(Date.now() - 1)}});
  assert.equal((await request('/me', expired)).status, 401, 'expiration does not wait for TTL cleanup');
});
