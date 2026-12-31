// Standalone read-only exporter: can be piped to `docker exec -i BACKEND node`
// on an older image. Never reads orders, staff, environment files or credentials.
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const mongoose = require('mongoose');

const hash = value => createHash('sha256').update(value).digest('hex');
async function write(value) {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
}
async function exportCatalog({images = '/app/public/images', xml = '/app/data'} = {}) {
  await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false});
  try {
    const db = mongoose.connection.db;
    const products = await db.collection('products').find({}).sort({_id: 1}).toArray();
    if (!products.length || products.length > 3000 || products.some(product => Object.hasOwn(product, 'schemaVersion'))
      || await db.collection('catalog_state').findOne({activeImportId: {$ne: null}})) throw new Error('LEGACY_CATALOG_REQUIRED');
    const serialized = mongoose.mongo.BSON.EJSON.serialize(products, {relaxed: false});
    const productsHash = hash(JSON.stringify(serialized));
    const indexes = await db.collection('products').indexes();
    const mongo = await db.admin().command({buildInfo: 1});
    await write({kind: 'catalog', version: 1, products: serialized, productsHash,
      versions: {node: process.versions.node, mongo: mongo.version}, indexes});
    const files = [];
    let totalBytes = 0;
    async function visit(root, directory, kind) {
      const info = await fs.lstat(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('UNSAFE_STORAGE');
      for (const name of (await fs.readdir(directory)).sort()) {
        const absolute = path.join(directory, name);
        const stat = await fs.lstat(absolute);
        if (stat.isSymbolicLink()) throw new Error('UNSAFE_STORAGE');
        if (stat.isDirectory()) {await visit(root, absolute, kind); continue;}
        if (!stat.isFile() || stat.size > 10 * 1024 ** 2) throw new Error('UNSAFE_STORAGE');
        totalBytes += stat.size;
        if (totalBytes > 1024 ** 3 || files.length >= 10000) throw new Error('EXPORT_LIMIT');
        const bytes = await fs.readFile(absolute);
        const file = {kind, path: path.relative(root, absolute).split(path.sep).join('/'), bytes: bytes.length, sha256: hash(bytes)};
        files.push(file);
        await write({...file, data: bytes.toString('base64')});
      }
    }
    await visit(images, images, 'image');
    // XML is catalog data and may contain the second historical sample photo.
    await visit(xml, xml, 'xml');
    const after = await db.collection('products').find({}).sort({_id: 1}).toArray();
    if (productsHash !== hash(JSON.stringify(mongoose.mongo.BSON.EJSON.serialize(after, {relaxed: false})))) throw new Error('SOURCE_CHANGED');
    await write({kind: 'end', productsHash, filesHash: hash(JSON.stringify(files)), fileCount: files.length, totalBytes});
  } finally {await mongoose.disconnect();}
}
if (require.main === module || module.id === '[stdin]') exportCatalog().catch(() => {
  console.error('Catalog export failed; discard the incomplete artifact and inspect privately');
  process.exitCode = 1;
});
module.exports = {exportCatalog};
