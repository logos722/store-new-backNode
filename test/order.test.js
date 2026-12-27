const {test} = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../models/order.model');
const nodemailer = require('nodemailer');
const {createOrder} = require('../controllers/order.controller');
test('order and pending notification save together; HTTP never waits for SMTP', async t => {
  let saved;
  t.mock.method(Order.prototype, 'save', async function() { saved = this.toObject(); return this; });
  const smtp = t.mock.method(nodemailer, 'createTransport', () => { throw new Error('HTTP must not call SMTP'); });
  const payload = { items: [{ id: 'sku-1', name: 'Product', price: 12.5, quantity: 2 }], total: 25,
    customerInfo: { email: 'fixture@example.invalid', name: 'Fixture', phone: '79990000000', city: 'Moscow', privacyConsent: true } };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await createOrder({body: payload}, res);
  assert.equal(res.code, 201);
  assert.equal(res.body.success, true);
  assert.equal(String(res.body.orderId), String(saved._id));
  assert.equal(saved.notification.status, 'pending');
  assert.equal(saved.notification.attempts, 0);
  assert.equal(saved.total, 25);
  assert.equal(smtp.mock.callCount(), 0);
});
