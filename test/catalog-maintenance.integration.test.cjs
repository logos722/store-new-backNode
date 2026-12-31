const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const mongoose = require('mongoose');
const {createManifest, verifyReferences, cleanupCatalog, diagnoseImports} = require('../services/catalog-maintenance');

test('offline maintenance preserves pinned catalog, jobs, draft/published media and verifies restored bytes', {
  skip: !process.env.MONGOD_BINARY, timeout: 60000,
}, async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ac22-'));
  await fs.mkdir(path.join(temporary, 'mongo'));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', path.join(temporary, 'mongo'), '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temporary, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await fs.rm(temporary, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(`mongodb://127.0.0.1:${port}/maintenance_test`, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const db = mongoose.connection.db;
  const roots = Object.fromEntries(['images', 'xml', 'uploads', 'media'].map(name => [name, path.join(temporary, name)]));
  for (const root of Object.values(roots)) await fs.mkdir(root);
  const old = new Date(Date.now() - 90 * 86400000);
  const fresh = new Date();
  const directory = async (root, id, age = old) => {
    const target = path.join(root, id);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, root === roots.media ? 'image' : 'archive.7z'), 'fixture');
    for (const file of await fs.readdir(target)) await fs.utimes(path.join(target, file), age, age);
    await fs.utimes(target, age, age);
  };
  const ids = Object.fromEntries(['draft', 'published', 'orphan', 'young', 'missing', 'failed', 'ready', 'orphanUpload', 'recentUpload']
    .map(name => [name, randomUUID()]));
  for (const name of ['draft', 'published', 'orphan', 'young']) await directory(roots.media, ids[name], name === 'young' ? fresh : old);
  for (const name of ['failed', 'ready', 'orphanUpload', 'recentUpload']) await directory(roots.uploads, ids[name], name === 'recentUpload' ? fresh : old);
  await fs.writeFile(path.join(roots.images, 'legacy.jpg'), 'legacy');
  await fs.writeFile(path.join(roots.xml, 'import.xml'), 'xml');
  await db.collection('catalog_state').insertOne({_id: 'catalog', activeImportId: 'active', previousImportId: 'previous', activeJobId: 'active-job'});
  await db.collection('catalog_references').insertOne({_id: 'catalog', categories: [{id: 'category'}], definitions: [{id: 'attribute'}]});
  await db.collection('products').insertOne({externalId: 'card', schemaVersion: 2,
    draft: {categoryId: 'category', attributes: [{definitionId: 'attribute'}], gallery: [{assetId: ids.draft}]},
    published: {content: {categoryId: 'category', gallery: [{assetId: ids.published}]}},
  });
  await db.collection('media_assets').insertMany(['draft', 'published', 'orphan', 'young', 'missing'].map(name => ({
    _id: ids[name], storageKey: `${ids[name]}/image`, productExternalId: 'card', createdAt: name === 'young' ? fresh : old,
  })));
  await db.collection('import_jobs').insertMany([
    {_id: 'ready', state: 'ready', storageKey: ids.ready, updatedAt: old, baseImportId: 'job-base', reportVersion: 'kept-report'},
    {_id: 'failed', state: 'failed', storageKey: ids.failed, updatedAt: old},
    {_id: 'applying', state: 'applying', updatedAt: old, baseImportId: 'in-flight', leaseUntil: old},
    {_id: 'active-job', state: 'applied', updatedAt: old, result: {activeImportId: 'active'}},
  ]);
  for (const [index, importId] of ['active', 'previous', 'job-base', 'in-flight', 'orphan-snapshot'].entries()) {
    const id = new mongoose.mongo.ObjectId(Math.floor(old.getTime() / 1000).toString(16).padStart(8, '0') + index.toString(16).padStart(16, '0'));
    await db.collection('product_erp').insertOne({_id: id, importId, externalId: 'card'});
  }
  await db.collection('import_report_items').insertMany([
    {_id: 'a', reportVersion: 'kept-report', createdAt: old},
    {_id: 'b', reportVersion: 'orphan-report', createdAt: old},
    {_id: 'c', reportVersion: 'undated-report'},
    {_id: 'd', reportVersion: 'young-report', createdAt: fresh},
  ]);
  const expected = {snapshots: 1, reports: 1, uploads: 2, media: 1, assets: 2};
  assert.deepEqual(await cleanupCatalog(db, roots), expected);
  assert.ok(await db.collection('product_erp').findOne({importId: 'orphan-snapshot'}), 'dry run must not write');
  assert.deepEqual(await diagnoseImports(db), {failed: 1, expired: 1, stale: 1});
  assert.deepEqual(await cleanupCatalog(db, roots, {execute: true}), expected);
  assert.deepEqual(await cleanupCatalog(db, roots, {execute: true}), {snapshots: 0, reports: 0, uploads: 0, media: 0, assets: 0});
  assert.equal(await db.collection('import_jobs').countDocuments(), 4, 'diagnostics and replay metadata survive');
  assert.equal(await db.collection('products').countDocuments(), 1);
  assert.equal(await db.collection('product_erp').countDocuments(), 4);
  await verifyReferences(db, roots);
  for (const [root, names] of [[roots.media, ['draft', 'published', 'young']], [roots.uploads, ['ready', 'recentUpload']]]) {
    for (const name of names) await fs.access(path.join(root, ids[name]));
  }
  const manifest = await createManifest(db, roots);
  assert.deepEqual(await createManifest(db, roots), manifest);
  const alias = path.join(temporary, 'upload-alias');
  await fs.symlink(roots.uploads, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanupCatalog(db, {...roots, uploads: alias}, {execute: true}), {code: 'UNSAFE_STORAGE'});
  await fs.writeFile(path.join(roots.images, 'legacy.jpg'), 'tampered');
  assert.notDeepEqual(await createManifest(db, roots), manifest, 'same counts cannot hide changed file bytes');
  await fs.writeFile(path.join(roots.images, 'legacy.jpg'), 'legacy');
  await db.collection('product_erp').updateOne({importId: 'active'}, {$set: {price: 99}});
  assert.notDeepEqual(await createManifest(db, roots), manifest, 'same counts cannot hide changed ERP data');
  await fs.rm(path.join(roots.media, ids.draft, 'image'));
  await assert.rejects(verifyReferences(db, roots), {code: 'MISSING_MEDIA_FILE'});
});
