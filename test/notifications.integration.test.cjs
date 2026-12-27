const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const ExcelJS = require('exceljs');
const Order = require('../models/order.model');
const {deliverNext, MAX_ATTEMPTS, LEASE_MS} = require('../utils/orderNotifications');

test('durable notification claims, retries and restart use isolated Mongo', {
  skip: !process.env.NOTIFICATIONS_TEST_MONGO_URI && !process.env.MONGOD_BINARY, timeout: 60000,
}, async t => {
  let uri = process.env.NOTIFICATIONS_TEST_MONGO_URI;
  let mongo, temp;
  if (!uri) {
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-notifications-'));
    mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
    uri = `mongodb://127.0.0.1:${port}`;
  }
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/?$/);
  t.after(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (mongo && mongo.exitCode === null) { const exited = once(mongo, 'exit'); mongo.kill(); await exited; }
    if (temp) {
      const target = path.resolve(temp);
      assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('gelion-notifications-'));
      fs.rmSync(target, {recursive: true, force: true});
    }
  });
  const dbName = `notification_test_${process.pid}_${Date.now()}`;
  for (let attempt = 0; ; attempt++) {
    try { await mongoose.connect(uri, {dbName, serverSelectionTimeoutMS: 500}); break; }
    catch (error) { if (attempt > 30) throw error; }
  }
  await Order.init();
  const payload = {items: [{product: {id: 'fixture', name: 'Fixture', price: 10}, quantity: 1}], total: 10,
    customerInfo: {name: 'Fixture', email: 'fixture@example.invalid'}};
  let deliveries = 0;
  const deliver = async () => { deliveries++; };
  const order = await Order.create(payload);
  await Promise.all([deliverNext({deliver}), deliverNext({deliver})]);
  assert.equal(deliveries, 1);
  assert.equal((await Order.findById(order._id)).notification.status, 'sent');
  const failed = await Order.create(payload);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await deliverNext({deliver: async () => { throw new Error('SMTP fixture'); }, now: new Date(Date.now() + attempt * 1_000_000)});
  }
  assert.equal((await Order.findById(failed._id)).notification.status, 'failed');
  assert.equal((await Order.findById(failed._id)).notification.attempts, MAX_ATTEMPTS);
  assert.equal(await deliverNext({deliver}), false);
  const adminEnv = {...process.env, MONGO_URI: `${uri.replace(/\/$/, '')}/${dbName}`};
  const admin = (...args) => execFileSync(process.execPath, ['scripts/order-notifications.cjs', ...args], {
    cwd: path.resolve(__dirname, '..'), env: adminEnv, encoding: 'utf8', timeout: 10000,
  });
  const stats = admin('status');
  assert.ok(stats.includes('failed'));
  assert.ok(!stats.includes('fixture@example.invalid'));
  assert.ok(admin('retry', String(failed._id)).includes('"requeued":1'));
  await deliverNext({deliver});
  assert.equal((await Order.findById(failed._id)).notification.status, 'sent');
  const abandoned = await Order.create({...payload, notification: {status: 'sending', attempts: 1, claimId: 'old', leaseUntil: new Date(Date.now() - LEASE_MS)}});
  await deliverNext({deliver});
  assert.equal((await Order.findById(abandoned._id)).notification.status, 'sent');
  const exhausted = await Order.create({...payload, notification: {status: 'sending', attempts: MAX_ATTEMPTS, leaseUntil: new Date(0)}});
  await deliverNext({deliver});
  assert.equal((await Order.findById(exhausted._id)).notification.status, 'failed');
  // Another application process saves and exits before delivery starts.
  execFileSync(process.execPath, ['-e', `const m=require('mongoose');const O=require('./models/order.model');(async()=>{await m.connect(process.env.TEST_URI,{dbName:process.env.TEST_DB});await O.create(JSON.parse(process.env.TEST_ORDER));await m.disconnect()})().catch(()=>process.exit(1));`], {
    cwd: path.resolve(__dirname, '..'), env: {...process.env, TEST_URI: uri, TEST_DB: dbName, TEST_ORDER: JSON.stringify(payload)}, timeout: 10000,
  });
  await deliverNext({deliver});
  assert.equal(await Order.countDocuments({'notification.status': 'pending'}), 0);
  assert.equal(await Order.countDocuments(), 5, 'retries never create orders');
  for (const key of ['SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASS','EMAIL_FROM','EMAIL_TO']) {
    const old = process.env[key]; process.env[key] = key === 'SMTP_PORT' ? '465' : 'fixture';
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const send = t.mock.method(nodemailer, 'createTransport', () => ({sendMail: async message => {
    assert.ok(message.attachments[0].content.length > 1000);
    throw new Error('private SMTP details');
  }, close() {}}));
  const smtpOrder = await Order.create(payload);
  await deliverNext();
  assert.equal(send.mock.callCount(), 1);
  assert.equal((await Order.findById(smtpOrder._id)).notification.lastError, 'delivery_failed');
  assert.equal((await Order.findById(smtpOrder._id)).notification.status, 'pending');
  send.mock.restore();
  await Order.updateOne({_id: smtpOrder._id}, {$set: {'notification.nextAttemptAt': new Date(0)}});
  const excel = t.mock.method(ExcelJS.Workbook.prototype, 'addWorksheet', () => { throw new Error('private Excel details'); });
  await deliverNext();
  assert.equal((await Order.findById(smtpOrder._id)).notification.status, 'pending');
  excel.mock.restore();
  await Order.updateOne({_id: smtpOrder._id}, {$set: {'notification.nextAttemptAt': new Date(0)}});
  const success = t.mock.method(nodemailer, 'createTransport', () => ({sendMail: async () => ({}), close() {}}));
  await deliverNext();
  assert.equal((await Order.findById(smtpOrder._id)).notification.status, 'sent');
  success.mock.restore();
});
