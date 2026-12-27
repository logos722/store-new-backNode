const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const Product = require('../models/product.model');
const Order = require('../models/order.model');

test('current Mongo driver and Mongoose support actual product hooks and order snapshots', {
  skip: !process.env.MONGOD_BINARY && !process.env.NOTIFICATIONS_TEST_MONGO_URI, timeout: 60000,
}, async t => {
  let uri = process.env.NOTIFICATIONS_TEST_MONGO_URI;
  let mongo, temp;
  if (!uri) {
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-compat-'));
    mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
    uri = `mongodb://127.0.0.1:${port}`;
  }
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/?$/);
  t.after(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (mongo && mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    if (temp) {
      const target = path.resolve(temp);
      assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('gelion-compat-'));
      fs.rmSync(target, {recursive: true, force: true});
    }
  });
  const dbName = `compat_test_${process.pid}_${Date.now()}`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {dbName, serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30) throw error;}
  }
  await Product.init();
  const product = await Product.create({externalId: 'fixture', name: 'ТРУБА', fullName: 'Ёлка', price: 12.5});
  assert.equal(product.name_search, 'труба');
  assert.equal(product.fullName_search, 'елка');
  await Product.findOneAndUpdate({_id: product._id}, {$set: {name: 'ФИТИНГ'}});
  assert.equal((await Product.findById(product._id)).name_search, 'фитинг');
  await assert.rejects(() => Product.create({externalId: 'fixture', name: 'Duplicate'}), {code: 11000});
  const order = await Order.create({items: [{product: {id: 'fixture', name: product.name, price: product.price}, quantity: 2}], total: 25});
  await mongoose.disconnect();
  await mongoose.connect(uri, {dbName});
  const persisted = await Order.findById(order._id);
  assert.equal(persisted.items[0].product.price, 12.5);
  assert.equal(persisted.total, 25);
});
