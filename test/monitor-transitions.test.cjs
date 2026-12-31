const { test } = require('node:test');
const assert = require('node:assert/strict');
const { notifyTransition, previousAcknowledgedState, sendTransition } = require('../scripts/monitor-transitions.cjs');
const nodemailer = require('nodemailer');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { check } = require('../scripts/monitor.cjs');

test('probe HTTP/TLS success, HTTP failure and certificate expiry use mocks only', async t => {
  let valid = true;
  const http = t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  t.mock.method(tls, 'connect', (_options, ready) => {
    const socket = new EventEmitter();
    socket.end = () => {};
    socket.setTimeout = () => socket;
    socket.getPeerCertificate = () => ({ valid_to: new Date(Date.now() + (valid ? 30 : 1) * 86400000).toISOString() });
    queueMicrotask(ready);
    return socket;
  });
  await check();
  assert.equal(http.mock.callCount(), 3);
  valid = false;
  await assert.rejects(() => check(), /Certificate expires/);
  http.mock.mockImplementation(async () => ({ ok: false }));
  await assert.rejects(() => check(), /HTTP availability/);
});

test('one failure/recovery per acknowledged transition; repeated health stays quiet', async () => {
  const sent = [];
  let state;
  for (const current of ['success', 'failure', 'failure', 'success', 'success']) {
    await notifyTransition(current, { previous: async () => state, send: async value => sent.push(value) });
    state = current;
  }
  assert.deepEqual(sent, ['failure', 'success']);
  await assert.rejects(() => notifyTransition('failure', {
    previous: async () => { throw new Error('API fixture'); },
    send: async () => { throw new Error('must not send without history'); },
  }), /API fixture/);
});

test('history ignores failed delivery and maintenance so transition can retry', async t => {
  const old = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'fixture/repository';
  t.after(() => { if (old === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = old; });
  const statuses = ['failure', 'skipped', 'success'];
  const previous = await previousAcknowledgedState(async resource => {
    if (resource.includes('/workflows/')) return { workflow_runs: statuses.map((_, i) => ({ id: i + 1, status: 'completed' })) };
    const id = Number(resource.match(/runs\/(\d+)/)[1]);
    return { total_count: 1, jobs: [{ name: 'monitor', steps: [
      { name: 'Probe service', conclusion: id === 3 ? 'success' : 'failure' },
      { name: 'Notify transition', conclusion: statuses[id - 1] },
    ] }] };
  });
  assert.equal(previous, 'success');
});

test('SMTP rejection propagates safely and closes transport without real email', async t => {
  let closed = false;
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async () => ({ accepted: [], rejected: ['fixture'] }),
    close() { closed = true; },
  }));
  await assert.rejects(() => sendTransition('success'), /not accepted/);
  assert.equal(closed, true);
});
