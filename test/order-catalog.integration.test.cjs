const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const {Workbook} = require('exceljs');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const Order = require('../models/order.model');
const {prepareCatalogStorage} = require('../services/catalog-storage');
const {mutateReferences} = require('../services/catalog-references');
const catalog = require('../services/catalog-reader');
const {createOrder, lookupOrder} = require('../controllers/order.controller');
const {deliverOne} = require('../services/order-notifications');
const app = require('../app');

const customerInfo = {
  name: 'Catalog fixture', email: 'fixture@example.invalid', phone: '79990000000',
  city: 'Fixture', privacyConsent: true,
};
const request = () => ({items: [{id: 'a', quantity: 1.5}, {id: 'b', quantity: 3.25}], customerInfo});

async function invoke(body, key, handler = createOrder) {
  const res = {
    set() {return this;},
    status(code) {this.code = code; return this;},
    json(value) {this.body = value; return this;},
  };
  await handler({body, get: () => key}, res);
  return res;
}

test('AC-19: orders with the persistent catalog, real adapters and isolated Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-order-catalog-'));
  const mongo = spawn(process.env.MONGOD_BINARY, [
    '--dbpath', temp, '--bind_ip', '127.0.0.1', '--port', String(port),
    '--logpath', path.join(temp, 'mongo.log'),
  ], {stdio: 'ignore', windowsHide: true});
  let spawnError;
  mongo.on('error', error => {spawnError = error;});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.pid && mongo.exitCode === null && mongo.signalCode === null) {
      const exited = once(mongo, 'exit');
      mongo.kill();
      await exited;
    }
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-order-catalog-'));
    fs.rmSync(target, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  // This suite never uses MONGO_URI or the application's database connection.
  const uri = `mongodb://127.0.0.1:${port}/order_catalog_test`;
  for (let attempt = 0; ; attempt++) {
    if (spawnError) throw spawnError;
    try {
      await mongoose.connect(uri, {serverSelectionTimeoutMS: 500});
      break;
    } catch (error) {
      if (attempt > 30 || mongo.exitCode !== null || spawnError) throw spawnError || error;
    }
  }
  await prepareCatalogStorage();
  await CatalogState.create({activeImportId: 'first', catalogVersion: 'erp-first'});
  const {item: category} = await mutateReferences('categories', 'create', undefined, {
    name: 'Fittings', slug: 'fittings', parentId: null, sortOrder: 0, active: true,
  }, 'staff-fixture');
  const card = (externalId, published = true) => {
    const content = {name: `Published ${externalId}`, description: '', categoryId: category.id,
      attributes: [], gallery: []};
    return {externalId, slug: `url-${externalId}`, schemaVersion: 2,
      draft: {...content, name: 'PRIVATE DRAFT'},
      published: published ? {revision: 1, content, publishedAt: new Date(), publishedBy: 'staff-fixture'} : null,
      revision: 1, createdAt: new Date(), updatedAt: new Date(), createdBy: 'staff-fixture', updatedBy: 'staff-fixture'};
  };
  await ProductCard.collection.insertMany([
    card('a'), card('b'), card('draft', false), card('missing'), card('invalid'),
  ]);
  const row = (importId, externalId, price, quantity) => ({
    importId, externalId, price, quantity, schemaVersion: 2, sourceName: `ERP ${externalId}`,
    currency: 'RUB', priceTypeId: 'retail', unit: 'м', unitCode: '006',
  });
  await ProductErp.collection.insertMany([
    row('first', 'a', 10.075, 0), row('first', 'b', 20, 2),
    row('first', 'draft', 1, 100), row('first', 'invalid', null, 2),
    row('second', 'a', 100, 100), row('second', 'b', 200, 200),
  ]);
  const persistent = catalog.createCatalogReader({mode: 'persistent'});
  t.mock.method(catalog, 'pin', persistent.pin);
  const switchSnapshot = importId => CatalogState.updateOne({_id: 'catalog'}, {$set: {
    activeImportId: importId, catalogVersion: `erp-${importId}`,
  }});
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/orders`;
  const post = async (body, key = randomUUID()) => {
    const response = await fetch(base, {
      method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': key},
      body: JSON.stringify(body),
    });
    return {response, body: await response.json()};
  };

  await t.test('direct HTTP POST rejects a stale cart atomically, including draft, missing and slug IDs', async () => {
    for (const [id, code] of [
      ['draft', 'UNKNOWN_PRODUCT'], ['missing', 'PRODUCT_UNAVAILABLE'],
      ['unknown', 'UNKNOWN_PRODUCT'], ['url-a', 'UNKNOWN_PRODUCT'], ['invalid', 'INVALID_PRODUCT_PRICE'],
    ]) {
      const body = {items: [{id: 'a', quantity: 1}, {id, quantity: 1, price: 1, canPurchase: true}], customerInfo};
      const result = await post(body);
      assert.equal(result.response.status, 422, id);
      assert.equal(result.response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(result.body, {error: code});
      assert.equal(await Order.countDocuments(), 0, 'one invalid line must prevent the whole order');
    }
  });

  await t.test('HTTP confirmation and stored snapshot keep fractional requested quantities above stock', async () => {
    const body = request();
    body.total = 1;
    body.items[0].price = 1;
    const result = await post(body);
    assert.equal(result.response.status, 201);
    assert.equal(result.response.headers.get('cache-control'), 'no-store');
    assert.equal(result.body.total, 80.12);
    assert.equal(result.body.currency, 'RUB');
    assert.deepEqual(result.body.items.map(({id, name, price, quantity, stock, availability, lineTotal, unit}) =>
      ({id, name, price, quantity, stock, availability, lineTotal, unit})), [
      {id: 'a', name: 'Published a', price: 10.08, quantity: 1.5, stock: 0, availability: 'on_request', lineTotal: 15.12, unit: 'м'},
      {id: 'b', name: 'Published b', price: 20, quantity: 3.25, stock: 2, availability: 'on_request', lineTotal: 65, unit: 'м'},
    ]);
    const saved = await Order.findById(result.body.orderId).lean();
    assert.deepEqual(saved.items.map(item => [item.product.id, item.quantity, item.stock, item.availability]),
      [['a', 1.5, 0, 'on_request'], ['b', 3.25, 2, 'on_request']]);
    assert.equal(saved.total, result.body.total);
  });

  await t.test('switch between pin and order query cannot mix ERP snapshots in a new order', async t => {
    const reads = t.mock.method(CatalogState, 'findById', CatalogState.findById);
    t.mock.method(catalog, 'pin', async () => {
      const pinned = await persistent.pin();
      await switchSnapshot('second');
      return pinned;
    });
    t.after(() => switchSnapshot('first'));
    const result = await post(request());
    assert.equal(result.response.status, 201);
    assert.equal(result.body.total, 80.12);
    assert.deepEqual(result.body.items.map(item => item.price), [10.08, 20]);
    assert.equal(reads.mock.callCount(), 1);
    const next = await persistent.pin();
    assert.deepEqual((await next.orderProducts(['a', 'b'])).map(item => item.price).sort((a, b) => a - b), [100, 200]);
  });

  let historicalConfirmation;
  await t.test('parallel submissions, lost response and reconnect retain one order; replay and lookup bypass catalog', async t => {
    const key = randomUUID();
    const before = await Order.countDocuments();
    // Controller calls exercise real Mongo uniqueness without exceeding the HTTP rate limiter.
    const results = await Promise.all(Array.from({length: 20}, () => invoke(request(), key)));
    assert.ok(results.every(result => result.code === 201));
    for (const result of results) assert.deepEqual(result.body, results[0].body);
    const orderId = results[0].body.orderId;
    assert.equal(await Order.countDocuments({_id: orderId}), 1);
    const count = await Order.countDocuments();
    assert.equal(count, before + 1, 'parallel requests must save exactly one order');

    const lostKey = randomUUID();
    let responseCalls = 0;
    await createOrder({body: request(), get: () => lostKey}, {
      set() {}, status() {return this;},
      json() {if (++responseCalls === 1) throw new Error('fixture: response lost after save');},
    });
    assert.equal(responseCalls, 2, 'the first confirmation was lost after save');
    assert.equal(await Order.countDocuments(), count + 1);
    await switchSnapshot('empty');
    await ProductCard.updateMany({schemaVersion: 2}, {$set: {published: null}});
    await mongoose.disconnect();
    await mongoose.connect(uri);
    const pin = t.mock.method(catalog, 'pin', async () => {throw new Error('catalog unavailable');});

    const lookupResponse = await fetch(base + '/result', {headers: {'Idempotency-Key': lostKey}});
    assert.equal(lookupResponse.status, 200);
    assert.equal(lookupResponse.headers.get('cache-control'), 'no-store');
    historicalConfirmation = await lookupResponse.json();
    assert.equal(historicalConfirmation.total, 80.12);
    assert.deepEqual(historicalConfirmation.items, results[0].body.items);
    assert.equal(historicalConfirmation.customerInfo, undefined);
    const replay = await post(request(), lostKey);
    assert.equal(replay.response.status, 201);
    assert.deepEqual(replay.body, historicalConfirmation);
    assert.deepEqual((await invoke(request(), key)).body, results[0].body);
    assert.equal((await invoke({...request(), items: [{id: 'a', quantity: 2}]}, key)).code, 409);
    assert.equal((await invoke(null, randomUUID(), lookupOrder)).code, 404);
    assert.equal(pin.mock.callCount(), 0);
    assert.equal(await Order.countDocuments(), count + 1);
  });

  await t.test('delayed notification retry and Excel use historical snapshot after catalog disappearance', async t => {
    for (const [name, value] of Object.entries({
      SMTP_HOST: 'smtp.example.invalid', SMTP_PORT: '465', SMTP_USER: 'fixture', SMTP_PASS: 'fixture',
      EMAIL_FROM: 'store@example.invalid', EMAIL_TO: 'manager@example.invalid',
    })) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => {if (previous === undefined) delete process.env[name]; else process.env[name] = previous;});
    }
    await Order.updateMany({_id: {$ne: historicalConfirmation.orderId}}, {$set: {'notification.status': 'sent'}});
    const count = await Order.countDocuments();
    let attempts = 0;
    let mail;
    t.mock.method(nodemailer, 'createTransport', () => ({
      sendMail: async value => {
        attempts++;
        if (attempts === 1) throw new Error('fixture: SMTP offline');
        mail = value;
        return {accepted: ['manager@example.invalid']};
      },
    }));
    const pin = t.mock.method(catalog, 'pin', async () => {throw new Error('catalog unavailable');});
    assert.equal(await deliverOne(), true);
    let saved = await Order.findById(historicalConfirmation.orderId);
    assert.equal(saved.notification.status, 'retry');
    assert.equal(await deliverOne({now: new Date(saved.notification.nextAttemptAt.getTime() + 1)}), true);
    saved = await Order.findById(historicalConfirmation.orderId);
    assert.equal(saved.notification.status, 'sent');
    assert.equal(attempts, 2);
    assert.equal(pin.mock.callCount(), 0);
    assert.match(mail.text, /Published a: 1.5 м, 10.08 RUB, 15.12 RUB \(on_request\)/);
    assert.match(mail.text, /Published b: 3.25 м, 20 RUB, 65 RUB \(on_request\)/);
    assert.match(mail.text, /Итого: 80.12 RUB/);
    assert.ok(!mail.text.includes('PRIVATE'));
    const workbook = new Workbook();
    await workbook.xlsx.load(Buffer.from(mail.attachments[0].content));
    const sheet = workbook.worksheets[0];
    for (const [row, item] of historicalConfirmation.items.map((item, index) => [index + 2, item])) {
      assert.equal(sheet.getCell(`B${row}`).value, item.id);
      assert.equal(sheet.getCell(`C${row}`).value, item.name);
      assert.equal(sheet.getCell(`D${row}`).value, item.quantity);
      assert.equal(sheet.getCell(`E${row}`).value, item.unit);
      assert.equal(sheet.getCell(`F${row}`).value, item.price.toFixed(2));
      assert.equal(sheet.getCell(`G${row}`).value, item.lineTotal.toFixed(2));
    }
    assert.equal(sheet.getCell('G4').value, '80.12');
    assert.equal(await Order.countDocuments(), count);
  });
});
