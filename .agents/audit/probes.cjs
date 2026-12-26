// Audit diagnostics, not acceptance tests: records current behavior on fixtures.
// Run from the repository root: node .agents/audit/probes.cjs
// Every database/SMTP operation used below is replaced before HTTP requests.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
process.env.DOTENV_CONFIG_QUIET = 'true';
const Product = require(path.join(root, 'models/product.model'));
const Order = require(path.join(root, 'models/order.model'));
const User = require(path.join(root, 'models/user.model'));
const mailer = require(path.join(root, 'node_modules/nodemailer'));
const evidence = { node: process.version, fixturesOnly: true, cases: {} };
let savedOrder, email, query, productCreates = 0;
Product.prototype.save = async function () { productCreates++; return this; };
Order.prototype.save = async function () { savedOrder = this.toObject(); return this; };
User.findOne = async value => { query = value; return null; };
Product.countDocuments = async () => 1;
Product.find = () => ({ skip(value) { query = { ...query, skip: value }; return this; },
  limit(value) { query = { ...query, limit: value }; return Promise.resolve([{externalId: 'fixture', name: 'Fixture', price: 10, quantity: 0}]); } });
for (const key of ['SMTP_HOST','SMTP_USER','SMTP_PASS','EMAIL_FROM','EMAIL_TO']) process.env[key] = 'fixture.invalid';
process.env.SMTP_PORT = '465';
mailer.createTransport = () => ({ sendMail: async value => { email = value; return { messageId: 'fixture' }; } });
async function run() {
  const server = require(path.join(root, 'app')).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(url, body) {
    const r = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    return { status: r.status, contentType: r.headers.get('content-type'), data };
  }
  try {
    const product = await request('/api/product', { externalId: 'fixture', name: 'Fixture', price: 10 });
    evidence.cases.unauthenticatedProductWrite = { status: product.status, saves: productCreates };
    const catalog = await request('/api/catalog/group?limit=abc');
    evidence.cases.invalidCatalogLimit = { status: catalog.status, totalPages: catalog.data?.totalPages, nonFiniteLimit: Number.isNaN(query.limit) };
    evidence.cases.nonStringSearch = await request('/api/search?q=fixture&q=other');
    await request('/api/auth/login', { email: 'not-an-email', password: '' });
    evidence.cases.loginValidation = { invalidEmailReachedQuery: query.email === 'not-an-email' };
    const customerInfo = { name: '<b>Fixture</b>', email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: 'false' };
    const order = await request('/api/orders', { items: [{ id: 'unknown', name: 'Fixture', price: 100, quantity: 1.5 }], total: 1, customerInfo });
    evidence.cases.order = { status: order.status, savedTotal: savedOrder?.total, savedPrice: savedOrder?.items[0].product.price,
      savedQuantity: savedOrder?.items[0].quantity, unknownProductAccepted: true, consentStored: Object.hasOwn(savedOrder?.customerInfo || {}, 'privacyConsent'),
      htmlNotEscaped: email?.html.includes('<b>Fixture</b>') };
    evidence.cases.nullOrderItem = await request('/api/orders', { items: [null], total: 1, customerInfo });
    evidence.cases.imageRoute = await request('/api/images/image/fixture.jpg');
  } finally { await new Promise(resolve => server.close(resolve)); }
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-audit-import-'));
  try {
    const test = fs.readFileSync(path.join(root, 'test/import.test.js'), 'utf8');
    const catalog = /const catalog=`([\s\S]*?)`;/.exec(test)[1];
    const offers = /const offers=`([\s\S]*?)`;/.exec(test)[1];
    fs.mkdirSync(path.join(fixture, 'data'));
    fs.mkdirSync(path.join(fixture, 'public/images'), {recursive:true});
    fs.writeFileSync(path.join(fixture, 'public/images/sample.jpg'), 'fixture');
    const invoke = (xml, offerXml) => {
      fs.writeFileSync(path.join(fixture, 'data/import.xml'), xml);
      fs.writeFileSync(path.join(fixture, 'data/offers.xml'), offerXml);
      const result = spawnSync(process.execPath, [path.join(root, 'seed-from-xml.js'), '--validate-only'], {
        cwd: fixture, encoding: 'utf8', env: { ...process.env, MONGO_URI: 'mongodb://127.0.0.1:1/unreachable' }, timeout: 10000,
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
    };
    evidence.cases.negativeImportQuantity = invoke(catalog, offers.replace('>2<', '>-1<'));
    const product = /<Товар>[\s\S]*?<\/Товар>/.exec(catalog)[0];
    evidence.cases.duplicateSlugAndMissingOffer = invoke(catalog.replace('</Товары>', product.replace('sku-1', 'sku-2') + '</Товары>'), offers);
    evidence.cases.singletonRequisite = invoke(catalog.replace(/<ЗначениеРеквизита><Наименование>Вес<\/Наименование>[\s\S]*?<\/ЗначениеРеквизита>/, ''), offers);
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
  fs.writeFileSync(path.join(__dirname, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log('Fixture audit evidence written to .agents/audit/evidence.json');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
