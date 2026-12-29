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
const app = require('../app');

test('catalog and search pages are stable and non-overlapping on unchanged Mongo data', {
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
  const docs = Array.from({length: 7}, (_, i) => ({externalId: `sku-${i}`, name: 'Same product',
    name_search: 'same product', fullName_search: 'same product', price: 10, groupId: 'fixture-group', quantity: 1}));
  await Product.collection.insertMany(docs.reverse());
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  for (const endpoint of ['/catalog/fixture-group?sort=price-asc', '/search?q=same']) {
    const ids = [];
    for (let page = 1; page <= 3; page++) {
      const response = await fetch(`${base}${endpoint}&page=${page}&limit=3`);
      assert.equal(response.status, 200);
      const body = await response.json();
      if (body.products) assert.equal(body.totalPages, 3);
      ids.push(...(body.products || body.results).map(product => product.id));
    }
    assert.deepEqual(ids, Array.from({length: 7}, (_, i) => `sku-${i}`));
    assert.equal(new Set(ids).size, 7);
    const replay = await (await fetch(`${base}${endpoint}&page=1&limit=3`)).json();
    assert.deepEqual((replay.products || replay.results).map(product => product.id), ids.slice(0,3));
  }
});
