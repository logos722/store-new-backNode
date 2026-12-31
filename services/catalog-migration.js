const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify, isDeepStrictEqual} = require('node:util');
const mongoose = require('mongoose');
const {ProductCard, ProductErp} = require('../models/catalog-storage.model');
const Asset = require('../models/media-asset.model');
const References = require('../models/catalog-references.model');
const {prepareCatalogStorage, inspectCatalogIdentifiers, insertErpRow} = require('./catalog-storage');
const {categoryInput, definitionInput, validateRegistry, validateContent, withReferenceWrite} = require('./catalog-references');
const {fileInventory} = require('./catalog-maintenance');

const fail = code => {throw Object.assign(new Error(code), {code});};
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => createHash('sha256').update(value).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const fingerprint = value => digest(JSON.stringify(canonical(mongoose.mongo.BSON.EJSON.serialize(value, {relaxed: false}))));

function migrationRegistry(plan) {
  if (plan?.version !== 1 || !/^[a-z0-9-]{1,60}$/.test(plan.id) || !text(plan.priceTypeId)
    || !Array.isArray(plan.products) || !plan.products.length || plan.products.length > 3000
    || !Array.isArray(plan.categories) || !Array.isArray(plan.definitions)
    || !Number.isSafeInteger(plan.expectedCategoryCount) || plan.expectedCategoryCount < 1
    || plan.categories.length !== plan.expectedCategoryCount
    || new Set(plan.products.map(item => item.externalId)).size !== plan.products.length) fail('INVALID_MIGRATION_PLAN');
  const categories = plan.categories.map(item => {
    const {id, aliases, ...body} = item;
    if (!text(id) || !/^[A-Za-z0-9-]{1,200}$/.test(id) || !Array.isArray(aliases)
      || aliases.some(alias => !/^[A-Za-z0-9-]{1,100}$/.test(alias))) fail('INVALID_MIGRATION_PLAN');
    categoryInput(body);
    return {...body, id, aliases, legacyGroupIds: body.legacyGroupIds || [], revision: 1};
  });
  const definitions = plan.definitions.map(item => {
    const {id, ...body} = item;
    if (!/^[A-Za-z0-9-]{1,200}$/.test(id)) fail('INVALID_MIGRATION_PLAN');
    definitionInput(body);
    return {...body, id, revision: 1};
  });
  if (new Set(categories.map(item => item.id)).size !== categories.length
    || new Set(definitions.map(item => item.id)).size !== definitions.length) fail('INVALID_MIGRATION_PLAN');
  const registry = {_id: 'catalog', revision: 1, version: `migration-${plan.id}`, categories, definitions, invalidation: 'pending'};
  validateRegistry(registry);
  const pvc = categories.find(item => [item.slug, ...item.aliases].includes('PVC'));
  if (!pvc?.legacyGroupIds.includes('936a16d1-79a7-11e6-ab15-d017c2d57ada')) fail('PVC_MAPPING_REQUIRED');
  if (!plan.sample || !text(plan.sample.externalId) || !Array.isArray(plan.sample.images)
    || plan.sample.images.length < 2 || new Set(plan.sample.images).size !== plan.sample.images.length) fail('TWO_PHOTO_SAMPLE_REQUIRED');
  return registry;
}

function imagePath(value) {
  if (!text(value)) fail('INVALID_LEGACY_IMAGE');
  const relative = value.replace(/^\//, '');
  if (relative.includes('\\') || relative.includes(':') || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    fail('INVALID_LEGACY_IMAGE');
  }
  return relative;
}

function legacyImages(product) {
  if (product.image == null || product.image === '') return [];
  return (Array.isArray(product.image) ? product.image : [product.image]).map(imagePath);
}

// Old editorial timestamps may change later. All original product/ERP fields and
// Mongo identity must survive both migration and future editor writes.
function legacyFields(current, source) {
  return Object.fromEntries(Object.keys(source).filter(key => !['updatedAt', 'updatedBy', 'createdBy'].includes(key))
    .map(key => [key, current[key]]));
}

function initialRow(source, plan) {
  let currency = source.currency;
  if (currency == null || currency === '') {
    if (plan.allowEmptyCurrencyRUB !== true) fail('CURRENCY_CONFIRMATION_REQUIRED');
    currency = 'RUB';
  }
  if (!['RUB', 'руб', 'руб.', 'RUR', '₽'].includes(currency)) fail('INVALID_LEGACY_ERP');
  if (!Number.isFinite(source.price) || source.price < 0 || source.price > 1e9
    || !Number.isFinite(source.quantity) || source.quantity < 0
    || !text(source.unit) || !text(source.unitCode) || !text(source.name)
    || ['fullName', 'article', 'groupId'].some(key => source[key] != null && typeof source[key] !== 'string')) fail('INVALID_LEGACY_ERP');
  return {schemaVersion: 2, importId: `initial-${plan.id}`, externalId: source.externalId,
    sourceName: source.fullName || source.name, article: source.article ?? null,
    price: source.price, priceTypeId: plan.priceTypeId, currency: 'RUB', quantity: source.quantity,
    unit: source.unit, unitCode: source.unitCode, groupId: source.groupId ?? null};
}

// Read-only: every mapping, source hash, file and content shape is checked before
// DDL or the first product update. The journal keeps the original legacy view so
// a crash after a subset of in-place updates is recoverable without a new plan.
async function inspectMigration(db, plan, roots) {
  if (db !== ProductCard.db.db) fail('MIGRATION_CONNECTION_MISMATCH');
  require('./media').mediaRoot({MEDIA_ROOT: roots.media});
  for (const [first, second] of [[roots.images, roots.media], [roots.media, roots.images]]) {
    const relative = path.relative(path.resolve(first), path.resolve(second));
    if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) fail('SEPARATE_STORAGE_REQUIRED');
  }
  const registry = migrationRegistry(plan);
  const {conflicts} = await inspectCatalogIdentifiers();
  if (conflicts.length) fail('LEGACY_IDENTIFIER_CONFLICT');
  const migration = await db.collection('catalog_migrations').findOne({_id: plan.id});
  if (migration && migration.planHash !== fingerprint(plan)) fail('MIGRATION_PLAN_CHANGED');
  const other = await db.collection('catalog_migrations').findOne({_id: {$ne: plan.id}});
  if (other) fail('OTHER_MIGRATION_EXISTS');
  const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
  if (!migration && state) fail('CATALOG_ALREADY_INITIALIZED');
  const recoveringSwitch = migration?.status === 'ready' && state?.activeImportId === `initial-${plan.id}`;
  if (migration?.status !== 'complete' && state && ((!recoveringSwitch && state.activeImportId !== null) || state.activeJobId !== null)) fail('MIGRATION_STATE_CONFLICT');
  if (await db.collection('import_jobs').findOne({state: {$nin: ['applied', 'failed', 'cancelled']}})) fail('IMPORT_WRITERS_PRESENT');
  const lease = await db.collection('import_leases').findOne({_id: 'import-worker'});
  if (lease?.owner || lease?.until && new Date(lease.until) > new Date()) fail('IMPORT_WRITERS_PRESENT');
  const existingRegistry = await db.collection('catalog_references').findOne({_id: 'catalog'});
  if (migration?.status !== 'complete' && existingRegistry && !isDeepStrictEqual(existingRegistry, registry)) fail('REFERENCE_MIGRATION_CONFLICT');
  const files = new Map((await fileInventory(roots.images)).map(file => [file.path, file]));
  // Both roots must be real directories, even if the source gallery is empty.
  await fileInventory(roots.media);
  const products = await db.collection('products').find({}).toArray();
  if (migration?.status !== 'complete' && products.length !== plan.products.length) fail('PRODUCT_MAPPING_INCOMPLETE');
  const currentById = new Map(products.map(product => [product.externalId, product]));
  const items = [];
  let currencyFallbacks = 0;
  for (const mapping of plan.products) {
    const current = currentById.get(mapping.externalId);
    if (!current) fail('PRODUCT_MAPPING_INCOMPLETE');
    const saved = await db.collection('catalog_migration_items').findOne({_id: `${plan.id}:${mapping.externalId}`});
    const source = saved?.source || current;
    if (Object.hasOwn(source, 'schemaVersion') || !isDeepStrictEqual(legacyFields(current, source), legacyFields(source, source))) fail('LEGACY_SOURCE_CHANGED');
    if (Object.hasOwn(source, 'createdAt') && (!(source.createdAt instanceof Date) || !Number.isFinite(source.createdAt.getTime()))) fail('INVALID_LEGACY_TIMESTAMP');
    if (source.description != null && typeof source.description !== 'string') fail('INVALID_LEGACY_CONTENT');
    if (Object.hasOwn(source, 'createdAt') && (!(source.createdAt instanceof Date) || !Number.isFinite(source.createdAt.getTime()))) fail('INVALID_LEGACY_TIMESTAMP');
    if (current.schemaVersion != null && (current.schemaVersion !== 2 || current.catalogMigrationId !== plan.id)) fail('FOREIGN_PRODUCT_MIGRATION');
    if (!Array.isArray(mapping.images) || !Array.isArray(mapping.attributes)) fail('INVALID_MIGRATION_PLAN');
    const images = mapping.images.map(image => {
      const relative = imagePath(image.path);
      const file = files.get(relative);
      if (!file || file.bytes > 10 * 1024 ** 2 || file.sha256 !== image.sha256) fail('LEGACY_IMAGE_MISMATCH');
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType)) fail('INVALID_LEGACY_IMAGE');
      return {...image, path: relative};
    });
    if (new Set(images.map(image => image.path)).size !== images.length
      || legacyImages(source).some(relative => !images.some(image => image.path === relative))) fail('LEGACY_IMAGE_MAPPING_INCOMPLETE');
    const gallery = images.map((image, index) => ({assetId: saved?.assetIds[index] || randomUUID(), alt: source.name}));
    const attributes = [...mapping.attributes];
    if (source.weight != null) {
      const definition = registry.definitions.find(item => item.id === plan.legacyWeightDefinitionId && item.type === 'number');
      if (!definition || attributes.some(item => item.definitionId === definition.id) || !Number.isFinite(source.weight)) fail('LEGACY_WEIGHT_MAPPING_REQUIRED');
      attributes.push({definitionId: definition.id, type: 'number', value: source.weight});
    }
    const content = {name: source.name, description: source.description ?? '', categoryId: mapping.categoryId,
      attributes, gallery};
    validateContent(content, registry, {published: true});
    const category = registry.categories.find(item => item.id === mapping.categoryId);
    const ancestors = require('./catalog-references').categoryPaths(registry.categories).get(category.id);
    if (source.groupId && !registry.categories.some(item => ancestors.includes(item.id) && item.legacyGroupIds.includes(source.groupId))) {
      fail('LEGACY_GROUP_MAPPING_INCOMPLETE');
    }
    if (mapping.erpPresent !== undefined && typeof mapping.erpPresent !== 'boolean') fail('INVALID_MIGRATION_PLAN');
    if (mapping.erpPresent === false && (source.price !== 0 || source.quantity !== 0 || (source.currency != null && source.currency !== ''))) {
      fail('INVALID_LEGACY_ERP_ABSENCE');
    }
    const row = mapping.erpPresent === false ? null : initialRow(source, plan);
    if (row) await new ProductErp(row).validate();
    await new ProductCard({externalId: source.externalId, slug: source.slug || source.externalId, draft: content,
      published: {revision: 1, content, publishedAt: new Date(), publishedBy: 'migration'},
      createdAt: new Date(), updatedAt: new Date(), createdBy: 'migration', updatedBy: 'migration'}).validate();
    if (row && (source.currency == null || source.currency === '')) currencyFallbacks++;
    items.push({source, current, images, content, row, gallery, saved});
  }
  const sample = items.find(item => item.source.externalId === plan.sample.externalId);
  if (!sample || !plan.sample.images.every(relative => sample.images.some(image => image.path === relative))) fail('TWO_PHOTO_SAMPLE_REQUIRED');
  return {registry, migration, items, report: {migrationId: plan.id, planHash: fingerprint(plan), products: items.length,
    categories: registry.categories.length, images: items.reduce((sum, item) => sum + item.images.length, 0), currencyFallbacks,
    erpRows: items.filter(item => item.row).length, erpMissing: items.filter(item => !item.row).length,
    sourceHash: fingerprint(items.map(item => item.source)), status: migration?.status || 'planned'}};
}

async function importImage(db, source, image, id, roots, actor, at) {
  const directory = path.join(roots.media, id);
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  const output = path.join(directory, 'image');
  let existing = await db.collection('media_assets').findOne({_id: id});
  if (existing) {
    const file = (await fileInventory(directory)).find(item => item.path === 'image');
    if (!file || existing.productExternalId !== source.externalId || existing.storageKey !== `${id}/image`
      || existing.migrationSourceHash !== image.sha256 || file.sha256 !== existing.migrationOutputHash) fail('MIGRATION_ASSET_CONFLICT');
    return;
  }
  // No metadata exists yet: an interrupted decode can be retried under the offline gate.
  const temporary = path.join(directory, `decode-${randomUUID()}`);
  let decoded;
  try {
    const result = await promisify(execFile)(process.execPath, [path.join(__dirname, '../scripts/decode-media.cjs'),
      path.join(roots.images, image.path), temporary, image.mimeType], {timeout: 10000, maxBuffer: 4096, windowsHide: true});
    decoded = JSON.parse(result.stdout);
    await fs.chmod(temporary, 0o600);
    await fs.rename(temporary, output);
  } finally {await fs.rm(temporary, {force: true});}
  const outputHash = digest(await fs.readFile(output));
  const asset = {_id: id, productExternalId: source.externalId, storageKey: `${id}/image`,
    ...decoded, createdAt: at, createdBy: actor};
  await new Asset(asset).validate();
  const stored = {...asset, migrationSourceHash: image.sha256, migrationOutputHash: outputHash};
  await fs.writeFile(path.join(directory, 'receipt.json'), JSON.stringify(stored), {mode: 0o600});
  await db.collection('media_assets').insertOne(stored, {writeConcern: {w: 'majority'}});
}

async function migrateCatalog(db, plan, roots, {offline = false, actor, afterProduct} = {}) {
  if (!offline || !text(actor) || actor.length > 200) fail('OFFLINE_MAINTENANCE_REQUIRED');
  return withReferenceWrite(async () => {
    const inspection = await inspectMigration(db, plan, roots);
    const {registry, migration, items, report} = inspection;
    if (migration?.status === 'complete') {
      await verifyMigration(db, plan, roots);
      return {...report, status: 'complete', unchanged: true};
    }
    const at = migration?.createdAt || new Date();
    const owner = migration?.actor || actor;
    const state = await db.collection('catalog_state').findOne({_id: 'catalog'});
    if (migration?.status === 'ready' && state?.activeImportId === `initial-${plan.id}`) {
      await verifyMigration(db, plan, roots);
      await db.collection('catalog_migrations').updateOne({_id: plan.id}, {$set: {status: 'complete', completedAt: new Date(), report}});
      return {...report, status: 'complete', recoveredSwitch: true};
    }
    await prepareCatalogStorage();
    await Asset.createCollection();
    await Asset.createIndexes();
    await References.createCollection();
    await db.collection('catalog_migrations').updateOne({_id: plan.id}, {$setOnInsert: {
      planHash: report.planHash, sourceHash: report.sourceHash, createdAt: at, actor: owner, status: 'preparing',
    }}, {upsert: true, writeConcern: {w: 'majority'}});
    // Journal the entire source before the first in-place mutation.
    for (const item of items) {
      await db.collection('catalog_migration_items').updateOne({_id: `${plan.id}:${item.source.externalId}`}, {$setOnInsert: {
        source: item.source, assetIds: item.gallery.map(entry => entry.assetId),
      }}, {upsert: true, writeConcern: {w: 'majority'}});
    }
    await db.collection('catalog_references').updateOne({_id: 'catalog'}, {$setOnInsert: registry}, {upsert: true});
    await db.collection('catalog_state').updateOne({_id: 'catalog'}, {$setOnInsert: {
      schemaVersion: 2, activeImportId: null, previousImportId: null, activeJobId: null,
      catalogVersion: `migration-${plan.id}`, switchedAt: null, invalidation: 'pending',
    }}, {upsert: true});
    for (const item of items) {
      for (let index = 0; index < item.images.length; index++) {
        await importImage(db, item.source, item.images[index], item.gallery[index].assetId, roots, owner, at);
      }
      if (item.row) await insertErpRow(item.row);
      if (item.current.schemaVersion !== 2) {
        const result = await db.collection('products').updateOne({_id: item.source._id, schemaVersion: {$exists: false}}, {$set: {
          schemaVersion: 2, catalogMigrationId: plan.id, draft: item.content,
          published: {revision: 1, content: item.content, publishedAt: at, publishedBy: owner}, revision: 1,
          publicationInvalidation: 'pending', createdAt: item.source.createdAt || at, createdBy: owner, updatedAt: at, updatedBy: owner,
        }}, {writeConcern: {w: 'majority'}});
        if (result.modifiedCount !== 1) fail('MIGRATION_PRODUCT_CONFLICT');
      } else {
        if (!isDeepStrictEqual(item.current.draft, item.content) || !isDeepStrictEqual(item.current.published?.content, item.content)
          || item.current.revision !== 1) fail('MIGRATION_PRODUCT_CONFLICT');
      }
      if (afterProduct) await afterProduct(item.source.externalId);
    }
    const rows = await db.collection('product_erp').find({importId: `initial-${plan.id}`}).toArray();
    if (rows.length !== items.filter(item => item.row).length || rows.some(row => {
      const {_id, ...fields} = row;
      return !isDeepStrictEqual(fields, items.find(item => item.source.externalId === row.externalId)?.row);
    })) fail('MIGRATION_ERP_CONFLICT');
    await db.collection('catalog_migrations').updateOne({_id: plan.id}, {$set: {status: 'ready'}});
    const switched = await db.collection('catalog_state').updateOne({_id: 'catalog', activeImportId: null,
      activeJobId: null, catalogVersion: `migration-${plan.id}`}, {$set: {
      activeImportId: `initial-${plan.id}`, switchedAt: at,
    }}, {writeConcern: {w: 'majority'}});
    if (switched.modifiedCount !== 1) fail('MIGRATION_STATE_CONFLICT');
    await verifyMigration(db, plan, roots);
    await db.collection('catalog_migrations').updateOne({_id: plan.id}, {$set: {status: 'complete', completedAt: new Date(), report}});
    return {...report, status: 'complete'};
  });
}

async function verifyMigration(db, plan, roots) {
  if (db !== ProductCard.db.db) fail('MIGRATION_CONNECTION_MISMATCH');
  const migration = await db.collection('catalog_migrations').findOne({_id: plan.id});
  if (!migration || migration.planHash !== fingerprint(plan)) fail('MIGRATION_PLAN_CHANGED');
  const {createCatalogReader} = require('./catalog-reader');
  const reader = await createCatalogReader({mode: 'persistent'}).pin();
  const mediaFiles = new Map((await fileInventory(roots.media)).map(file => [file.path, file]));
  for (const mapping of plan.products) {
    const journal = await db.collection('catalog_migration_items').findOne({_id: `${plan.id}:${mapping.externalId}`});
    const card = await db.collection('products').findOne({externalId: mapping.externalId});
    if (!journal || card?.schemaVersion !== 2 || card.catalogMigrationId !== plan.id
      || !isDeepStrictEqual(legacyFields(card, journal.source), legacyFields(journal.source, journal.source))) fail('MIGRATION_IDENTITY_MISMATCH');
    if (migration.status !== 'complete') {
      const attributes = [...mapping.attributes];
      if (journal.source.weight != null) attributes.push({definitionId: plan.legacyWeightDefinitionId, type: 'number', value: journal.source.weight});
      const content = {name: journal.source.name, description: journal.source.description ?? '', categoryId: mapping.categoryId,
        attributes, gallery: journal.assetIds.map(id => ({assetId: id, alt: journal.source.name}))};
      if (card.revision !== 1 || !isDeepStrictEqual(card.draft, content) || !isDeepStrictEqual(card.published?.content, content)) fail('MIGRATION_PRODUCT_CONFLICT');
    }
    const product = await reader.detail(mapping.externalId);
    const bySlug = await reader.detail(journal.source.slug || mapping.externalId);
    if (card.published ? (!product || product.id !== mapping.externalId || bySlug?.id !== product.id
      || product.slug !== (journal.source.slug || mapping.externalId)) : (product || bySlug)) fail('MIGRATION_URL_MISMATCH');
    for (const id of journal.assetIds) {
      const asset = await db.collection('media_assets').findOne({_id: id});
      if (!asset || asset.productExternalId !== mapping.externalId || mediaFiles.get(asset.storageKey)?.sha256 !== asset.migrationOutputHash) {
        fail('MIGRATION_ASSET_CONFLICT');
      }
    }
  }
  return {verified: plan.products.length, catalogVersion: reader.version};
}

module.exports = {fingerprint, migrationRegistry, legacyImages, inspectMigration, migrateCatalog, verifyMigration};
