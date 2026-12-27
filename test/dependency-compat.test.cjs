const {test} = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const Order = require('../models/order.model');
const controller = require('../controllers/order.controller');
const auth = require('../middleware/auth.middleware');

test('upgraded ExcelJS round-trips the actual order attachment and patched archive parser', async t => {
  const order = new Order({items: [{product: {id: 'fixture', name: 'Труба & фитинг', price: 12.5}, quantity: 2}], total: 25,
    customerInfo: {name: 'Fixture', email: 'fixture@example.invalid', phone: '79990000000', city: 'Москва'}});
  t.mock.method(Order.prototype, 'save', async function() { return this; });
  let attachment;
  t.mock.method(nodemailer, 'createTransport', () => ({sendMail: async message => {
    attachment = message.attachments[0].content; return {};
  }, close() {}}));
  for (const key of ['SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASS','EMAIL_FROM','EMAIL_TO']) {
    const old = process.env[key]; process.env[key] = key === 'SMTP_PORT' ? '465' : 'fixture';
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  if (controller.deliverOrderNotification) await controller.deliverOrderNotification(order);
  else {
    const res = {status(code) {this.code = code; return this;}, json(body) {this.body = body; return this;}};
    await controller.createOrder({body: {items: [{id: 'fixture', name: 'Труба & фитинг', price: 12.5, quantity: 2}], total: 25,
      customerInfo: {...order.customerInfo.toObject(), privacyConsent: true}}}, res);
    assert.equal(res.code, 201);
    assert.equal(res.body.success, true);
  }
  assert.ok(attachment.length > 1000);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(attachment);
  const row = workbook.worksheets[0].getRow(2);
  assert.equal(row.getCell(3).value, 'Труба & фитинг');
  assert.equal(row.getCell(4).value, 2);
  assert.equal(Number(row.getCell(6).value), 12.5);
  assert.equal(Number(row.getCell(7).value), 25);
  // The application writes XLSX and does not expose a streaming import API.
  // Check patched unzipper's actual archive contents independently of ExcelJS's
  // streaming reader, which assumes a different ZIP entry order.
  const zip = await require('unzipper').Open.buffer(attachment);
  const sheet = zip.files.find(file => file.path === 'xl/worksheets/sheet1.xml');
  assert.ok(sheet);
  assert.match((await sheet.buffer()).toString(), /<worksheet/);
});

test('JWT middleware interoperates with valid and expired standard-library tokens', t => {
  const old = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'fixture-only-not-a-real-secret';
  t.after(() => { if (old === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = old; });
  const payload = {userId: 'fixture', roles: ['user']};
  for (const [expiresIn, expected] of [['1m', 200], [-1, 401]]) {
    const token = jwt.sign(payload, process.env.JWT_SECRET, {expiresIn});
    const req = {headers: {authorization: `Bearer ${token}`}};
    const res = {code: 200, status(code) {this.code = code; return this;}, json() {return this;}};
    let next = false;
    auth(req, res, () => {next = true;});
    assert.equal(res.code, expected);
    assert.equal(next, expected === 200);
    if (next) assert.equal(req.user.userId, 'fixture');
  }
});
