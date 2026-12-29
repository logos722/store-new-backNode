const { test } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const Order = require('../models/order.model');
const { sendOrderEmail } = require('../services/order-email');

test('all customer/product HTML stays text while plain text and XLSX preserve values', async t => {
  const hostile = `<a href="https://fixture.invalid/?a=1&b=2">'Текст' & <b>товар</b></a>`;
  const escaped = '&lt;a href=&quot;https://fixture.invalid/?a=1&amp;b=2&quot;&gt;&#39;Текст&#39; &amp; &lt;b&gt;товар&lt;/b&gt;&lt;/a&gt;';
  const customerInfo = Object.fromEntries(
    ['name', 'phone', 'email', 'city', 'comment'].map(key => [key, hostile]),
  );
  const order = new Order({
    items: [{ product: { id: 'fixture', name: hostile, price: 12.5, unit: 'шт' }, quantity: 2, lineTotal: 25, availability: 'available' }],
    total: 25,
    customerInfo,
  });
  for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'EMAIL_TO']) {
    const previous = process.env[key];
    process.env[key] = key === 'SMTP_PORT' ? '465' : 'fixture';
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  let message;
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async value => {
      message = value;
      return { accepted: ['fixture'] };
    },
    close() {},
  }));
  await sendOrderEmail(order);
  assert.equal((message.html.match(/<[^>]*>/g) || []).join(''), '<pre></pre>');
  assert.equal(message.html.split(escaped).length - 1, 6);
  assert.ok(!message.html.includes(hostile));
  for (const key of Object.keys(customerInfo)) {
    assert.ok(message.text.includes(`${key}: ${hostile}`));
  }
  assert.ok(message.text.includes(hostile));
  assert.ok(!message.text.includes('&lt;'));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(message.attachments[0].content);
  const values = [];
  workbook.worksheets[0].eachRow(row => row.eachCell(cell => values.push(cell.value)));
  assert.ok(values.filter(value => value === hostile).length >= 6);
  assert.ok(!values.some(value => typeof value === 'string' && value.includes('&lt;')));
});
