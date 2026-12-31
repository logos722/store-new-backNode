const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');
const {fileInventory} = require('../services/catalog-maintenance');
const {legacyImages, inspectMigration, migrateCatalog, verifyMigration} = require('../services/catalog-migration');

// Rehearsal only. No dotenv/default MONGO_URI or automatic production activation.
function isolatedUri(value) {
  if (typeof value !== 'string' || !/^mongodb:\/\/127\.0\.0\.1:[0-9]{1,5}\/ac23_[a-z0-9_]+$/.test(value)) {
    throw new Error('ISOLATED_DATABASE_REQUIRED');
  }
  const parsed = new URL(value);
  if (+parsed.port < 1 || +parsed.port > 65535) throw new Error('ISOLATED_DATABASE_REQUIRED');
  return value;
}

function argumentsFor(args) {
  const [command, ...flags] = args;
  if (!['restore-source', 'inventory', 'preflight', 'apply', 'verify'].includes(command) || flags.length % 2) throw new Error('INVALID_ARGUMENTS');
  const options = {};
  for (let index = 0; index < flags.length; index += 2) {
    const key = flags[index];
    if (!['--plan', '--images', '--media', '--report', '--source', '--xml'].includes(key) || options[key] || !flags[index + 1]) throw new Error('INVALID_ARGUMENTS');
    options[key] = flags[index + 1];
  }
  if (!options['--images'] || !options['--media'] || !options['--report']
    || (!['inventory', 'restore-source'].includes(command) && !options['--plan'])
    || (command === 'restore-source' && (!options['--source'] || !options['--xml']))) {
    throw new Error('INVALID_ARGUMENTS');
  }
  return {command, options};
}

async function run(args = process.argv.slice(2)) {
  const {command, options} = argumentsFor(args);
  const uri = isolatedUri(process.env.AC23_MONGO_URI);
  if (command === 'apply' && process.env.AC23_OFFLINE !== 'true') throw new Error('OFFLINE_MAINTENANCE_REQUIRED');
  const roots = {images: path.resolve(options['--images']), media: path.resolve(options['--media'])};
  if (roots.images === roots.media || !path.relative(roots.images, roots.media).startsWith('..')
    || !path.relative(roots.media, roots.images).startsWith('..')) throw new Error('SEPARATE_STORAGE_REQUIRED');
  // Reserve the report before any database mutation. Never overwrite evidence.
  const report = await fs.open(options['--report'], 'wx', 0o600);
  try {
    await mongoose.connect(uri, {autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000});
    const db = mongoose.connection.db;
    let result;
    if (command === 'restore-source') {
      result = await require('../services/catalog-rehearsal-source').restoreSource(db, options['--source'], {...roots, xml: path.resolve(options['--xml'])});
    } else if (command === 'inventory') {
      const files = await fileInventory(roots.images);
      const byPath = new Map(files.map(file => [file.path, file]));
      const products = await db.collection('products').find({}).sort({externalId: 1}).toArray();
      result = {version: 1, products: products.map(product => ({externalId: product.externalId, slug: product.slug ?? null,
        name: product.name, category: product.category ?? null, groupId: product.groupId ?? null,
        images: legacyImages(product).map(relative => ({path: relative, ...byPath.get(relative), missing: !byPath.has(relative)})),
        weight: product.weight ?? null})), files,
      indexes: (await db.collection('products').indexes()).map(({name, key, unique}) => ({name, key, unique: Boolean(unique)}))};
    } else {
      const plan = JSON.parse(await fs.readFile(options['--plan'], 'utf8'));
      if (command === 'preflight') result = (await inspectMigration(db, plan, roots)).report;
      if (command === 'apply') result = await migrateCatalog(db, plan, roots, {offline: true, actor: 'ac23-rehearsal'});
      if (command === 'verify') result = await verifyMigration(db, plan, roots);
    }
    await report.writeFile(JSON.stringify({command, at: new Date().toISOString(), ...result}, null, 2) + '\n');
    console.log(JSON.stringify({command, success: true, products: result.products?.length ?? result.products ?? result.verified}));
  } finally {
    await mongoose.disconnect();
    await report.close();
  }
}

if (require.main === module) run().catch(error => {
  // Do not leak database URI, raw documents, file paths or driver messages.
  const code = error?.code || error?.message;
  console.error('Catalog rehearsal failed:', /^[A-Z][A-Z_]{1,70}$/.test(code) ? code : 'MIGRATION_FAILED');
  process.exitCode = 1;
});
module.exports = {run, isolatedUri, argumentsFor};
