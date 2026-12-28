const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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
  });
