const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const {ImportJob, ImportLease, CatalogState, ProductErp, ProductCard, ImportReportItem} = require('../models/catalog-storage.model');
const {getImportReport, reviewImport, recalculateImport, assertReviewedReport} = require('../services/import-report');
const {runImportOnce} = require('../services/import-worker');
const {cancelImport, getImport, listImports} = require('../services/import-jobs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const valid = {products: 0, errorCount: 0, warningCount: 0, rows: [], issues: []};

test('durable import lifecycle on isolated standalone Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 60000,
}, async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ac07-mongo-'));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('ac07-mongo-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    try { await mongoose.connect(`mongodb://127.0.0.1:${port}/imports_test`, {serverSelectionTimeoutMS: 500}); break; }
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const job = async (id, fields = {}) => {
    const now = new Date();
    return ImportJob.create({_id: id, state: 'uploaded', createdAt: now, updatedAt: now,
      createdBy: 'staff', storageKey: id, archiveChecksum: 'fixture',
      history: [{state: 'uploaded', at: now, actor: 'staff'}], ...fields});
  };
  const run = options => runImportOnce({priceTypeId: 'retail', prepare: async () => valid, ...options});
  const reset = async () => {await ImportJob.deleteMany({}); await ImportLease.deleteMany({}); await CatalogState.deleteMany({});};

  await t.test('two workers serialize all jobs; heartbeat holds ownership beyond original expiry', async () => {
    await reset();
    await job('one'); await job('two');
    let started;
    const entered = new Promise(resolve => {started = resolve;});
    let release;
    const wait = new Promise(resolve => {release = resolve;});
    const first = run({leaseMs: 600, prepare: async () => {started(); await wait; return valid;}});
    await entered;
    await delay(800);
    assert.equal(await run(), false);
    assert.equal((await ImportJob.findById('one')).state, 'validating');
    assert.equal((await ImportJob.findById('two')).state, 'uploaded');
    release(); await first;
    assert.equal(await run(), true);
    const ready = await getImport('one');
    assert.equal(ready.state, 'ready');
    assert.equal(ready.canApply, false);
    assert.deepEqual(ready.history.map(item => item.state), ['uploaded', 'validating', 'ready']);
    assert.equal(ready.revision, 3);
    assert.equal((await ImportJob.findById('one')).priceTypeId, 'retail');
  });

  await t.test('expired validating and global lease recover the same job after restart', async () => {
    await reset();
    const past = new Date(Date.now() - 60000);
    await job('restart', {state: 'validating', attempts: 1, priceTypeId: 'pinned', leaseOwner: 'dead', leaseUntil: past});
    await ImportLease.create({_id: 'import-worker', owner: 'dead', until: past});
    let calls = 0;
    await run({prepare: async (value, options) => {
      calls++; assert.equal(value._id, 'restart'); assert.equal(options.priceTypeId, 'pinned'); return valid;
    }});
    assert.equal(calls, 1);
    assert.equal((await getImport('restart')).state, 'ready');
    assert.equal((await ImportJob.findById('restart')).attempts, 2);
    assert.equal(await run(), false);
  });

  await t.test('killed process leaves a durable job which a new process recovers without upload', async () => {
    await reset(); await job('process-restart');
    const script = `
      const mongoose = require('mongoose');
      const {runImportOnce} = require('./services/import-worker');
      (async () => {
        await mongoose.connect(process.argv[1]);
        const hold = process.argv[2] === 'hold';
        await runImportOnce({priceTypeId: 'retail', prepare: async () => {
          if (hold) { console.log('CLAIMED'); await new Promise(() => {}); }
          return {products: 0, errorCount: 0, warningCount: 0, rows: [], issues: []};
        }});
        await mongoose.disconnect();
      })().catch(() => process.exit(1));
    `;
    const uri = `mongodb://127.0.0.1:${port}/imports_test`;
    const first = spawn(process.execPath, ['-e', script, uri, 'hold'], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
    const firstExited = once(first, 'exit');
    t.after(() => {if (first.exitCode === null) first.kill();});
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('child did not claim job')), 10000);
      first.stdout.on('data', chunk => {
        if (chunk.toString().includes('CLAIMED')) {clearTimeout(timeout); resolve();}
      });
      first.once('error', error => {clearTimeout(timeout); reject(error);});
    });
    first.kill('SIGKILL'); await firstExited;
    assert.equal((await getImport('process-restart')).state, 'validating');
    // Advance only this isolated fixture's expiry; avoid a 60-second wall-clock sleep.
    await ImportLease.updateOne({_id: 'import-worker'}, {$set: {until: new Date(0)}});
    await ImportJob.updateOne({_id: 'process-restart'}, {$set: {leaseUntil: new Date(0)}});
    const next = spawn(process.execPath, ['-e', script, uri, 'recover'], {stdio: 'ignore', windowsHide: true});
    assert.equal((await once(next, 'exit'))[0], 0);
    const recovered = await getImport('process-restart');
    assert.equal(recovered.state, 'ready');
    assert.equal(recovered.id, 'process-restart');
    assert.equal((await ImportJob.findById('process-restart')).attempts, 2);
  });

  await t.test('lease loss aborts the old executor and fences its completion', async () => {
    await reset(); await job('fenced');
    let started;
    const entered = new Promise(resolve => {started = resolve;});
    const first = run({leaseMs: 150, prepare: async (_job, {signal}) => {
      started(); await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      return valid; // Simulates a stale executor returning after cancellation.
    }});
    await entered;
    await ImportLease.updateOne({_id: 'import-worker'}, {$set: {owner: 'successor', until: new Date(Date.now() + 10000)}});
    await first;
    assert.equal((await getImport('fenced')).state, 'validating');
    assert.equal((await ImportLease.findById('import-worker')).owner, 'successor');
    await delay(160);
    await ImportLease.updateOne({_id: 'import-worker'}, {$set: {until: new Date(0)}});
    await run();
    assert.equal((await getImport('fenced')).state, 'ready');
  });

  await t.test('graceful stop waits for preparation abort then requeues without losing input', async () => {
    await reset(); await job('shutdown');
    const controller = new AbortController();
    let started;
    const entered = new Promise(resolve => {started = resolve;});
    const pending = run({signal: controller.signal, prepare: async (_job, {signal}) => {
      started(); await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      signal.throwIfAborted();
    }});
    await entered;
    controller.abort(new Error('shutdown'));
    await pending;
    assert.equal((await getImport('shutdown')).state, 'uploaded');
    assert.equal((await ImportLease.findById('import-worker')).owner, null);
    await run();
    assert.equal((await getImport('shutdown')).state, 'ready');
  });

  await t.test('validation errors, deadline, bad files and exhausted attempts have known terminal codes', async () => {
    for (const [id, options, code] of [
      ['invalid', {prepare: async () => ({products: 0, errorCount: 1, warningCount: 0,
        rows: [], issues: [{severity: 'error', code: 'MISSING_PRICE'}]})}, 'IMPORT_INVALID'],
      ['input', {prepare: async () => {throw Object.assign(new Error('/private/data'), {code: 'ENOENT'});}}, 'IMPORT_PREPARATION_FAILED'],
      ['mixed-root', {prepare: async () => {throw Object.assign(new Error('/private/data'),
        {code: 'IMPORT_AMBIGUOUS_ROOT'});}}, 'IMPORT_AMBIGUOUS_ROOT'],
      ['timeout', {limits: {timeoutMs: 10}, prepare: async (_job, {signal}) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true})); signal.throwIfAborted();
      }}, 'IMPORT_TIMEOUT'],
      ['exhausted', {}, 'IMPORT_ATTEMPTS_EXHAUSTED'],
    ]) {
      await reset(); await job(id, id === 'exhausted' ? {attempts: 5} : {});
      await run(options).catch(() => {});
      const current = await getImport(id);
      assert.equal(current.state, 'failed'); assert.equal(current.error.code, code);
      assert.doesNotMatch(JSON.stringify(current), /private/);
    }
  });

  await t.test('cancel uses revision CAS; validation/apply and terminal jobs cannot be cancelled', async () => {
    await reset(); await job('cancel');
    const results = await Promise.allSettled([cancelImport('cancel', {revision: 1}, 'staff'), run()]);
    const current = await getImport('cancel');
    assert.ok(['ready', 'cancelled'].includes(current.state));
    if (current.state === 'cancelled') assert.equal(results[0].value.state, 'cancelled');
    else {
      assert.equal(results[0].status, 'rejected');
      await cancelImport('cancel', {revision: current.revision}, 'staff');
    }
    await assert.rejects(cancelImport('cancel', {revision: 1}, 'staff'), {code: 'REVISION_CONFLICT'});
    for (const state of ['validating', 'applying', 'failed', 'applied', 'cancelled']) {
      await job(state, {state});
      await assert.rejects(cancelImport(state, {revision: 1}, 'staff'), {code: 'INVALID_STATE'});
    }
    await assert.rejects(getImport('unknown'), {code: 'IMPORT_NOT_FOUND'});
    await assert.rejects(cancelImport('unknown', {revision: 1}, 'staff'), {code: 'IMPORT_NOT_FOUND'});
  });

  await t.test('post-switch recovery reads catalog_state; unswitched applying fails safely', async () => {
    await reset();
    await job('switched', {state: 'applying'});
    const switchedAt = new Date();
    await CatalogState.create({activeJobId: 'switched', activeImportId: 'snapshot', catalogVersion: 'v1', switchedAt});
    await run({prepare: async () => {throw new Error('must not reapply');}});
    const applied = await getImport('switched');
    assert.equal(applied.state, 'applied');
    assert.equal(applied.result.activeImportId, 'snapshot');
    await job('unswitched', {state: 'applying'});
    await run();
    assert.equal((await getImport('unswitched')).error.code, 'IMPORT_APPLY_INTERRUPTED');
  });

  await t.test('pagination is stable and state survives client reconnect and Mongo reconnect', async () => {
    await reset();
    const at = new Date();
    for (const id of ['c', 'a', 'b']) await job(id, {createdAt: at});
    const first = await listImports({limit: '2'});
    assert.deepEqual(first.items.map(item => item.id), ['a', 'b']);
    assert.equal(first.totalPages, 2);
    assert.deepEqual((await listImports({page: '2', limit: '2'})).items.map(item => item.id), ['c']);
    assert.deepEqual((await listImports({page: '4'})).items, []);
    await mongoose.disconnect();
    await mongoose.connect(`mongodb://127.0.0.1:${port}/imports_test`);
    assert.equal((await getImport('a')).state, 'uploaded');
  });

  await t.test('durable report/review/stale/recalculate preserve public ERP and editorial content', async () => {
    await reset();
    const row = {externalId: 'existing', sourceName: 'ERP', article: null, price: 10,
      priceTypeId: 'retail', currency: 'RUB', quantity: 1, unit: 'шт', unitCode: '796', groupId: null};
    await ProductErp.create({...row, importId: 'base'});
    const now = new Date();
    await ProductCard.create({externalId: 'existing', slug: 'existing', draft: {name: 'Draft'},
      published: {revision: 1, content: {name: 'Published'}, publishedAt: now, publishedBy: 'editor'},
      createdAt: now, updatedAt: now, createdBy: 'editor', updatedBy: 'editor'});
    await CatalogState.create({activeImportId: 'base', catalogVersion: 'public-v1'});
    const publicBefore = {erp: await ProductErp.find().lean(), cards: await ProductCard.find().lean()};
    await job('report');
    const prepared = {products: 1, errorCount: 0, warningCount: 0,
      rows: [{...row, price: 0, quantity: 0}], issues: []};
    await run({prepare: async () => prepared});
    const first = await getImportReport('report', {}, 'staff');
    assert.equal(first.baseImportId, 'base');
    assert.equal(first.summary.changed, 1);
    assert.equal(first.canApply, false);
    assert.equal(first.items[0].fields.find(field => field.name === 'price').after, 0);
    assert.equal(await ImportReportItem.countDocuments({reportVersion: first.reportVersion}), 1);
    const review = await reviewImport('report', {reportVersion: first.reportVersion}, 'staff');
    assert.equal((await getImport('report', 'staff')).canApply, true);
    assert.equal((await getImportReport('report', {}, 'other')).canApply, false);
    await mongoose.disconnect();
    await mongoose.connect(`mongodb://127.0.0.1:${port}/imports_test`);
    assert.equal((await getImportReport('report', {}, 'staff')).canApply, true);
    assert.equal((await getImportReport('report', {page: '2', limit: '1'}, 'staff')).items.length, 0);
    await CatalogState.updateOne({_id: 'catalog'}, {$set: {activeImportId: 'other', catalogVersion: 'public-v2'}});
    const stale = await getImportReport('report', {}, 'staff');
    assert.equal(stale.stale, true); assert.equal(stale.canApply, false);
    await assert.rejects(reviewImport('report', {reportVersion: first.reportVersion}, 'staff'), {code: 'REPORT_STALE'});
    const currentJob = await ImportJob.findById('report').lean();
    assert.throws(() => assertReviewedReport(currentJob, review, 'staff', 'other'), {code: 'REPORT_STALE'});
    const queued = await recalculateImport('report', {revision: currentJob.revision}, 'staff');
    assert.equal(queued.state, 'validating'); assert.equal(queued.reportVersion, null);
    await assert.rejects(reviewImport('report', {reportVersion: first.reportVersion}, 'staff'), {code: 'INVALID_STATE'});
    await run({prepare: async () => prepared});
    const fresh = await getImportReport('report', {}, 'staff');
    assert.equal(fresh.baseImportId, 'other'); assert.notEqual(fresh.reportVersion, first.reportVersion);
    assert.equal(fresh.canApply, false);
    assert.equal((await CatalogState.findById('catalog')).activeImportId, 'other');
    assert.deepEqual({erp: await ProductErp.find().lean(), cards: await ProductCard.find().lean()}, publicBefore);
    await assert.rejects(reviewImport('report', {reportVersion: first.reportVersion}, 'staff'), {code: 'REPORT_STALE'});
    await reviewImport('report', {reportVersion: fresh.reportVersion}, 'staff');
    assert.equal((await getImportReport('report', {}, 'staff')).canApply, true);
  });
});
