// Runs only INSIDE the isolated saved application image. Never prints documents.
const {createRequire} = require('node:module');
const requireApp = createRequire('/app/package.json');
const mongoose = requireApp('mongoose');
const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {createManifest, verifyReferences} = requireApp('./services/catalog-maintenance');
const roots = {images: '/app/public/images', xml: '/app/data',
  uploads: '/var/lib/gelion/uploads', media: '/var/lib/gelion/media'};

async function verify() {
  await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false});
  try {
    const db = mongoose.connection.db;
    const actual = await createManifest(db, roots);
    const sourcePath = '/restore/source-manifest.json';
    const hasSource = await fs.access(sourcePath).then(() => true, () => false);
    if (hasSource && !isDeepStrictEqual(JSON.parse(await fs.readFile(sourcePath, 'utf8')), actual)) {
      throw new Error('SOURCE_MANIFEST_MISMATCH');
    }
    await verifyReferences(db, roots);
    if (!(await fetch('http://127.0.0.1:5000/health/ready')).ok) throw new Error('APP_NOT_READY');
    let productsChecked = 0;
    for await (const card of db.collection('products').find({})) {
      if (typeof card.externalId !== 'string') throw new Error('INVALID_PRODUCT_ID');
      const visible = card.schemaVersion !== 2 || Boolean(card.published);
      for (const id of new Set([card.externalId, card.slug].filter(Boolean))) {
        const response = await fetch('http://127.0.0.1:5000/api/product/' + encodeURIComponent(id));
        if (response.status !== (visible ? 200 : 404)) throw new Error('PRODUCT_HTTP_MISMATCH');
        if (visible && (await response.json()).id !== card.externalId) throw new Error('PRODUCT_ID_MISMATCH');
      }
      productsChecked++;
    }
    let imagesChecked = 0;
    for (const file of actual.files.images) {
      if (file.path.split('/').some(part => part.startsWith('.'))) continue;
      const url = 'http://127.0.0.1:5000/images/' + file.path.split('/').map(encodeURIComponent).join('/');
      const response = await fetch(url);
      if (!response.ok || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== file.sha256) {
        throw new Error('LEGACY_IMAGE_HTTP_MISMATCH');
      }
      imagesChecked++;
    }
    for await (const asset of db.collection('media_assets').find({})) {
      const published = await db.collection('products').findOne({schemaVersion: 2,
        externalId: asset.productExternalId, 'published.content.gallery.assetId': asset._id});
      const response = await fetch('http://127.0.0.1:5000/api/media/' + encodeURIComponent(asset._id));
      if (!published && response.status !== 404) throw new Error('DRAFT_MEDIA_EXPOSED');
      if (published) {
        const file = actual.files.media.find(item => item.path === asset.storageKey);
        if (!response.ok || !file || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== file.sha256) {
          throw new Error('MEDIA_HTTP_MISMATCH');
        }
      }
    }
    if (!isDeepStrictEqual(actual, await createManifest(db, roots))) throw new Error('RESTORED_DATA_CHANGED');
    const summary = {application: 'passed', sourceManifest: hasSource, productsChecked, imagesChecked,
      products: await db.collection('products').countDocuments(), users: await db.collection('users').countDocuments(),
      orders: await db.collection('orders').countDocuments(), collections: actual.collections.length,
      fileCounts: Object.fromEntries(Object.entries(actual.files).map(([name, files]) => [name, files.length]))};
    await fs.writeFile('/restore/restored-manifest.json', JSON.stringify(actual), {mode: 0o600});
    await fs.writeFile('/restore/summary.json', JSON.stringify(summary), {mode: 0o600});
    console.log(JSON.stringify(summary));
  } finally {await mongoose.disconnect();}
}
verify().catch(() => {console.error('Isolated application verification failed; inspect privately'); process.exitCode = 1;});
