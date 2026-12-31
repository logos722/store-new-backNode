const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const Order = require('../models/order.model');
const Product = require('../models/product.model');
const nodemailer = require('nodemailer');
const { createOrder, lookupOrder } = require('../controllers/order.controller');
const { parseRequest, snapshot } = require('../services/order-contract');
const { sendOrderEmail } = require('../services/order-email');
const { deliverOne } = require('../services/order-notifications');
const payload = () => ({ items: [{ id: 'sku-1', quantity: 1.5, price: 1 }], total: 1,
  customerInfo: { email: 'test@example.com', name: '<Test>', phone: '79990000000', city: 'Moscow', privacyConsent: true } });
const product = { externalId: 'sku-1', name: 'Product', price: 12.35, quantity: 0, unit: 'м', currency: 'RUB' };
async function invoke(body, key, handler = createOrder) {
  const res = { code: 0, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ body, get: () => key }, res);
  return res;
}
test('bounded DTO rejects malformed nested input before IO; canonical payload excludes client prices', () => {
  for (const bad of [null, [], {}, { ...payload(), items: [null] }, { ...payload(), items: [payload().items[0], payload().items[0]] }])
    assert.throws(() => parseRequest(bad));
  for (const quantity of [0, -1, NaN, Infinity, 0.0001, 1e-10, 1000001, '1'])
    assert.throws(() => parseRequest({ ...payload(), items: [{ id: 'sku-1', quantity }] }));
  assert.throws(() => parseRequest({ ...payload(), customerInfo: { ...payload().customerInfo, privacyConsent: 'true' } }));
  assert.throws(() => parseRequest({ ...payload(), customerInfo: { ...payload().customerInfo, phone: '----------' } }));
  const normalized = parseRequest(payload());
  assert.deepEqual(normalized.items, [{ id: 'sku-1', quantity: 1.5 }]);
  const result = snapshot(normalized.items, [product]);
  assert.equal(result.total, 18.53);
  assert.equal(result.items[0].lineTotal, 18.53);
  assert.equal(result.items[0].availability, 'on_request');
  for (const [price, expected] of [[10.075, 10.08], [1.005, 1.01], [1e-7, 0]])
    assert.equal(snapshot([{ id: 'sku-1', quantity: 1 }], [{ ...product, price }]).total, expected);
  assert.equal(snapshot(normalized.items, [{ ...product, quantity: undefined }]).items[0].availability, 'unknown');
  assert.throws(() => snapshot(normalized.items, []), /UNKNOWN_PRODUCT/);
  assert.throws(() => snapshot(normalized.items, [{ ...product, price: NaN }]), /INVALID_PRODUCT_PRICE/);
});
test('catalog purchase denial takes precedence over usable legacy price and stock', () => {
  const items = parseRequest(payload()).items;
  assert.throws(() => snapshot(items, [{ ...product, quantity: 100, canPurchase: false }]),
    { status: 422, code: 'PRODUCT_UNAVAILABLE' });
  assert.throws(() => snapshot(items, [{ ...product, canPurchase: false, reason: 'ERP_MISSING' }]),
    { status: 422, code: 'PRODUCT_UNAVAILABLE' });
  assert.throws(() => snapshot(items, [{ ...product, canPurchase: false, reason: 'INVALID_ERP_DATA' }]),
    { status: 422, code: 'INVALID_PRODUCT_PRICE' });
  assert.equal(snapshot(items, [{ ...product, canPurchase: true }]).items[0].availability, 'on_request');
});
test('concurrent fixture, response loss, replay before product lookup, conflict and DB failure', async t => {
  t.mock.method(Order, 'createIndexes', async () => {});
  const store = new Map();
  t.mock.method(Order, 'findOne', async q => store.get(q.idempotencyKeyHash));
  let productReads = 0;
  t.mock.method(Product, 'find', () => ({ lean: async () => { productReads++; return [product]; } }));
  t.mock.method(Order.prototype, 'save', async function () {
    if (store.has(this.idempotencyKeyHash)) throw Object.assign(new Error(), { code: 11000 });
    store.set(this.idempotencyKeyHash, this); return this;
  });
  const key = randomUUID();
  const responses = await Promise.all(Array.from({ length: 10 }, () => invoke(payload(), key)));
  assert.ok(responses.every(r => r.code === 201));
  assert.equal(new Set(responses.map(r => r.body.orderId)).size, 1);
  assert.equal(store.size, 1);
  assert.equal(responses[0].body.total, 18.53);
  const before = productReads;
  assert.equal((await invoke(payload(), key)).body.orderId, responses[0].body.orderId);
  assert.equal(productReads, before);
  assert.equal((await invoke({ ...payload(), items: [{ id: 'sku-1', quantity: 2 }] }, key)).code, 409);
  const lookup = await invoke(null, key, lookupOrder);
  assert.equal(lookup.code, 200);
  assert.equal(lookup.body.customerInfo, undefined);
  assert.equal((await invoke(null, randomUUID(), lookupOrder)).code, 404);
  assert.equal((await invoke(payload(), undefined)).code, 400);
  t.mock.method(Order, 'findOne', async () => { throw new Error('offline'); });
  assert.equal((await invoke(payload(), randomUUID())).code, 503);
});
test('email uses persisted rounded snapshot, escaped HTML and xlsx; worker records retry', async t => {
  const order = new Order({ ...snapshot(parseRequest(payload()).items, [product]), customerInfo: parseRequest(payload()).customerInfo,
    notification: { status: 'pending', attempts: 1 } });
  for (const key of ['SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASS','EMAIL_FROM','EMAIL_TO']) {
    const old = process.env[key];
    process.env[key] = key === 'SMTP_PORT' ? '465' : 'fixture';
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  let mail;
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async m => { mail = m; return { accepted: ['fixture'] }; } }));
  await sendOrderEmail(order);
  assert.ok(Buffer.from(mail.attachments[0].content).length > 1000);
  const workbook = new (require('exceljs').Workbook)();
  await workbook.xlsx.load(Buffer.from(mail.attachments[0].content));
  const sheet = workbook.worksheets[0];
  assert.equal(sheet.getCell('F2').value, '12.35');
  assert.equal(sheet.getCell('G2').value, '18.53');
  assert.equal(sheet.getCell('G3').value, '18.53');
  assert.match(mail.html, /&lt;Test&gt;/);
  assert.match(mail.text, /18.53/);
  t.mock.method(Order, 'findOneAndUpdate', async () => order);
  t.mock.method(Order, 'updateMany', async () => ({}));
  const updates = [];
  t.mock.method(Order, 'updateOne', async (_q, u) => { updates.push(u); });
  await deliverOne({ send: async () => { throw new Error('SMTP offline'); } });
  assert.equal(updates[0].$set['notification.status'], 'retry');
  await deliverOne({ send: async () => {} });
  assert.equal(updates[1].$set['notification.status'], 'sent');
  const previousMail = mail;
  t.mock.method(require('exceljs').Workbook.prototype, 'addWorksheet', () => { throw new Error('Excel unavailable'); });
  await deliverOne({ send: sendOrderEmail });
  assert.equal(updates[2].$set['notification.status'], 'retry');
  assert.equal(mail, previousMail, 'Excel failure must not send an incomplete notification');
});
