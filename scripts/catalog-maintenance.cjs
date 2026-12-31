const fs = require('node:fs/promises');
const mongoose = require('mongoose');
const {isDeepStrictEqual} = require('node:util');
const {createHash} = require('node:crypto');
const {createManifest, verifyReferences, cleanupCatalog, diagnoseImports} = require('../services/catalog-maintenance');

async function run(args = process.argv.slice(2)) {
  const [command, argument, ...extra] = args;
  if (extra.length || !['manifest', 'verify', 'cleanup', 'diagnose'].includes(command) ||
      (command === 'cleanup' && !['--dry-run', '--execute'].includes(argument)) ||
      (command === 'verify' && !argument) || (['manifest', 'diagnose'].includes(command) && argument)) {
    throw new Error('INVALID_ARGUMENTS');
  }
  if (command === 'cleanup' && process.env.CATALOG_OFFLINE_MAINTENANCE !== 'true') throw new Error('OFFLINE_MAINTENANCE_REQUIRED');
  await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false});
  try {
    const db = mongoose.connection.db;
    const roots = {images: '/app/public/images', xml: '/app/data',
      uploads: '/var/lib/gelion/uploads', media: '/var/lib/gelion/media'};
    if (command === 'diagnose') console.log(JSON.stringify(await diagnoseImports(db)));
    if (command === 'manifest') console.log(JSON.stringify(await createManifest(db, roots)));
    if (command === 'cleanup') console.log(JSON.stringify(await cleanupCatalog(db, roots, {execute: argument === '--execute'})));
    if (command === 'verify') {
      const expected = JSON.parse(await fs.readFile(argument, 'utf8'));
      if (!isDeepStrictEqual(expected, await createManifest(db, roots))) throw new Error('RESTORE_MISMATCH');
      await verifyReferences(db, roots);
      const ready = await fetch('http://127.0.0.1:5000/health/ready');
      if (!ready.ok) throw new Error('RESTORE_APP_UNAVAILABLE');
      // Exercise the real persistent reader without enabling the production cutover.
      const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
      const {createCatalogReader} = require('../services/catalog-reader');
      const legacy = await createCatalogReader({mode: 'legacy'}).pin();
      const persistent = state?.activeImportId ? await createCatalogReader({mode: 'persistent'}).pin() : legacy;
      for await (const card of db.collection('products').find({})) {
        const reader = card.schemaVersion === 2 ? persistent : legacy;
        const detail = await reader.detail(card.externalId);
        if (card.schemaVersion === 2 ? Boolean(card.published) !== Boolean(detail) : !detail) throw new Error('RESTORE_READER_MISMATCH');
        if (detail && (detail.id !== card.externalId || detail.slug !== (card.slug || card.externalId))) throw new Error('RESTORE_URL_MISMATCH');
      }
      for await (const asset of db.collection('media_assets').find({})) {
        const published = await db.collection('products').findOne({schemaVersion: 2, externalId: asset.productExternalId,
          'published.content.gallery.assetId': asset._id});
        const response = await fetch(`http://127.0.0.1:5000/api/media/${encodeURIComponent(asset._id)}`);
        if (!published) {
          if (response.status !== 404) throw new Error('RESTORE_DRAFT_MEDIA_EXPOSED');
          continue;
        }
        const file = expected.files.media.find(item => item.path === asset.storageKey);
        if (!response.ok || !file || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== file.sha256) {
          throw new Error('RESTORE_MEDIA_URL_MISMATCH');
        }
      }
      console.log('Restore hashes, indexes, files, references, application and catalog reader verified');
    }
  } finally {await mongoose.disconnect();}
}

if (require.main === module) run().catch(error => {
  const safeCodes = new Set([
    'EACCES', 'ENOENT', 'INVALID_ARGUMENTS', 'OFFLINE_MAINTENANCE_REQUIRED',
    'UNSAFE_STORAGE', 'INVALID_RETENTION', 'MISSING_ERP_SNAPSHOT', 'MISSING_MEDIA_FILE',
    'MISSING_CATEGORY', 'MISSING_DEFINITION', 'MISSING_MEDIA_REFERENCE', 'RESTORE_MISMATCH',
    'RESTORE_APP_UNAVAILABLE', 'RESTORE_READER_MISMATCH', 'RESTORE_URL_MISMATCH',
    'RESTORE_DRAFT_MEDIA_EXPOSED', 'RESTORE_MEDIA_URL_MISMATCH',
  ]);
  const code = safeCodes.has(error?.code) ? error.code :
    safeCodes.has(error?.message) ? error.message : 'MAINTENANCE_FAILED';
  console.error(`Catalog maintenance failed: ${code}; inspect configuration and integrity in a private operator session`);
  process.exitCode = 1;
});
module.exports = {run};
