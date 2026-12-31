const {test} = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {Staff, StaffSession} = require('../models/staff.model');
const User = require('../models/user.model');
const {SESSION_MS, digestToken, newToken} = require('../services/staff-session');
const app = require('../app');

test('staff HTTP boundary: actor matrix, CSRF, revocation, errors, cookies and login limits', async t => {
  const previous = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL};
  process.env.NODE_ENV = 'test';
  process.env.PUBLIC_URL = 'http://shop.example.test';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const staff = {_id: '000000000000000000000010', name: 'Editor', role: 'staff', active: true,
    sessionVersion: 1, password: await bcrypt.hash('fixture-password', 4)};
  const sessions = new Map();
  let unavailable = false;
  const query = value => ({select() {return this;}, lean: async () => {
    if (unavailable) throw new Error('PRIVATE database details');
    return value;
  }});
  const lookups = [];
  t.mock.method(Staff, 'findOne', filter => {
    lookups.push(filter);
    return query(filter.email === 'editor@example.test' ? {...staff} : null);
  });
  t.mock.method(Staff, 'findById', () => query({...staff}));
  t.mock.method(StaffSession, 'create', async session => {sessions.set(session._id, session); return session;});
  t.mock.method(StaffSession, 'findById', id => query(sessions.get(id)));
  t.mock.method(StaffSession, 'deleteOne', async filter => {
    if (unavailable) throw new Error('PRIVATE database details');
    return {deletedCount: Number(sessions.delete(filter._id))};
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 0;
  const request = async (path, {method = 'GET', body, cookie, csrf, origin = process.env.PUBLIC_URL, headers = {}} = {}) => {
    const response = await fetch(base + '/api/admin' + path, {method, headers: {
      'x-forwarded-for': `192.0.2.${++ip}`,
      ...(origin ? {origin} : {}), ...(cookie ? {cookie} : {}),
      ...(csrf ? {'x-csrf-token': csrf} : {}),
      ...(body !== undefined ? {'content-type': 'application/json'} : {}), ...headers,
    }, ...(body !== undefined ? {body: typeof body === 'string' ? body : JSON.stringify(body)} : {})});
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return response;
  };
  const login = async (overrides = {}) => {
    const response = await request('/session', {method: 'POST',
      body: {email: '  Editor@Example.Test ', password: 'fixture-password'}, ...overrides});
    assert.equal(response.status, 200);
    const dto = await response.json();
    const cookie = response.headers.get('set-cookie').split(';')[0];
    assert.deepEqual(Object.keys(dto).sort(), ['contractVersion', 'csrfToken', 'expiresAt', 'user']);
    assert.deepEqual(Object.keys(dto.user).sort(), ['id', 'name', 'role']);
    assert.equal(dto.contractVersion, 1);
    assert.ok(Date.parse(dto.expiresAt) <= Date.now() + SESSION_MS);
    assert.match(response.headers.get('set-cookie'), /HttpOnly/);
    assert.match(response.headers.get('set-cookie'), /SameSite=Lax/);
    assert.match(response.headers.get('set-cookie'), /Path=\/api\/admin/);
    assert.match(response.headers.get('set-cookie'), /Max-Age=28800/);
    if (process.env.NODE_ENV === 'production') assert.match(response.headers.get('set-cookie'), /; Secure/);
    else assert.doesNotMatch(response.headers.get('set-cookie'), /; Secure/);
    assert.ok(!JSON.stringify(dto).includes(cookie.split('=')[1]));
    assert.ok(sessions.has(digestToken(cookie.split('=')[1])));
    return {cookie, csrf: dto.csrfToken, dto};
  };

  await t.test('rejects origin/input/injected role before staff storage', async () => {
    for (const origin of [null, 'null', 'https://other.example.test', process.env.PUBLIC_URL + '.evil']) {
      assert.equal((await request('/session', {method: 'POST', origin, body: {}})).status, 403);
    }
    for (const body of [[], {email: {}}, {email: [], password: 'fixture-password'},
      {email: 'editor@example.test', password: 'fixture-password', role: 'admin'},
      {email: 'editor@example.test', password: 'fixture-password', roles: ['admin']},
      {email: 'editor@example.test', password: 'я'.repeat(37)}, '{']) {
      assert.equal((await request('/session', {method: 'POST', body})).status, 400);
    }
    assert.equal((await request('/session', {method: 'POST', body: '"' + 'x'.repeat(5000) + '"'})).status, 413);
    assert.equal(lookups.length, 0);
  });

  await t.test('anonymous/customer JWT cannot enter any admin operation', async () => {
    const token = jwt.sign({userId: staff._id, roles: ['admin', 'staff']}, 'buyer-fixture');
    for (const headers of [{}, {authorization: 'Bearer ' + token}]) {
      for (const [method, path] of [['GET', '/me'], ['DELETE', '/session'], ['GET', '/products'],
        ['PATCH', '/products/id'], ['POST', '/products/id/publish'], ['POST', '/imports/id/apply'],
        ['POST', '/media'], ['PATCH', '/categories/id']]) {
        assert.equal((await request(path, {method, headers})).status, 401);
      }
    }
    const responses = [];
    for (const body of [{email: 'missing@example.test', password: 'fixture-password'},
      {email: 'editor@example.test', password: 'incorrect-password'}]) {
      const response = await request('/session', {method: 'POST', body});
      assert.equal(response.status, 401);
      responses.push(await response.json());
    }
    staff.active = false;
    const blocked = await request('/session', {method: 'POST', body: {email: 'editor@example.test', password: 'fixture-password'}});
    assert.equal(blocked.status, 401);
    responses.push(await blocked.json());
    assert.deepEqual(responses[0], responses[1]);
    assert.deepEqual(responses[0], responses[2]);
    staff.active = true;
  });

  await t.test('staff/admin use same session DTO and current rights, never buyer roles', async () => {
    for (const role of ['staff', 'admin']) {
      staff.role = role;
      const session = await login();
      assert.equal(session.dto.user.role, role);
      assert.deepEqual(lookups.at(-1), {email: 'editor@example.test'});
      const me = await request('/me', session);
      assert.equal(me.status, 200);
      assert.deepEqual(await me.json(), session.dto);
      // The shared boundary permits both roles before endpoint input validation.
      for (const [path, status] of [['/products/id/publish', 400], ['/imports/id/apply', 400],
        ['/media', 415], ['/categories', 400]]) {
        assert.equal((await request(path, {method: 'POST', cookie: session.cookie})).status, 403);
        assert.equal((await request(path, {method: 'POST', body: path === '/products/id/publish' ? {revision: 0} : {revision: 1}, ...session})).status,
          status);
      }
      assert.equal((await request('/products/id', {method: 'PATCH', body: '{', ...session})).status, 400);
      assert.equal((await request('/products/id', {method: 'PATCH', body: '{', cookie: session.cookie})).status, 403);
      assert.equal((await request('/products/id', {method: 'PATCH', body: '{'})).status, 401);
      assert.equal((await request('/session', {method: 'DELETE', ...session})).status, 204);
      assert.equal((await request('/me', session)).status, 401);
    }
  });

  await t.test('CSRF is bound to the session; origin, expiration, version and active are checked', async () => {
    const one = await login();
    const two = await login();
    for (const overrides of [{csrf: newToken()}, {csrf: two.csrf}, {origin: null},
      {origin: 'http://other.example.test'}, {headers: {'sec-fetch-site': 'cross-site'}}]) {
      assert.equal((await request('/session', {method: 'DELETE', ...one, ...overrides})).status, 403);
    }
    assert.equal((await request('/me', {cookie: one.cookie + '; ' + one.cookie})).status, 401);
    assert.equal((await request('/me', {cookie: 'gelion-staff=malformed'})).status, 401);
    staff.role = 'user';
    assert.equal((await request('/me', one)).status, 403);
    staff.role = 'admin';
    staff.active = false;
    assert.equal((await request('/me', one)).status, 401);
    staff.active = true;
    staff.sessionVersion++;
    assert.equal((await request('/me', one)).status, 401);
    const fresh = await login();
    sessions.get(digestToken(fresh.cookie.split('=')[1])).expiresAt = new Date(Date.now() - 1);
    const expired = await request('/me', fresh);
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).error.code, 'SESSION_EXPIRED');
    unavailable = true;
    const failed = await request('/me', two);
    assert.equal(failed.status, 503);
    assert.ok(!(await failed.text()).includes('PRIVATE'));
    unavailable = false;
  });

  await t.test('production proxy issues Secure cookie only over trusted HTTPS and clears it on logout', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PUBLIC_URL = 'https://shop.example.test';
    assert.equal((await request('/session', {method: 'POST', body: {}})).status, 403);
    const session = await login({headers: {'x-forwarded-proto': 'https'}});
    assert.match(session.cookie, /^__Secure-gelion-staff=/);
    const response = await request('/session', {method: 'DELETE', ...session, headers: {'x-forwarded-proto': 'https'}});
    assert.equal(response.status, 204);
    assert.match(response.headers.get('set-cookie'), /; Secure/);
    assert.match(response.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
    assert.equal((await request('/me', {...session, headers: {'x-forwarded-proto': 'https'}})).status, 401);
    process.env.NODE_ENV = 'test';
    process.env.PUBLIC_URL = 'http://shop.example.test';
  });

  await t.test('public registration ignores staff/role injection', async () => {
    let created;
    t.mock.method(User, 'findOne', async () => null);
    t.mock.method(User, 'create', async data => {created = data; return {_id: 'buyer'};});
    const response = await fetch(base + '/api/auth/register', {method: 'POST',
      headers: {'content-type': 'application/json'}, body: JSON.stringify({
        email: 'buyer@example.test', password: 'fixture-password', name: 'Buyer',
        role: 'admin', roles: ['admin', 'staff'], active: true, sessionVersion: 1,
      })});
    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(created).sort(), ['email', 'name', 'password']);
    assert.deepEqual(new User(created).roles, ['user']);
  });

  await t.test('login has separate per-IP limit with JSON error and Retry-After', async () => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await request('/session', {method: 'POST', body: {}, headers: {'x-forwarded-for': '198.51.100.10'}})).status, 400);
    }
    const limited = await request('/session', {method: 'POST', body: {}, headers: {'x-forwarded-for': '198.51.100.10'}});
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
  });
});
