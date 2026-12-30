const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {once} = require('node:events');
const {createServer} = require('node:net');
const mongoose = require('mongoose');
const sharp = require('sharp');
sharp.cache(false);
sharp.cache(false);
const Asset = require('../models/media-asset.model');
const {ProductCard, CatalogState} = require('../models/catalog-storage.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const {saveProductDraft} = require('../services/catalog-storage');
const {createMediaReader} = require('../services/catalog-media-reader');
const {MAX_BYTES, mediaRoot, validateGallery} = require('../services/media');
const app = require('../app');

test('media configuration rejects public/checkout/relative storage', () => {
  const previous = process.env.MEDIA_ROOT;
  try {
    for (const root of ['', 'relative', path.resolve('public/images'), path.resolve('.tools/media')]) {
      process.env.MEDIA_ROOT = root;
      assert.throws(mediaRoot, {code: 'STORAGE_UNAVAILABLE'});
    }
  } finally {
    if (previous === undefined) delete process.env.MEDIA_ROOT; else process.env.MEDIA_ROOT = previous;
  }
});

test('AC-11 real media decode, HTTP isolation, gallery ownership and persistence', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gelion-media-'));
  const dbpath = path.join(temp, 'db');
  await fs.mkdir(dbpath);
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', dbpath, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(temp).startsWith('gelion-media-'));
    await fs.rm(temp, {recursive: true, force: true});
  });
  const uri = `mongodb://127.0.0.1:${port}/media_test`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const previous = Object.fromEntries(['MEDIA_ROOT', 'PUBLIC_URL', 'NODE_ENV'].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.MEDIA_ROOT = path.join(temp, 'assets');
  process.env.PUBLIC_URL = 'http://shop.example.test';
  process.env.NODE_ENV = 'test';
  const token = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
    {staffId: staff._id, expiresAt: new Date(Date.now() + 600000), sessionVersion: 1, csrfToken: csrf} : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf};
  const form = (bytes, mime = 'image/png', owner = 'p') => {
    const body = new FormData();
    body.append('file', new Blob([bytes], {type: mime}), '../../client.png');
    body.append('productExternalId', owner);
    return body;
  };
  const post = (body, extra = {}) => fetch(base + '/api/admin/media', {method: 'POST', headers, body, ...extra});
  const png = await sharp({create: {width: 12, height: 8, channels: 3, background: '#ff0000'}}).png().toBuffer();
  for (const actor of [{}, {authorization: 'Bearer buyer-token'}]) {
    assert.equal((await post(form(png), {headers: actor})).status, 401);
    assert.equal((await fetch(base + '/api/admin/media/unknown/preview', {headers: actor})).status, 401);
  }
  assert.equal((await post(form(png), {headers: {...headers, 'x-csrf-token': 'wrong'}})).status, 403);
  assert.equal(await fs.stat(process.env.MEDIA_ROOT).catch(() => null), null);
  assert.equal((await post(form(png))).status, 404);
  const now = new Date();
  await CatalogState.create({catalogVersion: 'initial'});
  for (const id of ['p', 'other']) await ProductCard.create({externalId: id, slug: id,
    draft: {name: id}, createdAt: now, updatedAt: now, createdBy: 'fixture', updatedBy: 'fixture'});
  await t.test('rejects spoofing, corrupt pixels, dimensions, pixels, bytes and multipart extras', async () => {
    for (const [bytes, mime] of [[png, 'image/jpeg'], [png.subarray(0, 40), 'image/png'],
      [Buffer.from('<svg/>'), 'image/png'],
      [await sharp({create: {width: 8001, height: 1, channels: 3, background: 'red'}}).png().toBuffer(), 'image/png'],
      [await sharp({create: {width: 4001, height: 4000, channels: 3, background: 'red'}}).png().toBuffer(), 'image/png']]) {
      const response = await post(form(bytes, mime));
      assert.equal(response.status, 415, await response.text());
    }
    assert.equal((await post(form(Buffer.alloc(MAX_BYTES + 1)))).status, 413);
    const extra = form(png); extra.append('createdBy', 'injected');
    assert.equal((await post(extra)).status, 400);
    const repeated = form(png); repeated.append('productExternalId', 'other');
    assert.equal((await post(repeated)).status, 400);
    assert.equal(await Asset.countDocuments(), 0);
    assert.deepEqual(await fs.readdir(process.env.MEDIA_ROOT), []);
  });
  const assets = [];
  await t.test('valid JPEG/PNG/WebP creates private file before metadata, never edits gallery', async () => {
    for (const format of ['png', 'jpeg', 'webp']) {
      const bytes = await sharp(png).withMetadata({exif: {IFD0: {Artist: 'PRIVATE AUTHOR'}}}).toFormat(format).toBuffer();
      const response = await post(form(bytes, `image/${format}`));
      assert.equal(response.status, 201, await response.clone().text());
      const {asset} = await response.json();
      assert.equal(asset.productExternalId, 'p');
      assert.equal(asset.createdBy, staff._id);
      assert.equal(asset.width, 12); assert.equal(asset.height, 8);
      assert.equal(asset.storageKey, undefined);
      assets.push(asset);
      const record = await Asset.findById(asset.id).lean();
      const file = path.join(process.env.MEDIA_ROOT, record.storageKey);
      assert.equal((await fs.stat(file)).size, record.bytes);
      assert.equal((await sharp(file).metadata()).exif, undefined);
      assert.equal((await fetch(base + `/api/media/${asset.id}`)).status, 404);
      const preview = await fetch(base + asset.previewUrl, {headers});
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get('cache-control'), 'private, no-store');
      assert.equal(preview.headers.get('content-type'), `image/${format}`);
      assert.equal((await fetch(base + asset.previewUrl)).status, 401);
    }
    assert.deepEqual((await ProductCard.findOne({externalId: 'p'})).draft.gallery.toObject(), []);
  });
  await t.test('draft reorder/main stays private; published selection drives actual adapter/delivery', async () => {
    const gallery = assets.slice(0, 2).map(asset => ({assetId: asset.id, alt: 'Photo'}));
    await assert.rejects(validateGallery('other', gallery), {code: 'VALIDATION_FAILED'});
    await assert.rejects(saveProductDraft({externalId: 'other', revision: 1, draft: {gallery}, actor: 'staff'}),
      {code: 'VALIDATION_FAILED'});
    let card = await saveProductDraft({externalId: 'p', revision: 1, draft: {gallery}, actor: 'staff'});
    assert.equal(card.published, null);
    // AC-12 owns the HTTP publish operation; fixture installs its committed snapshot.
    await ProductCard.updateOne({externalId: 'p'}, {$set: {published: {
      revision: 2, content: card.draft, publishedAt: now, publishedBy: 'fixture',
    }}});
    card = await saveProductDraft({externalId: 'p', revision: 2,
      draft: {gallery: [...gallery].reverse()}, actor: 'staff'});
    assert.deepEqual(card.published.content.gallery.map(item => item.assetId), gallery.map(item => item.assetId));
    const {stages} = await createMediaReader().pin();
    let [resolved] = await ProductCard.aggregate([{$match: {externalId: 'p'}}, ...stages]);
    assert.deepEqual(resolved.gallery.map(item => item.id), gallery.map(item => item.assetId));
    assert.ok(resolved.gallery[0].url.endsWith('/api/media/' + assets[0].id));
    assert.equal((await fetch(base + `/api/media/${assets[0].id}`)).status, 200);
    assert.equal((await fetch(base + `/api/media/${assets[2].id}`)).status, 404);
    await Asset.updateOne({_id: assets[0].id}, {$set: {productExternalId: 'other'}}, {overwriteImmutable: true});
    [resolved] = await ProductCard.aggregate([{$match: {externalId: 'p'}}, ...stages]);
    assert.equal(resolved.gallery, null);
    assert.equal((await fetch(base + `/api/media/${assets[0].id}`)).status, 404);
    await Asset.collection.updateOne({_id: assets[0].id}, {$set: {productExternalId: 'p'}});
  });
  await t.test('fresh DB connection still resolves private and public persisted files', async () => {
    await mongoose.disconnect();
    await mongoose.connect(uri);
    assert.equal((await fetch(base + `/api/media/${assets[0].id}`)).status, 200);
    assert.equal((await fetch(base + assets[2].previewUrl, {headers})).status, 200);
    assert.equal((await fetch(base + `/api/media/${assets[2].id}`)).status, 404);
    // Fresh OS process has no upload/session/service memory from this app.
    const script = `
      const mongoose = require('mongoose');
      const fs = require('node:fs/promises');
      const {resolveAsset} = require('./services/media');
      (async () => {
        await mongoose.connect(process.argv[1]);
        const {file, asset} = await resolveAsset(process.argv[2], true);
        const bytes = await fs.readFile(file);
        process.stdout.write(JSON.stringify({bytes: bytes.length, expected: asset.bytes}));
      })().catch(() => {process.exitCode = 1;}).finally(() => mongoose.disconnect());
    `;
    const {stdout} = await promisify(execFile)(process.execPath, ['-e', script, uri, assets[0].id],
      {cwd: path.resolve(__dirname, '..'), timeout: 10000, windowsHide: true});
    const persisted = JSON.parse(stdout);
    assert.equal(persisted.bytes, persisted.expected);
  });
  await t.test('ambiguous insert retains file and receipt; client receives no disk metadata', async () => {
    const original = Asset.create.bind(Asset);
    const mock = t.mock.method(Asset, 'create', async record => {
      await original(record);
      throw new Error('PRIVATE database path');
    });
    try {
      const response = await post(form(png));
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /PRIVATE|storageKey/);
      const records = await Asset.find().lean();
      assert.equal(records.length, 4);
      for (const record of records) {
        assert.ok((await fs.stat(path.join(process.env.MEDIA_ROOT, record.storageKey))).size);
        assert.ok(await fs.stat(path.join(process.env.MEDIA_ROOT, record._id, 'receipt.json')));
      }
    } finally {mock.mock.restore();}
  });
});
