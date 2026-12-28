const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Order = require('../models/order.model');
const { createOrder, lookupOrder } = require('../controllers/order.controller');
const { deliverOne } = require('../services/order-notifications');

test('isolated Mongo: unique index, parallel POST, lost response, restart and notification leases',
  { skip: !process.env.MONGOD_TEST_BINARY, timeout: 60000 }, async t => {
    // Test owns its process and fresh temp dbpath; never use MONGO_URI.
    const dir = await mkdtemp(path.join(tmpdir(), 'store-order-test-'));
    const portServer = net.createServer();
    await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));
    const child = spawn(process.env.MONGOD_TEST_BINARY, ['--dbpath', dir, '--bind_ip', '127.0.0.1',
      '--port', String(port), '--logpath', path.join(dir, 'mongo.log')], { windowsHide: true, stdio: 'ignore' });
    let childError;
    child.on('error', error => { childError = error; });
    t.after(async () => {
      await mongoose.disconnect();
      if (child.exitCode === null) {
        const closed = new Promise(resolve => child.once('exit', resolve));
        child.kill(); await closed;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const uri = `mongodb://127.0.0.1:${port}/orders_test`;
    for (let i = 0; i < 80; i++) {
      if (childError) throw childError;
      try { await mongoose.connect(uri, { serverSelectionTimeoutMS: 200 }); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.equal(mongoose.connection.readyState, 1);
    await mongoose.connection.collection('products').insertOne({ externalId: 'sku', name: 'Fixture', price: 99.99, quantity: 0 });
    // Legacy orders coexist with the partial unique index and are not emailed.
    await Order.collection.insertMany([{ total: 1 }, { total: 2 }]);
    const body = { items: [{ id: 'sku', quantity: 2 }], customerInfo: {
      email: 'fixture@example.com', name: 'Fixture', phone: '79990000000', city: 'Test', privacyConsent: true } };
    const key = randomUUID();
    const call = async (payload = body, handler = createOrder, bearer = key) => {
      const response = { set() { return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({ body: payload, get: () => bearer }, response); return response;
    };
    const results = await Promise.all(Array.from({ length: 20 }, () => call()));
    assert.ok(results.every(r => r.code === 201), JSON.stringify(results.map(r => r.code)));
    assert.equal(new Set(results.map(r => r.body.orderId)).size, 1);
    assert.equal(await Order.countDocuments({ idempotencyKeyHash: { $exists: true } }), 1);
    assert.equal(results[0].body.total, 199.98);
    const indexes = await Order.collection.indexes();
    assert.ok(indexes.some(i => i.unique && i.key.idempotencyKeyHash === 1));
    await mongoose.connection.collection('products').updateOne({ externalId: 'sku' }, { $set: { price: 1 } });
    await mongoose.disconnect(); await mongoose.connect(uri);
    assert.deepEqual((await call()).body, results[0].body);
    assert.equal((await call({ ...body, items: [{ id: 'sku', quantity: 3 }] })).code, 409);
    assert.equal((await call(null, lookupOrder)).body.customerInfo, undefined);
    assert.equal((await call(null, lookupOrder, randomUUID())).code, 404);
    assert.equal((await call({ ...body, items: [{ id: 'missing', quantity: 1 }] }, createOrder, randomUUID())).code, 422);
    let sent = 0;
    const send = async () => { sent++; await new Promise(resolve => setTimeout(resolve, 50)); };
    await Promise.all([deliverOne({ send }), deliverOne({ send })]);
    assert.equal(sent, 1);
    assert.equal((await call(null, lookupOrder)).body.notification.status, 'sent');
    const orderId = results[0].body.orderId;
    await Order.updateOne({ _id: orderId }, { $set: { 'notification.status': 'sending',
      'notification.leaseToken': 'crashed-process', 'notification.leaseUntil': new Date(0) } });
    await mongoose.disconnect(); await mongoose.connect(uri);
    await deliverOne({ send: async () => { throw new Error('SMTP failure'); } });
    assert.equal((await call(null, lookupOrder)).body.notification.status, 'retry');
    await deliverOne({ now: new Date(Date.now() + 3_600_001), send });
    assert.equal(sent, 2);
    assert.equal((await call(null, lookupOrder)).body.notification.status, 'sent');
    // Save can succeed before the transport drops the response.
    const secondKey = randomUUID();
    let responseCalls = 0;
    await createOrder({ body, get: () => secondKey }, { set() {}, status() { return this; }, json() {
      if (++responseCalls === 1) throw new Error('socket lost');
    } });
    assert.equal((await call(body, createOrder, secondKey)).code, 201);
    assert.equal(await Order.countDocuments({ idempotencyKeyHash: { $exists: true } }), 2);
    await Order.updateMany({ 'notification.status': { $exists: true } }, { $set: { 'notification.status': 'sent' } });
    const failedOrder = await Order.create({ total: 42, customerInfo: { email: 'private@example.com' },
      createdAt: new Date(0), notification: { status: 'pending', attempts: 0, nextAttemptAt: new Date(0) } });
    const { notificationReport, retryFailedNotification } = require('../services/order-notification-ops');
    let attempts = 0;
    let tick = Date.now() + 86400000;
    for (let i = 0; i < 7; i++) {
      await deliverOne({ now: new Date(tick), send: async () => { attempts++; throw new Error('private@example.com secret'); } });
      tick += 3600001;
    }
    assert.equal(attempts, 5, 'automatic attempts are bounded');
    const failed = await Order.findById(failedOrder._id);
    assert.equal(failed.notification.status, 'failed');
    assert.equal(failed.notification.attempts, 5);
    assert.equal(failed.notification.lastErrorCode, 'DELIVERY_FAILED');
    const report = await notificationReport({ now: new Date(tick) });
    assert.equal(report.counts.failed, 1);
    assert.equal(report.attentionRequired, true);
    assert.doesNotMatch(JSON.stringify(report), /private@example|secret|customerInfo|idempotencyKey|leaseToken/);
    const cliReport = spawnSync(process.execPath, ['scripts/order-notifications.cjs', 'status', '--check'],
      { encoding: 'utf8', env: { ...process.env, MONGO_URI: uri } });
    assert.equal(cliReport.status, 2, cliReport.stderr);
    assert.equal(JSON.parse(cliReport.stdout).counts.failed, 1);
    assert.doesNotMatch(cliReport.stdout + cliReport.stderr, /private@example|secret|customerInfo|idempotencyKey|leaseToken/);
    const beforeRetry = await Order.countDocuments();
    const retried = await Promise.all([retryFailedNotification(String(failed._id)), retryFailedNotification(String(failed._id))]);
    assert.equal(retried.filter(Boolean).length, 1);
    const queued = await Order.findById(failed._id);
    assert.equal(queued.notification.attemptLimit, 10);
    assert.equal(queued.notification.attempts, 5);
    assert.equal(queued.notification.manualRetries, 1);
    assert.equal(await retryFailedNotification(String(failed._id)), false);
    await deliverOne({ now: new Date(tick), send: async () => { throw new Error('again'); } });
    const manualFailure = await Order.findById(failed._id);
    assert.equal(manualFailure.notification.nextAttemptAt.getTime(), tick + 30000,
      'manual cycle restarts backoff while preserving lifetime attempts');
    await deliverOne({ now: new Date(tick + 30000), send: async order => { assert.equal(order.total, 42); } });
    assert.equal((await Order.findById(failed._id)).notification.status, 'sent');
    assert.equal(await Order.countDocuments(), beforeRetry);
    assert.equal(await retryFailedNotification(String(failed._id)), false, 'sent cannot be manually resent');
    // A crash consumes its claimed attempt; an expired fifth lease cannot send a sixth time.
    await Order.updateOne({ _id: failed._id }, { $set: { 'notification.status': 'sending',
      'notification.attempts': 10, 'notification.leaseUntil': new Date(0) } });
    await deliverOne({ now: new Date(tick), send: async () => { assert.fail('exhausted lease must not send'); } });
    assert.equal((await Order.findById(failed._id)).notification.status, 'failed');
    await Order.updateOne({ _id: failed._id }, { $set: { 'notification.status': 'pending',
      'notification.lastManualRetryAt': new Date(0) } });
    const stale = await notificationReport({ now: new Date(tick), limit: 1 });
    assert.equal(stale.stale, 1);
    assert.equal(stale.records.length, 1);
  });
