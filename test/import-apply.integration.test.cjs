const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const {randomUUID, createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const {ImportJob, ImportLease, CatalogState, ProductErp, ProductCard, ImportReportItem} =
  require('../models/catalog-storage.model');
const {applyImport} = require('../services/import-apply');
const {saveImportReport, reviewImport} = require('../services/import-report');
const {prepareCatalogStorage, ensureProductCard} = require('../services/catalog-storage');
const {runImportOnce} = require('../services/import-worker');
const {cancelImport} = require('../services/import-jobs');
const {reconcileCatalogInvalidation, getCatalogFreshness} = require('../services/catalog-invalidation');

const row = (externalId, price = 10) => ({externalId, sourceName: `ERP ${externalId}`, article: null,
  price, priceTypeId: 'retail', currency: 'RUB', quantity: 0, unit: 'шт', unitCode: '796', groupId: null});

test('ERP apply and fault recovery on isolated standalone Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ac09-mongo-'));
  const dbpath = path.join(temp, 'db');
  await fs.mkdir(dbpath);
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', dbpath, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('ac09-mongo-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(`mongodb://127.0.0.1:${port}/apply_test`, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  await prepareCatalogStorage();
  const limits = {root: temp, archiveBytes: 1024};
  const reset = async () => {
    for (const model of [ImportJob, ImportLease, CatalogState, ProductErp, ProductCard, ImportReportItem]) {
      await model.deleteMany({});
    }
    await CatalogState.create({catalogVersion: 'initial'});
  };
  const ready = async (rows, actor = 'staff') => {
    const id = randomUUID(), archive = Buffer.from(`fixture archive ${id}`);
    await fs.mkdir(path.join(temp, id));
    await fs.writeFile(path.join(temp, id, 'archive.7z'), archive);
    const archiveChecksum = createHash('sha256').update(archive).digest('hex');
    const report = await saveImportReport({rows, issues: [], archiveChecksum}, {signal: new AbortController().signal});
    const now = new Date();
    await ImportJob.create({_id: id, state: 'ready', createdAt: now, updatedAt: now, createdBy: actor,
      storageKey: id, archiveChecksum, priceTypeId: 'retail', ...report});
    const reviewed = await reviewImport(id, {reportVersion: report.reportVersion}, actor);
    return {id, body: {reportVersion: report.reportVersion, reviewId: reviewed.reviewId}, actor};
  };
  const apply = (job, options = {}) => applyImport(job.id, job.body, job.actor, {limits, ...options});
  const state = () => CatalogState.findById('catalog').lean();
  const jobState = id => ImportJob.findById(id).lean();
  const expire = async id => {
    await ImportJob.updateOne({_id: id}, {$set: {leaseUntil: new Date(0)}});
    await ImportLease.updateOne({_id: 'import-worker'}, {$set: {until: new Date(0)}});
    await CatalogState.updateOne({_id: 'catalog'}, {$set: {applyUntil: new Date(0)}});
  };

  await t.test('AC-20 retries invalidation without replaying apply, including superseded jobs and CAS races', async () => {
    await reset();
    const first = await ready([row('freshness')]);
    const applied = await apply(first);
    const committed = await state();
    const history = (await jobState(first.id)).history;
    assert.equal(applied.job.result.invalidation, 'pending');
    await assert.rejects(reconcileCatalogInvalidation({beforeAcknowledge: async () => {
      throw new Error('injected invalidation failure');
    }}), /injected/);
    assert.equal((await getCatalogFreshness()).pending.erp, 1);
    const second = await ready([row('freshness', 20)]);
    let newer;
    await reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'erp') newer = await apply(second);
    }});
    const switched = await state();
    assert.notEqual(switched.catalogVersion, committed.catalogVersion);
    assert.equal(switched.invalidation, 'pending');
    assert.equal(newer.job.result.invalidation, 'pending');
    await reconcileCatalogInvalidation();
    assert.equal((await getCatalogFreshness()).invalidation, 'complete');
    assert.equal((await state()).activeImportId, switched.activeImportId);
    assert.equal((await state()).catalogVersion, switched.catalogVersion);
    assert.deepEqual((await jobState(first.id)).history, history);
    const replay = await apply(first);
    assert.equal(replay.status, 200);
    assert.equal(replay.job.result.invalidation, 'complete');
    assert.equal(replay.job.result.activeImportId, committed.activeImportId);
  });

  await t.test('staff HTTP apply returns a private bounded result and replays with 200', async st => {
    await reset();
    const {Staff, StaffSession} = require('../models/staff.model');
    const {digestToken} = require('../services/staff-session');
    const app = require('../app');
    const token = 'a'.repeat(43), csrf = 'b'.repeat(43);
    const actor = '000000000000000000000010';
    const previous = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL,
      IMPORT_UPLOAD_ROOT: process.env.IMPORT_UPLOAD_ROOT, IMPORT_7Z_PATH: process.env.IMPORT_7Z_PATH};
    Object.assign(process.env, {NODE_ENV: 'test', PUBLIC_URL: 'http://shop.example.test',
      IMPORT_UPLOAD_ROOT: temp, IMPORT_7Z_PATH: process.env.TEST_7Z_PATH || path.join(temp, '7z.exe')});
    st.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    st.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ?
      {staffId: actor, expiresAt: new Date(Date.now() + 60000), sessionVersion: 1, csrfToken: csrf} : null}));
    st.mock.method(Staff, 'findById', () => ({lean: async () => ({_id: actor, role: 'staff', active: true, sessionVersion: 1})}));
    const first = await ready([row('http')], actor);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    st.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/api/admin/imports/${first.id}/apply`;
    for (const status of [202, 200]) {
      const response = await fetch(url, {method: 'POST', headers: {
        origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf,
        'content-type': 'application/json',
      }, body: JSON.stringify(first.body)});
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const result = await response.json();
      assert.equal(result.contractVersion, 1); assert.equal(result.job.state, 'applied');
      assert.doesNotMatch(JSON.stringify(result), /archiveChecksum|storageKey|leaseOwner|applyFence/);
    }
  });

  await t.test('two imports and disappearance/return preserve content, IDs, URL and old snapshots', async () => {
    await reset();
    const card = await ensureProductCard({externalId: 'existing', sourceName: 'Original', actor: 'editor'});
    const content = {name: 'Manual', description: 'Kept', categoryId: 'manual-category',
      attributes: [{definitionId: 'text', type: 'text', value: 'manual'}], gallery: [{assetId: 'manual-image', alt: 'Photo'}]};
    await ProductCard.updateOne({_id: card._id}, {$set: {draft: content,
      published: {revision: 2, content, publishedAt: new Date(), publishedBy: 'editor'}, revision: 2}});
    const before = await ProductCard.findById(card._id).lean();
    const first = await ready([row('existing', 0), row('new')]);
    const applied = await apply(first);
    assert.equal(applied.status, 202); assert.equal(applied.job.state, 'applied');
    assert.equal(applied.job.result.invalidation, 'pending');
    assert.equal(applied.job.result.catalogVersion, (await state()).catalogVersion);
    const firstImport = (await state()).activeImportId;
    assert.equal((await ProductErp.findOne({importId: firstImport, externalId: 'existing'})).price, 0);
    assert.deepEqual(await ProductCard.findById(card._id).lean(), before);
    const created = await ProductCard.findOne({externalId: 'new'}).lean();
    assert.equal(created.published, null); assert.equal(created.draft.categoryId, null);
    assert.equal(created.revision, 1);
    const second = await ready([row('new', 20)]);
    await apply(second);
    assert.equal((await state()).previousImportId, firstImport);
    assert.equal(await ProductErp.countDocuments({importId: (await state()).activeImportId, externalId: 'existing'}), 0);
    assert.deepEqual(await ProductCard.findById(card._id).lean(), before);
    const third = await ready([row('existing', 30), row('new', 40)]);
    await apply(third);
    assert.deepEqual(await ProductCard.findById(card._id).lean(), before);
    assert.deepEqual(await ProductCard.findById(created._id).lean(), created);
    assert.equal(await ProductErp.countDocuments({importId: firstImport}), 2);
    await fs.unlink(path.join(temp, first.id, 'archive.7z'));
    const pointer = await state();
    const replay = await apply(first);
    assert.equal(replay.status, 200); assert.deepEqual(replay.job.result, applied.job.result);
    assert.deepEqual(await state(), pointer);
    await assert.rejects(apply({...first, actor: 'other'}), {code: 'INVALID_STATE'});
  });

  await t.test('double click returns applying; another job is busy then stale; active ERP stays pinned', async () => {
    await reset();
    const first = await ready([row('one')]), second = await ready([row('two')]);
    let entered, release;
    const started = new Promise(resolve => {entered = resolve;});
    const hold = new Promise(resolve => {release = resolve;});
    const pending = apply(first, {checkpoint: async phase => {if (phase === 'beforeSwitch') {entered(); await hold;}}});
    await started;
    assert.equal((await apply(first)).job.state, 'applying');
    await assert.rejects(apply(second), {code: 'IMPORT_BUSY'});
    assert.equal((await state()).activeImportId, null);
    assert.equal((await ProductCard.findOne({externalId: 'one'})).published, null);
    await assert.rejects(cancelImport(first.id, {revision: (await jobState(first.id)).revision}, 'staff'), {code: 'INVALID_STATE'});
    release(); await pending;
    await assert.rejects(apply(second), {code: 'REPORT_STALE'});
    assert.equal((await jobState(second.id)).state, 'ready');
    assert.equal((await apply(first)).status, 200);
  });

  await t.test('injected failures while writing ERP and just before switch never change the active snapshot', async () => {
    for (const phase of ['erpBatch', 'beforeSwitch']) {
      await reset();
      await apply(await ready([row('active')]));
      const before = await state();
      const failed = await ready([row(`new-${phase}`)]);
      await assert.rejects(apply(failed, {checkpoint: async point => {if (point === phase) throw new Error('injected');}}), /injected/);
      assert.equal((await state()).activeImportId, before.activeImportId);
      assert.equal((await state()).catalogVersion, before.catalogVersion);
      assert.equal((await jobState(failed.id)).state, 'failed');
      assert.equal(await ProductErp.countDocuments({importId: before.activeImportId}), 1);
      if (phase === 'beforeSwitch') assert.equal((await ProductCard.findOne({externalId: `new-${phase}`})).published, null);
    }
  });

  await t.test('restart after switch restores the result before the next switch, preserving replay history', async () => {
    await reset();
    const first = await ready([row('one')]);
    await assert.rejects(apply(first, {checkpoint: async phase => {if (phase === 'afterSwitch') throw new Error('crash');}}), /crash/);
    const committed = await state();
    assert.equal((await jobState(first.id)).state, 'applying');
    await expire(first.id);
    const second = await ready([row('two')]);
    await apply(second);
    assert.equal((await jobState(first.id)).state, 'applied');
    const replay = await apply(first);
    assert.equal(replay.status, 200);
    assert.equal(replay.job.result.activeImportId, committed.activeImportId);
    assert.equal(replay.job.result.catalogVersion, committed.catalogVersion);
    assert.equal((await state()).activeJobId, second.id);
  });

  await t.test('an ambiguous database response after switch is reconciled, including with worker disabled', async () => {
    await reset();
    const first = await ready([row('ambiguous')]);
    const update = CatalogState.findOneAndUpdate.bind(CatalogState);
    const mock = t.mock.method(CatalogState, 'findOneAndUpdate', (...args) => ({lean: async () => {
      await update(...args).lean(); throw new Error('connection lost after write');
    }}));
    await assert.rejects(apply(first), /connection lost/);
    mock.mock.restore();
    const committed = await state();
    await expire(first.id);
    const recovered = await apply(first);
    assert.equal(recovered.status, 200); assert.equal(recovered.job.state, 'applied');
    assert.equal(recovered.job.result.activeImportId, committed.activeImportId);
    assert.equal((await state()).catalogVersion, committed.catalogVersion);
  });

  await t.test('recovery fences a paused old executor before marking unswitched applying failed', async () => {
    await reset();
    const first = await ready([row('paused')]);
    let entered, release;
    const started = new Promise(resolve => {entered = resolve;});
    const hold = new Promise(resolve => {release = resolve;});
    const pending = apply(first, {checkpoint: async phase => {if (phase === 'beforeSwitch') {entered(); await hold;}}});
    await started;
    await expire(first.id);
    assert.equal(await runImportOnce(), true);
    assert.equal((await jobState(first.id)).state, 'failed');
    const rejected = assert.rejects(pending, {code: 'REPORT_STALE'});
    release(); await rejected;
    assert.equal((await state()).activeImportId, null);
    assert.equal((await jobState(first.id)).errorCode, 'IMPORT_APPLY_INTERRUPTED');
  });

  await t.test('heartbeat covers slow apply and prevents a second executor from recovering it', async () => {
    await reset();
    const first = await ready([row('heartbeat')]);
    await apply(first, {leaseMs: 600, checkpoint: async phase => {
      if (phase !== 'beforeSwitch') return;
      await new Promise(resolve => setTimeout(resolve, 800));
      assert.equal(await runImportOnce(), false);
    }});
    assert.equal((await jobState(first.id)).state, 'applied');
  });

  await t.test('a killed apply process recovers safely both before and after switch', async () => {
    for (const phase of ['beforeSwitch', 'afterSwitch']) {
      await reset();
      const first = await ready([row(`killed-${phase}`)]);
      const script = `
        const mongoose = require('mongoose');
        const {applyImport} = require('./services/import-apply');
        (async () => {
          await mongoose.connect(process.argv[1]);
          await applyImport(process.argv[2], JSON.parse(process.argv[3]), 'staff', {
            limits: {root: process.argv[4], archiveBytes: 1024}, checkpoint: async phase => {
              if (phase === process.argv[5]) { console.log('CHECKPOINT'); await new Promise(() => {}); }
            },
          });
        })().catch(() => process.exit(1));
      `;
      const child = spawn(process.execPath, ['-e', script, `mongodb://127.0.0.1:${port}/apply_test`,
        first.id, JSON.stringify(first.body), temp, phase], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
      t.after(() => {if (child.exitCode === null) child.kill();});
      const exited = once(child, 'exit');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child checkpoint timeout')), 10000);
        child.stdout.on('data', chunk => {if (chunk.toString().includes('CHECKPOINT')) {clearTimeout(timer); resolve();}});
        child.once('error', error => {clearTimeout(timer); reject(error);});
        child.once('exit', () => {clearTimeout(timer); reject(new Error('child exited before checkpoint'));});
      });
      child.kill('SIGKILL'); await exited;
      const committed = await state();
      assert.equal((await jobState(first.id)).state, 'applying');
      await expire(first.id);
      await runImportOnce();
      const recovered = await jobState(first.id);
      assert.equal(recovered.state, phase === 'afterSwitch' ? 'applied' : 'failed');
      assert.equal((await state()).activeImportId, committed.activeImportId);
      if (phase === 'afterSwitch') assert.equal((await apply(first)).job.result.activeImportId, committed.activeImportId);
    }
  });

  await t.test('checksum, damaged prepared rows and missing unique index block before ERP writes', async () => {
    for (const damage of ['checksum', 'count', 'row', 'index']) {
      await reset();
      const first = await ready([row(`damage-${damage}`)]);
      if (damage === 'checksum') await fs.writeFile(path.join(temp, first.id, 'archive.7z'), 'changed');
      if (damage === 'count') await ImportJob.updateOne({_id: first.id}, {$set: {'report.preparedCount': 2}});
      if (damage === 'row') await ImportReportItem.updateOne({reportVersion: first.body.reportVersion}, {$set: {'row.price': -1}});
      if (damage === 'index') await ProductErp.collection.dropIndex('importId_1_externalId_1');
      await assert.rejects(apply(first));
      assert.equal((await jobState(first.id)).state, 'ready');
      assert.equal((await state()).activeImportId, null);
      assert.equal(await ProductErp.countDocuments({}), 0);
      if (damage === 'index') await ProductErp.createIndexes();
    }
  });
});
