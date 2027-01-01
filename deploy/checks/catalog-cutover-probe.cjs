// Read-only preflight inside the current backend image; never invokes migration.
const fs = require('node:fs/promises');
const {constants, existsSync} = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {spawnSync} = require('node:child_process');
const requireApp = createRequire(existsSync('/app/package.json') ? '/app/package.json' : path.resolve(__dirname, '../../package.json'));
const mongoose = requireApp('mongoose');
const {inspectMigration, fingerprint} = requireApp('./services/catalog-migration');
const {fileInventory} = requireApp('./services/catalog-maintenance');

const approvedPlanHash = '2a3478fd2e2c16d540aad3dc28e1323bc5f1a1f4421636fbe564f9dc48ba8fb3';
const productionRoots = {images: '/app/public/images', xml: '/app/data',
  uploads: '/var/lib/gelion/uploads', media: '/var/lib/gelion/media'};

async function inspectCutover(db, plan, {roots = productionRoots, env = process.env,
  expectedPlanHash = approvedPlanHash, archiver = '/usr/bin/7z'} = {}) {
  if (fingerprint(plan) !== expectedPlanHash) throw new Error('UNAPPROVED_MIGRATION_PLAN');
  const snapshot = async () => ({
    collections: (await db.listCollections({}, {nameOnly: true}).toArray()).map(item => item.name).sort(),
    products: await db.collection('products').find({}).sort({externalId: 1}).toArray(),
    indexes: await db.collection('products').indexes(),
    files: Object.fromEntries(await Promise.all(Object.entries(roots).map(async ([name, directory]) => [name, await fileInventory(directory)]))),
  });
  const before = await snapshot();
  const {report} = await inspectMigration(db, plan, roots);
  if (fingerprint(before) !== fingerprint(await snapshot())) throw new Error('SOURCE_CHANGED_DURING_PREFLIGHT');
  const directories = {};
  for (const [name, directory] of Object.entries(roots)) {
    directories[name] = await fs.access(directory, constants.R_OK | (['uploads', 'media'].includes(name) ? constants.W_OK : 0))
      .then(() => true, () => false);
  }
  const expected = {IMPORT_UPLOAD_ROOT: productionRoots.uploads, IMPORT_7Z_PATH: '/usr/bin/7z',
    MEDIA_ROOT: productionRoots.media, COMMERCE_ML_PRICE_TYPE_ID: plan.priceTypeId};
  const readerMode = env.CATALOG_READER_MODE || 'legacy';
  return {preflight: 'passed', ...report, sourceUnchanged: true, nodeVersion: process.version,
    configuration: {readerMode, workerEnabled: env.IMPORT_WORKER_ENABLED === 'true',
      missingOrDifferent: Object.entries(expected).filter(([name, value]) => env[name] !== value).map(([name]) => name),
      directories, archiverAvailable: spawnSync(archiver, ['i'], {timeout: 5000, stdio: 'ignore', windowsHide: true}).status === 0},
    proposed: {...expected, CATALOG_READER_MODE: 'persistent', IMPORT_WORKER_ENABLED: 'true'}};
}

module.exports = {inspectCutover};
