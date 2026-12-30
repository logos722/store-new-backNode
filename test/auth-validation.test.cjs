const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/user.model');
const app = require('../app');

test('auth validates before IO, canonicalizes email and handles registration races', async t => {
  const previous = { secret: process.env.JWT_SECRET, expiry: process.env.JWT_EXPIRES_IN };
  process.env.JWT_SECRET = 'fixture-only-not-a-real-secret';
  process.env.JWT_EXPIRES_IN = '15m';
  t.after(() => {
    for (const [key, value] of [['JWT_SECRET', previous.secret], ['JWT_EXPIRES_IN', previous.expiry]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;
  const found = [];
  let mode = 'register';
  const find = t.mock.method(User, 'findOne', async query => {
    found.push(query.email);
    return mode === 'login' ? { _id: 'fixture', roles: ['user'], password: 'fixture-hash' } : null;
  });
  const create = t.mock.method(User, 'create', async () => { throw Object.assign(new Error('duplicate fixture'), {code: 11000}); });
  t.mock.method(bcrypt, 'hash', async () => 'fixture-hash');
  t.mock.method(bcrypt, 'compare', async () => true);
  const post = (route, body) => fetch(base + route, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  for (const body of [{email: 'invalid', password: ''}, {email: [], password: 'secret'}, {email: 'a@b.test', password: {}}, {email: {}, password: 'secret'}]) {
    const response = await post('/login', body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {error: 'Invalid request'});
  }
  assert.equal(find.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
  const registrations = await Promise.all([1, 2].map(() => post('/register', {
    email: '  Mixed.Case+Tag@Example.Test  ', password: 'fixture-password', name: 'Fixture',
  })));
  assert.deepEqual(registrations.map(response => response.status), [409, 409]);
  assert.deepEqual(found, ['mixed.case+tag@example.test', 'mixed.case+tag@example.test']);
  mode = 'login';
  const login = await post('/login', {email: '  Mixed.Case+Tag@Example.Test ', password: 'fixture-password'});
  assert.equal(login.status, 200);
  const token = (await login.json()).token;
  assert.equal(jwt.verify(token, process.env.JWT_SECRET).userId, 'fixture');
  assert.equal(found.at(-1), 'mixed.case+tag@example.test');
  const calls = find.mock.callCount();
  for (const expiry of ['0s', '-1s', 'invalid']) {
    process.env.JWT_EXPIRES_IN = expiry;
    assert.equal((await post('/login', {email: 'a@b.test', password: 'fixture-password'})).status, 503);
  }
  process.env.JWT_EXPIRES_IN = '15m';
  delete process.env.JWT_SECRET;
  assert.equal((await post('/login', {email: 'a@b.test', password: 'fixture-password'})).status, 503);
  assert.equal(find.mock.callCount(), calls, 'invalid configuration must not query users');
});
