const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {createHash} = require('node:crypto');
const {BSON} = require('mongoose').mongo;
const {fileInventory} = require('./catalog-maintenance');

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = () => {throw new Error('INVALID_SOURCE_ARTIFACT');};

async function restoreIndexes(collection, indexes) {
  for (const index of indexes) {
    if (index.name === '_id_') continue;
    // listIndexes exposes internal text keys; createIndexes needs the source
    // text fields instead. Keep compound prefix/suffix ordering and all options.
    const {v, ns, ...specification} = index;
    const keys = [];
    for (const [field, type] of Object.entries(index.key)) {
      if (field === '_fts' && type === 'text' && index.weights) {
        keys.push(...Object.keys(index.weights).map(name => [name, 'text']));
      } else if (field !== '_ftsx') keys.push([field, type]);
    }
    await collection.createIndexes([{...specification, key: Object.fromEntries(keys)}]);
  }
}

async function restoreSource(db, sourceFile, roots) {
  for (const first of Object.values(roots)) for (const second of Object.values(roots)) {
    if (first === second) continue;
    const relative = path.relative(path.resolve(first), path.resolve(second));
    if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) throw new Error('SEPARATE_STORAGE_REQUIRED');
  }
  if (new Set(Object.values(roots).map(root => path.resolve(root))).size !== 3) throw new Error('SEPARATE_STORAGE_REQUIRED');
  // Only a new rehearsal database and empty directories are accepted. A failed
  // import leaves evidence; use a new target rather than deleting it implicitly.
  if (!/^ac23_[a-z0-9_]+$/.test(db.databaseName) || (await db.listCollections({}, {nameOnly: true}).toArray()).length) {
    throw new Error('EMPTY_REHEARSAL_REQUIRED');
  }
  for (const root of Object.values(roots)) if ((await fileInventory(root)).length || (await fs.readdir(root)).length) throw new Error('EMPTY_REHEARSAL_REQUIRED');
  const stat = await fs.stat(sourceFile);
  if (stat.size > 1500 * 1024 ** 2) fail();
  const lines = readline.createInterface({input: createReadStream(sourceFile), crlfDelay: Infinity});
  let catalog;
  let end;
  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  for await (const line of lines) {
    if (line.length > 100 * 1024 ** 2 || end) fail();
    const entry = JSON.parse(line);
    if (!catalog) {
      if (entry.kind !== 'catalog' || entry.version !== 1 || !Array.isArray(entry.products)
        || !entry.products.length || entry.products.length > 3000 || hash(JSON.stringify(entry.products)) !== entry.productsHash) fail();
      catalog = entry;
      continue;
    }
    if (entry.kind === 'end') {end = entry; continue;}
    if (!['image', 'xml'].includes(entry.kind) || typeof entry.path !== 'string'
      || !entry.path || entry.path.includes('\\') || entry.path.includes(':')
      || entry.path.split('/').some(part => !part || part === '.' || part === '..') || typeof entry.data !== 'string') fail();
    const key = `${entry.kind}:${entry.path}`;
    if (seen.has(key)) fail();
    seen.add(key);
    const bytes = Buffer.from(entry.data, 'base64');
    totalBytes += bytes.length;
    if (bytes.length > 10 * 1024 ** 2 || totalBytes > 1024 ** 3 || files.length >= 10000
      || bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) fail();
    const root = entry.kind === 'image' ? roots.images : roots.xml;
    const destination = path.join(root, entry.path);
    await fs.mkdir(path.dirname(destination), {recursive: true, mode: 0o700});
    await fs.writeFile(destination, bytes, {flag: 'wx', mode: 0o600});
    files.push({kind: entry.kind, path: entry.path, bytes: entry.bytes, sha256: entry.sha256});
  }
  if (!end || end.productsHash !== catalog.productsHash || end.fileCount !== files.length
    || end.totalBytes !== totalBytes || end.filesHash !== hash(JSON.stringify(files))) fail();
  const products = BSON.EJSON.deserialize(catalog.products);
  if (products.some(product => Object.hasOwn(product, 'schemaVersion') || !product._id)) fail();
  await db.collection('products').insertMany(products);
  await restoreIndexes(db.collection('products'), catalog.indexes || []);
  return {products: products.length, files: files.length, totalBytes, productsHash: catalog.productsHash, versions: catalog.versions};
}
module.exports = {restoreIndexes, restoreSource};
