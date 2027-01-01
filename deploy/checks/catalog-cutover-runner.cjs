// Invoked only by the approved offline host wrapper, through stdin of its image.
const fs = require('node:fs/promises');
const {existsSync} = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {createRequire} = require('node:module');
const requireApp = createRequire(existsSync('/app/package.json') ? '/app/package.json' : path.resolve(__dirname, '../../package.json'));
const mongoose = requireApp('mongoose');
const {fingerprint, inspectMigration, migrateCatalog, verifyMigration} = requireApp('./services/catalog-migration');
const {fileInventory} = requireApp('./services/catalog-maintenance');
const approvedPlanHash = '2a3478fd2e2c16d540aad3dc28e1323bc5f1a1f4421636fbe564f9dc48ba8fb3';
const approvedSourceHash = '7c7c73dfd042e5b51c92a79fb58406f95e3b267fcc7334267e39d77442f52e02';
const productionRoots = {images: '/app/public/images', media: '/var/lib/gelion/media'};

async function checkCutover(db, plan, {roots = productionRoots, expectedPlanHash = approvedPlanHash,
  expectedSourceHash = approvedSourceHash} = {}) {
  if (fingerprint(plan) !== expectedPlanHash) throw new Error('UNAPPROVED_MIGRATION_PLAN');
  const {report} = await inspectMigration(db, plan, roots);
  if (report.sourceHash !== expectedSourceHash) throw new Error('CATALOG_SOURCE_CHANGED');
  return report;
}

async function applyCutover(db, plan, {offline = false, resume = false, afterProduct, ...options} = {}) {
  if (offline !== true) throw new Error('OFFLINE_MAINTENANCE_REQUIRED');
  const report = await checkCutover(db, plan, options);
  // Only an explicit resume under both host locks may recover a dead writer gate.
  const gate = await db.collection('catalog_reference_write_lock').findOne({_id: 'catalog'});
  if (gate) {
    if (!resume) throw new Error('REFERENCE_GATE_RECOVERY_REQUIRED');
    if (typeof gate.owner !== 'string' || !gate.owner || gate.owner.length > 200) throw new Error('INVALID_REFERENCE_GATE');
    const removed = await db.collection('catalog_reference_write_lock').deleteOne({_id: 'catalog', owner: gate.owner});
    if (removed.deletedCount !== 1) throw new Error('REFERENCE_GATE_CHANGED');
  }
  const result = await migrateCatalog(db, plan, options.roots || productionRoots,
    {offline: true, actor: 'ac24-offline-cutover', afterProduct});
  await verifyMigration(db, plan, options.roots || productionRoots);
  return {...report, status: result.status, unchanged: Boolean(result.unchanged), verified: plan.products.length};
}

async function verifyCutoverHttp(db, plan, options = {}) {
  const roots = options.roots || productionRoots;
  const report = await checkCutover(db, plan, options);
  await verifyMigration(db, plan, roots);
  const origin = options.origin || 'http://127.0.0.1:5000';
  const request = route => fetch(origin + route, {signal: AbortSignal.timeout(10000)});
  if (!(await request('/health/ready')).ok) throw new Error('CUTOVER_NOT_READY');
  const treeResponse = await request('/api/catalog-tree');
  if (!treeResponse.ok) throw new Error('CUTOVER_TREE_MISMATCH');
  const categoriesById = new Map(plan.categories.map(category => [category.id, category]));
  const ancestors = id => {
    const result = [];
    for (let category = categoriesById.get(id); category; category = categoriesById.get(category.parentId)) result.push(category.id);
    return result;
  };
  const expectedTree = plan.categories.filter(category => ancestors(category.id).every(id => categoriesById.get(id).active))
    .map(({id, name, slug, aliases, parentId, sortOrder}) => ({id, name, slug, aliases, parentId, sortOrder,
      productCount: plan.products.filter(product => ancestors(product.categoryId).includes(id)).length}))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const tree = (await treeResponse.json()).categories;
  if (!Array.isArray(tree) || !isDeepStrictEqual(tree.map(({id, name, slug, aliases, parentId, sortOrder, productCount}) =>
    ({id, name, slug, aliases, parentId, sortOrder, productCount})), expectedTree)) throw new Error('CUTOVER_TREE_MISMATCH');
  for (const mapping of plan.products) {
    const card = await db.collection('products').findOne({externalId: mapping.externalId});
    for (const id of new Set([mapping.externalId, card.slug].filter(Boolean))) {
      const response = await request('/api/product/' + encodeURIComponent(id));
      if (!response.ok) throw new Error('CUTOVER_PRODUCT_HTTP');
      const product = await response.json();
      if (product.id !== mapping.externalId) throw new Error('CUTOVER_PRODUCT_ID');
      if (mapping.erpPresent === false && (product.price !== null || product.canPurchase !== false)) throw new Error('CUTOVER_PLACEHOLDER_PRICE');
    }
  }
  let legacyImages = 0;
  for (const file of await fileInventory(roots.images)) {
    if (file.path.split('/').some(part => part.startsWith('.'))) continue;
    const response = await request('/images/' + file.path.split('/').map(encodeURIComponent).join('/'));
    if (!response.ok || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== file.sha256) throw new Error('CUTOVER_LEGACY_IMAGE_HTTP');
    legacyImages++;
  }
  let media = 0;
  for await (const asset of db.collection('media_assets').find({})) {
    const response = await request('/api/media/' + encodeURIComponent(asset._id));
    const bytes = await fs.readFile(path.join(roots.media, asset.storageKey));
    if (!response.ok || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== createHash('sha256').update(bytes).digest('hex')) throw new Error('CUTOVER_MEDIA_HTTP');
    media++;
  }
  return {status: 'verified', verified: plan.products.length, categories: report.categories, legacyImages, media};
}

module.exports = {checkCutover, applyCutover, verifyCutoverHttp};
