// Executed only by upload-infrastructure.mjs inside its disposable container.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {execFileSync} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const {request} = require('node:http');
const {createRequire} = require('node:module');
const requireApp = createRequire('/app/package.json');
const mongoose = requireApp('mongoose');
const sharp = requireApp('sharp');
const {Staff, StaffSession} = requireApp('./models/staff.model');
const {ProductCard, ImportJob} = requireApp('./models/catalog-storage.model');
const Asset = requireApp('./models/media-asset.model');
const {digestToken} = requireApp('./services/staff-session');
// Test-only session, confined to this randomly named database/network.
const headers = {origin: process.env.PUBLIC_URL, cookie: '__Secure-gelion-staff=' + 'a'.repeat(43), 'x-csrf-token': 'b'.repeat(43)};
const base = 'http://127.0.0.1:8080';
const form = (bytes, media = false) => {
  const body = new FormData();
  body.append('file', new Blob([bytes], {type: media ? 'image/png' : 'application/octet-stream'}), media ? 'image.png' : 'catalog.7z');
  if (media) body.append('productExternalId', 'ac21-fixture');
  return body;
};
const post = (url, body, actor = headers) => fetch(base + url, {method: 'POST', headers: actor, body});

async function seed() {
  const staff = await Staff.create({email: 'fixture@example.invalid', name: 'Fixture', password: 'unused-fixture-hash', role: 'staff'});
  await StaffSession.create({_id: digestToken('a'.repeat(43)), staffId: staff._id,
    sessionVersion: 1, csrfToken: headers['x-csrf-token'], expiresAt: new Date(Date.now() + 3600000)});
  const now = new Date();
  await ProductCard.create({externalId: 'ac21-fixture', slug: 'ac21-fixture', draft: {name: 'Fixture'},
    createdAt: now, updatedAt: now, createdBy: 'fixture', updatedBy: 'fixture'});
}

async function upload() {
  await fs.mkdir('/tmp/ac21/import_files', {recursive: true});
  for (const name of ['import.xml', 'offers.xml']) await fs.copyFile('/fixtures/' + name, '/tmp/ac21/' + name);
  await fs.writeFile('/tmp/ac21/import_files/photo.jpg', randomBytes(384 * 1024));
  execFileSync('/usr/bin/7z', ['a', '-t7z', '/tmp/fixture.7z', '.'], {cwd: '/tmp/ac21', stdio: 'pipe'});
  const archive = await fs.readFile('/tmp/fixture.7z');
  const png = await sharp(randomBytes(768 * 768 * 3), {raw: {width: 768, height: 768, channels: 3}}).png().toBuffer();
  assert.ok(archive.length > 256 * 1024 && png.length > 256 * 1024);
  for (const [url, bytes, media] of [['/api/admin/imports', archive, false], ['/api/admin/media', png, true]]) {
    for (const actor of [{}, {authorization: 'Bearer buyer-fixture'}]) {
      assert.equal((await post(url, form(bytes, media), actor)).status, 401);
    }
    assert.equal((await post(url, form(bytes, media), {...headers, 'x-csrf-token': 'wrong'})).status, 403);
    const response = await post(url, form(bytes, media));
    assert.equal(response.status, media ? 201 : 202, await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.doesNotMatch(await response.text(), /storageKey|archiveChecksum|\/var\/lib/);
  }
  for (const url of ['/api/orders', '/api/admin/imports/', '/api/admin/imports/id/cancel', '/api/admin/media/id/preview']) {
    assert.equal((await post(url, 'x'.repeat(300 * 1024))).status, 413, url);
  }
  // Nginx rejects a declared body above each maximum without receiving its bytes.
  for (const [url, length] of [['/api/admin/imports', 50 * 1024 ** 2 + 65537], ['/api/admin/media', 10 * 1024 ** 2 + 65537]]) {
    const status = await new Promise((resolve, reject) => {
      const req = request(base + url, {method: 'POST', headers: {'content-length': length}}, res => {
        res.resume(); resolve(res.statusCode); req.destroy();
      });
      req.on('error', reject); req.flushHeaders();
    });
    assert.equal(status, 413);
  }
  assert.equal(await ImportJob.countDocuments(), 1);
  assert.equal(await Asset.countDocuments(), 1);
  const asset = await Asset.findOne().lean();
  assert.equal((await fetch(base + '/api/media/' + asset._id)).status, 404);
  // Simulate the published snapshot; AC-12 owns its HTTP operation.
  await ProductCard.updateOne({externalId: 'ac21-fixture'}, {$set: {published: {revision: 1,
    content: {name: 'Fixture', gallery: [{assetId: asset._id, alt: 'Fixture'}]}, publishedAt: new Date(), publishedBy: 'fixture'}}});
  await persisted();
}

async function persisted() {
  const job = await ImportJob.findOne().lean();
  const asset = await Asset.findOne().lean();
  assert.equal(job.state, 'uploaded');
  assert.equal((await fs.stat(`/var/lib/gelion/uploads/${job.storageKey}/archive.7z`)).size, job.archiveBytes);
  assert.equal((await fs.stat(`/var/lib/gelion/media/${asset.storageKey}`)).size, asset.bytes);
  const publicMedia = await fetch(base + '/api/media/' + asset._id);
  assert.equal(publicMedia.status, 200);
  assert.equal((await publicMedia.arrayBuffer()).byteLength, asset.bytes);
  assert.equal((await fetch(base + `/api/admin/media/${asset._id}/preview`)).status, 401);
  assert.equal((await fetch(base + `/api/admin/media/${asset._id}/preview`, {headers})).status, 200);
  assert.equal(await (await fetch(base + '/images/ac21.txt')).text(), 'legacy-fixture');
  for (const url of [`/images/${job.storageKey}/archive.7z`, `/uploads/${job.storageKey}/archive.7z`,
    `/api/media/${asset._id}/receipt.json`, `/api/media/${asset._id}/image`]) {
    assert.ok(!(await fetch(base + url)).ok, url);
  }
  console.log('Fixture checks passed');
}

async function processed() {
  for (let attempt = 0; attempt < 60; attempt++) {
    const job = await ImportJob.findOne().lean();
    if (job.state === 'ready') {
      assert.equal(job.errorCode, null);
      return;
    }
    assert.ok(['uploaded', 'validating'].includes(job.state), JSON.stringify({state: job.state, code: job.errorCode}));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Enabled worker did not prepare the persisted archive');
}

(async () => {
  assert.ok(process.env.MONGO_URI.endsWith('/ac21_fixture'));
  await mongoose.connect(process.env.MONGO_URI);
  const operation = {seed, upload, persisted, processed}[process.argv[2]];
  assert.ok(operation);
  await operation();
})().catch(error => {console.error(error); process.exitCode = 1;}).finally(() => mongoose.disconnect());
