const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {BSON} = require('mongoose').mongo;

const DAY = 86400000;
const terminal = new Set(['applied', 'failed', 'cancelled']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = code => Object.assign(new Error(code), {code});

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

async function fileInventory(root) {
  root = path.resolve(root);
  const resolved = path.resolve(await fs.realpath(root));
  const same = process.platform === 'win32' ? resolved.toLowerCase() === root.toLowerCase() : resolved === root;
  const rootInfo = await fs.lstat(root);
  if (!same || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw fail('UNSAFE_STORAGE');
  const files = [];
  async function visit(directory) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name);
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) throw fail('UNSAFE_STORAGE');
      if (stat.isDirectory()) await visit(file);
      else if (stat.isFile()) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        files.push({path: path.relative(root, file).split(path.sep).join('/'), bytes: stat.size, sha256: hash.digest('hex')});
      } else throw fail('UNSAFE_STORAGE');
    }
  }
  await visit(root);
  return files;
}

// Whole database, including identifiers, leases/fences, staff, orders and indexes.
// No document content or credentials leave this function in diagnostic output.
async function createManifest(db, roots) {
  const collections = [];
  const names = (await db.listCollections({}, {nameOnly: true}).toArray()).map(item => item.name).sort();
  for (const name of names) {
    if (name.startsWith('system.')) continue;
    const hash = createHash('sha256');
    let count = 0;
    for await (const document of db.collection(name).find({}).sort({_id: 1})) {
      hash.update(JSON.stringify(canonical(BSON.EJSON.serialize(document, {relaxed: false}))) + '\n');
      count++;
    }
    const indexes = (await db.collection(name).indexes()).map(({ns, key, ...index}) => ({...index, key: Object.entries(key)}))
      .sort((a, b) => a.name.localeCompare(b.name));
    collections.push({name, count, sha256: hash.digest('hex'), indexes});
  }
  const files = {};
  for (const [name, root] of Object.entries(roots)) files[name] = await fileInventory(root);
  return {version: 1, collections, files};
}

async function verifyReferences(db, roots) {
  const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
  for (const id of [state?.activeImportId, state?.previousImportId].filter(Boolean)) {
    if (!await db.collection('product_erp').findOne({importId: id})) throw fail('MISSING_ERP_SNAPSHOT');
  }
  const registry = await db.collection('catalog_references').findOne({_id: 'catalog'});
  const categories = new Set((registry?.categories || []).map(item => item.id));
  const definitions = new Set((registry?.definitions || []).map(item => item.id));
  const media = new Map((await db.collection('media_assets').find({}).toArray()).map(asset => [asset._id, asset]));
  const files = new Set((await fileInventory(roots.media)).map(item => item.path));
  for (const asset of media.values()) {
    if (!uuid.test(asset._id) || asset.storageKey !== `${asset._id}/image` || !files.has(asset.storageKey)) {
      throw fail('MISSING_MEDIA_FILE');
    }
  }
  for await (const card of db.collection('products').find({schemaVersion: 2})) {
    for (const content of [card.draft, card.published?.content].filter(Boolean)) {
      if (content.categoryId && !categories.has(content.categoryId)) throw fail('MISSING_CATEGORY');
      for (const attribute of content.attributes || []) {
        if (!definitions.has(attribute.definitionId)) throw fail('MISSING_DEFINITION');
      }
      for (const reference of content.gallery || []) {
        if (media.get(reference.assetId)?.productExternalId !== card.externalId) throw fail('MISSING_MEDIA_REFERENCE');
      }
    }
  }
  return true;
}

function jobPins(job, cutoff, activeJobId) {
  return !terminal.has(job.state) || job._id === activeJobId || !job.updatedAt || new Date(job.updatedAt) >= cutoff ||
    (job.leaseUntil && new Date(job.leaseUntil) >= cutoff);
}

async function oldDirectory(root, name, cutoff) {
  // Only service-generated names; unknown operator files are retained.
  if (!uuid.test(name) && !/^\.storage-check-[A-Za-z0-9_-]+$/.test(name)) return false;
  const directory = path.join(root, name);
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mtime >= cutoff) return false;
  async function isOld(file) {
    const info = await fs.lstat(file);
    if (info.isSymbolicLink() || info.mtime >= cutoff) return false;
    if (info.isDirectory()) {
      for (const entry of await fs.readdir(file)) if (!await isOld(path.join(file, entry))) return false;
      return true;
    }
    return info.isFile();
  }
  return isOld(directory);
}

// Offline only: caller has stopped ALL readers/writers and holds both host locks.
// That makes deletion safe even for requests pinned before the last ERP switch.
async function cleanupCatalog(db, roots, {execute = false, now = new Date(), retentionDays = 30} = {}) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 30) throw fail('INVALID_RETENTION');
  const cutoff = new Date(now.getTime() - retentionDays * DAY);
  // Validate all roots before the first destructive action.
  for (const root of Object.values(roots)) await fileInventory(root);
  const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
  const jobs = await db.collection('import_jobs').find({}).toArray();
  const pinnedJobs = jobs.filter(job => jobPins(job, cutoff, state?.activeJobId));
  const snapshotPins = new Set([state?.activeImportId, state?.previousImportId,
    ...pinnedJobs.flatMap(job => [job.baseImportId, job.result?.activeImportId])].filter(Boolean));
  const reportPins = new Set(jobs.map(job => job.reportVersion).filter(Boolean));
  const uploads = new Set(pinnedJobs.map(job => job.storageKey));
  const assets = await db.collection('media_assets').find({}).toArray();
  const mediaPins = new Set();
  for await (const card of db.collection('products').find({schemaVersion: 2})) {
    for (const content of [card.draft, card.published?.content]) {
      for (const reference of content?.gallery || []) mediaPins.add(reference.assetId);
    }
  }
  const plan = {snapshots: [], reports: [], uploads: [], media: [], assets: []};
  const snapshots = new Map();
  for await (const row of db.collection('product_erp').find({})) {
    const date = row._id?.getTimestamp?.();
    const prior = snapshots.get(row.importId);
    snapshots.set(row.importId, date && prior !== null ? Math.max(prior || 0, date.getTime()) : null);
  }
  for (const [id, newest] of snapshots) {
    if (id && newest !== null && newest < cutoff.getTime() && !snapshotPins.has(id)) plan.snapshots.push(id);
  }
  // Historical report rows lack age information: keep them conservatively.
  const reports = await db.collection('import_report_items').aggregate([
    {$group: {_id: '$reportVersion', newest: {$max: '$createdAt'}, undated: {$sum: {$cond: [{$eq: [{$type: '$createdAt'}, 'date']}, 0, 1]}}}},
  ]).toArray();
  for (const report of reports) {
    if (!report.undated && report.newest < cutoff && !reportPins.has(report._id)) plan.reports.push(report._id);
  }
  for (const name of await fs.readdir(roots.uploads)) {
    if (!uploads.has(name) && await oldDirectory(roots.uploads, name, cutoff)) plan.uploads.push(name);
  }
  // Keep a young unreferenced asset until retention expires. Known used assets
  // survive regardless of age, including draft-only and ERP-missing products.
  const assetById = new Map(assets.map(asset => [asset._id, asset]));
  for (const name of await fs.readdir(roots.media)) {
    const asset = assetById.get(name);
    if (mediaPins.has(name) || (asset && (!asset.createdAt || new Date(asset.createdAt) >= cutoff))) continue;
    if (await oldDirectory(roots.media, name, cutoff)) {
      plan.media.push(name);
      if (asset) plan.assets.push(name);
    }
  }
  for (const asset of assets) {
    if (!mediaPins.has(asset._id) && asset.createdAt && new Date(asset.createdAt) < cutoff && uuid.test(asset._id)) {
      try {await fs.lstat(path.join(roots.media, asset._id));}
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        plan.assets.push(asset._id);
      }
    }
  }
  if (execute) {
    // Drop unreferenced metadata first; a crash leaves collectible file orphans.
    await db.collection('media_assets').deleteMany({_id: {$in: plan.assets}});
    for (const name of plan.uploads) await fs.rm(path.join(roots.uploads, name), {recursive: true});
    for (const name of plan.media) await fs.rm(path.join(roots.media, name), {recursive: true});
    await db.collection('product_erp').deleteMany({importId: {$in: plan.snapshots}});
    await db.collection('import_report_items').deleteMany({reportVersion: {$in: plan.reports}});
  }
  return Object.fromEntries(Object.entries(plan).map(([name, values]) => [name, values.length]));
}

async function diagnoseImports(db, now = new Date()) {
  const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
  const result = {failed: 0, expired: 0, stale: 0};
  for await (const job of db.collection('import_jobs').find({})) {
    if (job.state === 'failed') result.failed++;
    if (['validating', 'applying'].includes(job.state) && job.leaseUntil && job.leaseUntil <= now) result.expired++;
    if (job.state === 'ready' && job.baseImportId !== (state?.activeImportId ?? null)) result.stale++;
  }
  return result;
}

module.exports = {fileInventory, createManifest, verifyReferences, cleanupCatalog, diagnoseImports};
