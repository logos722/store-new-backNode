const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const Group = require('../models/variant-group.model');
const {ProductCard, CatalogState} = require('../models/catalog-storage.model');
const References = require('../models/catalog-references.model');
const {Staff, StaffSession} = require('../models/staff.model');
const {digestToken} = require('../services/staff-session');
const {prepareCatalogStorage, ensureProductCard, saveProductDraft} = require('../services/catalog-storage');
const {mutateReferences, withReferenceWrite} = require('../services/catalog-references');
const products = require('../services/admin-products');
const groups = require('../services/variant-groups');
const {reconcileCatalogInvalidation, getCatalogFreshness} = require('../services/catalog-invalidation');
const app = require('../app');

test('variant staff API and atomic claims on isolated standalone Mongo', {
  skip: !process.env.MONGOD_BINARY, timeout: 90000,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gelion-variants-'));
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const mongo = spawn(process.env.MONGOD_BINARY, ['--dbpath', temp, '--bind_ip', '127.0.0.1',
    '--port', String(port), '--logpath', path.join(temp, 'mongo.log')], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo.exitCode === null) {const exited = once(mongo, 'exit'); mongo.kill(); await exited;}
    const target = path.resolve(temp);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('gelion-variants-'));
    await fs.rm(target, {recursive: true, force: true});
  });
  const uri = `mongodb://127.0.0.1:${port}/variants_test`;
  for (let attempt = 0; ; attempt++) {
    try {await mongoose.connect(uri, {serverSelectionTimeoutMS: 500}); break;}
    catch (error) {if (attempt > 30 || mongo.exitCode !== null) throw error;}
  }
  const previous = {NODE_ENV: process.env.NODE_ENV, PUBLIC_URL: process.env.PUBLIC_URL};
  Object.assign(process.env, {NODE_ENV: 'test', PUBLIC_URL: 'http://shop.example.test'});
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await prepareCatalogStorage();
  await CatalogState.create({catalogVersion: 'fixture'});
  const category = async slug => (await mutateReferences('categories', 'create', undefined,
    {name: slug, slug, parentId: null, sortOrder: 0, active: true}, 'fixture')).item;
  const leaf = await category('leaf');
  const other = await category('other');
  for (const id of ['a', 'b', 'c', 'd', 'unpublished', 'different']) {
    await ensureProductCard({externalId: id, sourceName: id, actor: 'fixture'});
    await saveProductDraft({externalId: id, revision: 1, draft: {categoryId: id === 'different' ? other.id : leaf.id}, actor: 'fixture'});
    if (id !== 'unpublished') await products.publish(id, 2, 'fixture');
  }
  const token = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const staff = {_id: '000000000000000000000010', role: 'staff', active: true, sessionVersion: 1};
  const session = {staffId: staff._id, expiresAt: new Date(Date.now() + 600000), sessionVersion: 1, csrfToken: csrf};
  t.mock.method(StaffSession, 'findById', id => ({lean: async () => id === digestToken(token) ? session : null}));
  t.mock.method(Staff, 'findById', () => ({lean: async () => staff}));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const headers = {origin: process.env.PUBLIC_URL, cookie: `gelion-staff=${token}`, 'x-csrf-token': csrf};
  const request = async (endpoint, method = 'GET', body, extraHeaders = {}) => {
    const response = await fetch(base + endpoint, {method, headers: {...headers, ...extraHeaders,
      ...(body === undefined ? {} : {'content-type': 'application/json'})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, headers: response.headers, body: await response.json()};
  };
  const draft = (ids = ['a', 'b']) => ({name: 'Краны', option: {name: 'Диаметр', unit: 'мм'},
    members: ids.map((id, i) => ({id, label: String(20 + i * 5)}))});
  const create = async content => (await request('/variant-groups', 'POST', {draft: content})).body;
  const get = id => request('/variant-groups/' + id);
  const mutate = (id, operation, revision, content) => request('/variant-groups/' + id
    + (operation === 'save' ? '' : '/' + operation), operation === 'save' ? 'PATCH' : 'POST',
  {revision, ...(content ? {draft: content} : {})});

  await t.test('staff session, roles, CSRF, private responses and validation before IO', async st => {
    for (const endpoint of ['/variant-groups', '/variant-groups/x']) {
      assert.equal((await fetch(base + endpoint)).status, 401);
      assert.equal((await fetch(base + endpoint, {headers: {authorization: 'Bearer buyer'}})).status, 401);
    }
    for (const [method, suffix] of [['POST', ''], ['PATCH', '/x'], ['POST', '/x/publish'], ['POST', '/x/unpublish']]) {
      assert.equal((await request('/variant-groups' + suffix, method, {}, {'x-csrf-token': 'wrong'})).status, 403);
      assert.equal((await request('/variant-groups' + suffix, method, {}, {origin: 'http://evil.test'})).status, 403);
    }
    staff.role = 'user';
    assert.equal((await request('/variant-groups')).status, 403);
    staff.role = 'staff';
    staff.active = false;
    assert.equal((await request('/variant-groups')).status, 401);
    staff.active = true;
    session.expiresAt = new Date(0);
    assert.equal((await request('/variant-groups')).status, 401);
    session.expiresAt = new Date(Date.now() + 600000);
    const result = await request('/variant-groups');
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal((await get('missing')).body.error.code, 'VARIANT_GROUP_NOT_FOUND');
    st.mock.method(References.WriteLock, 'create', () => assert.fail('IO for malformed body'));
    for (const body of [null, {}, {draft: []}, {draft: draft(), claims: ['a']}, {draft: {...draft(), name: 42}}]) {
      assert.equal((await request('/variant-groups', 'POST', body)).status, 400);
    }
    for (const query of ['q=a&q=b', 'q[x]=a', 'q=', 'page=0', 'limit=101', 'unknown=1']) {
      assert.equal((await request('/variant-groups?' + query)).status, 400);
    }
  });

  let first;
  await t.test('draft isolation, order, CAS, claims and durable intent survive reconnect', async () => {
    first = await create(draft());
    assert.equal(first.revision, 1);
    assert.equal(first.published, null);
    const result = await mutate(first.id, 'publish', 1);
    assert.equal(result.status, 200);
    assert.equal(result.body.group.published.publishedBy, staff._id);
    assert.deepEqual(result.body.group.published.content.members.map(member => member.id), ['a', 'b']);
    const stored = await Group.findById(first.id).lean();
    assert.deepEqual(stored.claims, ['a', 'b']);
    assert.equal(stored.invalidation, 'pending');
    const version = await groups.groupPublicationVersion();
    const changed = draft(['b', 'a', 'c']);
    const saved = await mutate(first.id, 'save', 2, changed);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.published, result.body.group.published);
    assert.equal(await groups.groupPublicationVersion(), version);
    assert.deepEqual((await Group.findById(first.id).lean()).claims, ['a', 'b']);
    assert.equal((await mutate(first.id, 'publish', 2)).body.error.code, 'REVISION_CONFLICT');
    const parallel = await Promise.all(['One', 'Two'].map(name => mutate(first.id, 'save', 3, {...changed, name})));
    assert.deepEqual(parallel.map(result => result.status).sort(), [200, 409]);
    await mongoose.disconnect();
    await mongoose.connect(uri);
    assert.equal((await get(first.id)).body.revision, 4);
    assert.equal((await Group.findById(first.id).lean()).invalidation, 'pending');
    const unpublish = await mutate(first.id, 'unpublish', 4);
    assert.equal(unpublish.status, 200);
    assert.equal(unpublish.body.group.published, null);
    assert.deepEqual(unpublish.body.group.draft, parallel.find(result => result.status === 200).body.draft);
    assert.deepEqual((await Group.findById(first.id).lean()).claims, []);
    assert.notEqual(unpublish.body.catalogVersion, result.body.catalogVersion);
    assert.notEqual(await groups.groupPublicationVersion(), version);
  });

  await t.test('publication validity and normalized duplicates leave snapshots unchanged', async () => {
    for (const content of [draft(['a']), draft(['a', 'missing']), draft(['a', 'unpublished']),
      draft(['a', 'different']), {...draft(), name: ''}, {...draft(), option: {name: '', unit: null}}]) {
      const group = await create(content);
      const rejected = await mutate(group.id, 'publish', 1);
      assert.equal(rejected.status, 422);
      assert.equal(rejected.body.error.code, 'PUBLISH_INVALID');
      assert.ok(rejected.body.error.fields[0].path.startsWith('draft'));
      assert.equal((await get(group.id)).body.published, null);
      assert.equal((await get(group.id)).body.revision, 1);
    }
    for (const members of [[{id: 'a', label: '20'}, {id: 'a', label: '25'}],
      [{id: 'a', label: 'RED  valve'}, {id: 'b', label: 'red\tvalve'}]]) {
      const result = await request('/variant-groups', 'POST', {draft: {...draft(), members}});
      assert.equal(result.status, 422);
      assert.equal(result.body.error.code, 'VALIDATION_FAILED');
    }
  });

  await t.test('parallel membership and database unique index reject duplicate published claims', async () => {
    const one = await create(draft());
    const two = await create(draft(['b', 'c']));
    const results = await Promise.all([mutate(one.id, 'publish', 1), mutate(two.id, 'publish', 1)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const rejected = results.find(result => result.status === 409);
    assert.equal(rejected.body.error.code, 'VARIANT_MEMBER_CONFLICT');
    assert.ok(rejected.body.error.fields[0].path.endsWith('.id'));
    const loser = results[0].status === 409 ? one : two;
    assert.equal((await get(loser.id)).body.revision, 1);
    assert.equal((await get(loser.id)).body.published, null);
    await assert.rejects(Group.collection.insertOne({_id: 'index-test', claims: ['b']}), {code: 11000});
    const winner = results.find(result => result.status === 200).body.group;
    await mutate(winner.id, 'unpublish', winner.revision);
    assert.equal((await mutate(loser.id, 'publish', 1)).status, 200);
    await mutate(loser.id, 'unpublish', 2);
  });

  await t.test('category publish and group publish serialize; draft category can be saved', async () => {
    const group = await create(draft());
    assert.equal((await mutate(group.id, 'publish', 1)).status, 200);
    const saved = await saveProductDraft({externalId: 'a', revision: 3, draft: {categoryId: other.id}, actor: 'fixture'});
    await assert.rejects(products.publish('a', saved.revision, 'fixture'), {code: 'VARIANT_MEMBER_CONFLICT', status: 409});
    assert.equal((await ProductCard.findOne({externalId: 'a'}).lean()).published.content.categoryId, leaf.id);
    await mutate(group.id, 'unpublish', 2);
    const race = await Promise.allSettled([
      groups.mutate('publish', group.id, {revision: 3}, 'fixture'),
      products.publish('a', saved.revision, 'fixture'),
    ]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    const currentGroup = (await get(group.id)).body;
    const card = await ProductCard.findOne({externalId: 'a'}).lean();
    assert.ok(!currentGroup.published || card.published.content.categoryId === leaf.id);
    if (currentGroup.published) await mutate(group.id, 'unpublish', currentGroup.revision);
    const current = await ProductCard.findOne({externalId: 'a'}).lean();
    const restored = await saveProductDraft({externalId: 'a', revision: current.revision,
      draft: {categoryId: leaf.id}, actor: 'fixture'});
    await products.publish('a', restored.revision, 'fixture');
  });

  await t.test('republish conflicts preserve existing snapshot and claims, including malformed persisted draft', async () => {
    const one = await create(draft());
    const two = await create(draft(['c', 'd']));
    await mutate(one.id, 'publish', 1);
    await mutate(two.id, 'publish', 1);
    const before = await Group.findById(two.id).lean();
    await mutate(two.id, 'save', 2, draft(['b', 'c']));
    assert.equal((await mutate(two.id, 'publish', 3)).status, 409);
    const after = await Group.findById(two.id).lean();
    assert.deepEqual(after.published, before.published);
    assert.deepEqual(after.claims, ['c', 'd']);
    assert.equal(after.publicationRevision, before.publicationRevision);
    await Group.collection.updateOne({_id: two.id}, {$set: {'draft.option.name': 123}});
    assert.equal((await mutate(two.id, 'publish', 3)).body.error.code, 'PUBLISH_INVALID');
    assert.deepEqual((await Group.findById(two.id).lean()).published, before.published);
    await mutate(one.id, 'unpublish', 2);
    await mutate(two.id, 'unpublish', 3);
  });

  await t.test('32 members retain manual order; claims lookup and bounded list use explicit indexes', async () => {
    const {_id, ...template} = await ProductCard.findOne({externalId: 'b'}).lean();
    const ids = Array.from({length: 32}, (_, i) => `maximum-${i}`);
    await ProductCard.collection.insertMany(ids.map(externalId => ({...template, externalId, slug: externalId})));
    const group = await create(draft(ids));
    const result = await mutate(group.id, 'publish', 1);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.group.published.content.members.map(member => member.id), ids);
    const started = performance.now();
    const claimPlan = await Group.findOne({claims: {$eq: ids[0], $type: 'string'}}).explain('executionStats');
    assert.ok(JSON.stringify(claimPlan.queryPlanner.winningPlan).includes('variant_member_unique'));
    assert.equal(claimPlan.executionStats.totalDocsExamined, 1);
    const stored = await Group.findById(group.id).lean();
    await Group.collection.insertMany(Array.from({length: 1000}, (_, i) => ({...stored,
      _id: `scale-${i}`, claims: [], published: null, publicationRevision: 0})));
    try {
      const plan = await Group.aggregate(groups.listPipeline({page: 1, limit: 20, skip: 0}))
        .collation({locale: 'simple'}).explain('executionStats');
      assert.ok(JSON.stringify(plan.stages[0]).includes('updatedAt_-1__id_1'));
      t.diagnostic(`Variant claims/list explain on 1000+ groups: ${Math.round(performance.now() - started)} ms; claim documentsExamined=1`);
    } finally {
      await Group.deleteMany({_id: /^scale-/});
      await mutate(group.id, 'unpublish', 2);
      await ProductCard.deleteMany({externalId: {$in: ids}});
    }
  });

  await t.test('missing unique index fails closed and leaves old published snapshot', async () => {
    const group = await create(draft());
    await Group.collection.dropIndex('variant_member_unique');
    try {
      const rejected = await mutate(group.id, 'publish', 1);
      assert.equal(rejected.status, 503);
      assert.equal((await get(group.id)).body.revision, 1);
    } finally {await Group.createIndexes();}
    assert.equal((await mutate(group.id, 'publish', 1)).status, 200);
    const before = (await get(group.id)).body;
    const saved = await mutate(group.id, 'save', before.revision, draft(['a', 'different']));
    assert.equal((await mutate(group.id, 'publish', saved.body.revision)).status, 422);
    assert.deepEqual((await get(group.id)).body.published, before.published);
    await mutate(group.id, 'unpublish', saved.body.revision);
  });

  await t.test('invalidation retry, stale acknowledgement and save/public version separation', async () => {
    const group = await create(draft());
    const result = await mutate(group.id, 'publish', 1);
    await assert.rejects(reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'variant-group') throw new Error('injected');
    }}), /injected/);
    assert.ok((await getCatalogFreshness()).pending.variantGroups > 0);
    const version = await groups.groupPublicationVersion();
    await reconcileCatalogInvalidation({beforeAcknowledge: async intent => {
      if (intent.source === 'variant-group' && intent.id === group.id) await mutate(group.id, 'unpublish', 2);
    }});
    assert.equal((await Group.findById(group.id).lean()).invalidation, 'pending');
    await mongoose.disconnect();
    await mongoose.connect(uri);
    const nextVersion = await groups.groupPublicationVersion();
    assert.notEqual(nextVersion, version);
    await reconcileCatalogInvalidation();
    assert.equal((await getCatalogFreshness()).pending.variantGroups, 0);
    assert.equal(await groups.groupPublicationVersion(), nextVersion);
    assert.equal(result.body.invalidation, 'pending');
  });

  await t.test('list bounds, literal search, picker, storage failures and gate lifetime', async st => {
    const result = await request('/variant-groups?q=' + encodeURIComponent('КРАНЫ') + '&limit=1');
    assert.equal(result.status, 200);
    assert.equal(result.body.items.length, 1);
    assert.ok(result.body.total > 1);
    assert.deepEqual(Object.keys(result.body.items[0]).sort(),
      ['id', 'name', 'revision', 'publication', 'hasUnpublishedChanges'].sort());
    assert.equal((await request('/variant-groups?q=.*')).body.total, 0);
    assert.deepEqual((await request('/variant-groups?page=10000')).body.items, []);
    assert.ok((await request('/products?q=a')).body.items.some(item => item.id === 'a'));
    const before = (await get(first.id)).body;
    st.mock.method(Group, 'findOneAndUpdate', () => {throw new Error('PRIVATE database info');});
    const failure = await mutate(first.id, 'save', before.revision, draft());
    assert.equal(failure.status, 503);
    assert.ok(!JSON.stringify(failure.body).includes('PRIVATE'));
    assert.deepEqual((await get(first.id)).body, before);
    assert.equal((await mutate(first.id, 'publish', before.revision)).status, 503);
    assert.deepEqual((await get(first.id)).body, before);
    await withReferenceWrite(async () => {
      const lock = await References.WriteLock.findById('catalog').lean();
      assert.equal(lock._id, 'catalog');
      assert.equal(lock.until, undefined);
    });
    assert.equal(await References.WriteLock.countDocuments(), 0);
  });
});
