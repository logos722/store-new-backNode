const {createHash} = require('node:crypto');
const {
  ProductCard, ProductErp, CatalogState, ImportJob, ImportLease, CatalogIdentifier, ImportReportItem,
} = require('../models/catalog-storage.model');

function storageError(code) {
  return Object.assign(new Error(code), {code});
}

function requireText(value, field, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw storageError(`INVALID_${field}`);
  }
}

function productSlug(name, externalId, attempt = 0) {
  const base = name.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'product';
  const suffix = createHash('sha256').update(externalId).digest('hex').slice(0, 24);
  return `${base}--${suffix}${attempt ? `-${attempt}` : ''}`;
}

async function reserveIdentifier(identifier, externalId) {
  try {
    const reservation = await CatalogIdentifier.findOneAndUpdate(
      {_id: identifier}, {$setOnInsert: {externalId}},
      {upsert: true, returnDocument: 'after', runValidators: true},
    ).lean();
    return reservation.externalId === externalId;
  } catch (error) {
    if (error.code !== 11000) throw error;
    return (await CatalogIdentifier.findById(identifier).lean())?.externalId === externalId;
  }
}

async function requirePersistentCatalog() {
  const state = await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean();
  if (!state) throw storageError('CATALOG_NOT_INITIALIZED');
  return state;
}

async function ensureProductCard({externalId, sourceName, actor}) {
  requireText(externalId, 'EXTERNAL_ID');
  requireText(sourceName, 'SOURCE_NAME', 300);
  requireText(actor, 'ACTOR');
  await requirePersistentCatalog();
  const existing = await ProductCard.findOne({externalId}).lean();
  if (existing) {
    if (existing.schemaVersion !== 2) throw storageError('LEGACY_PRODUCT_NOT_MIGRATED');
    return existing;
  }
  if (!await reserveIdentifier(externalId, externalId)) throw storageError('IDENTIFIER_CONFLICT');

  for (let attempt = 0; attempt < 10; attempt++) {
    const slug = productSlug(sourceName, externalId, attempt);
    if (!await reserveIdentifier(slug, externalId)) continue;
    const now = new Date();
    const card = new ProductCard({
      externalId, slug, draft: {name: sourceName},
      createdAt: now, updatedAt: now, createdBy: actor, updatedBy: actor,
    });
    await card.validate();
    try {
      // Only setOnInsert: retries and concurrent imports cannot overwrite editorial content.
      return await ProductCard.findOneAndUpdate(
        {externalId}, {$setOnInsert: card.toObject()},
        {upsert: true, returnDocument: 'after', runValidators: true},
      ).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      const winner = await ProductCard.findOne({externalId}).lean();
      if (winner) return winner;
    }
  }
  throw storageError('SLUG_CONFLICT');
}

async function saveProductDraft({externalId, revision, draft, actor}) {
  requireText(externalId, 'EXTERNAL_ID');
  requireText(actor, 'ACTOR');
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER) {
    throw storageError('INVALID_REVISION');
  }
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw storageError('INVALID_DRAFT');
  const allowed = new Set(['name', 'description', 'categoryId', 'attributes', 'gallery']);
  const fields = Object.keys(draft);
  if (!fields.length || fields.some(field => !allowed.has(field))) throw storageError('INVALID_DRAFT');
  for (const field of fields) {
    const value = draft[field];
    if (['attributes', 'gallery'].includes(field)) {
      if (!Array.isArray(value) || value.length > (field === 'gallery' ? 20 : 100)) {
        throw storageError('INVALID_DRAFT');
      }
    } else if (typeof value !== 'string' && !(field === 'categoryId' && value === null)) {
      throw storageError('INVALID_DRAFT');
    }
  }
  await requirePersistentCatalog();
  const {withReferenceWrite, loadReferences, validateContent} = require('./catalog-references');
  return withReferenceWrite(async () => {
    const registry = await loadReferences();
    const current = await ProductCard.findOne({externalId, schemaVersion: 2}).lean();
    if (!current) throw storageError('PRODUCT_NOT_FOUND');
    if (draft.gallery !== undefined) await require('./media').validateGallery(externalId, draft.gallery);
    if (registry.revision > 0) validateContent({...current.draft, ...draft}, registry);
    const updates = Object.fromEntries(fields.map(field => [`draft.${field}`, draft[field]]));
    const product = await ProductCard.findOneAndUpdate(
      {externalId, schemaVersion: 2, revision},
      {$set: {...updates, updatedAt: new Date(), updatedBy: actor}, $inc: {revision: 1}},
      {returnDocument: 'after', runValidators: true},
    ).lean();
    if (!product) {
      const exists = await ProductCard.exists({externalId, schemaVersion: 2});
      throw storageError(exists ? 'REVISION_CONFLICT' : 'PRODUCT_NOT_FOUND');
    }
    return product;
  });
}

async function insertErpRow(row) {
  const document = new ProductErp(row);
  await document.validate();
  try {
    return (await document.save()).toObject();
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await ProductErp.findOne({importId: row.importId, externalId: row.externalId}).lean();
    const comparable = value => {
      const {_id, ...fields} = value;
      return Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
    };
    if (JSON.stringify(comparable(existing)) !== JSON.stringify(comparable(document.toObject()))) {
      throw storageError('ERP_SNAPSHOT_CONFLICT');
    }
    return existing;
  }
}

// Read-only preflight; errors block index creation instead of silently renaming URLs.
async function inspectCatalogIdentifiers() {
  const identifiers = new Map();
  const conflicts = [];
  const register = (identifier, externalId, kind) => {
    const previous = identifiers.get(identifier);
    if (previous && (previous.externalId !== externalId || kind === 'externalId')) {
      conflicts.push({identifier, externalIds: [previous.externalId, externalId], kind});
    } else identifiers.set(identifier, {externalId});
  };
  for await (const product of ProductCard.collection.find({}, {projection: {externalId: 1, slug: 1}})) {
    if (typeof product.externalId !== 'string' || !product.externalId.trim()) {
      conflicts.push({kind: 'invalidExternalId'});
      continue;
    }
    register(product.externalId, product.externalId, 'externalId');
    if (typeof product.slug === 'string') register(product.slug, product.externalId, 'slug');
    else if (product.slug != null) conflicts.push({kind: 'invalidSlug', externalId: product.externalId});
  }
  return {conflicts, identifiers};
}

// Explicit maintenance step, with every other catalog writer stopped (AC-23).
async function prepareCatalogStorage() {
  const {conflicts, identifiers} = await inspectCatalogIdentifiers();
  if (conflicts.length) throw storageError('LEGACY_IDENTIFIER_CONFLICT');
  for (const model of [ProductCard, ProductErp, CatalogState, ImportJob, ImportLease, CatalogIdentifier, ImportReportItem]) {
    await model.createCollection();
    await model.createIndexes();
  }
  for (const [identifier, {externalId}] of identifiers) {
    if (!await reserveIdentifier(identifier, externalId)) throw storageError('IDENTIFIER_CONFLICT');
  }
}

async function assertLegacyReplacementAllowed(db) {
  const state = await db.collection('catalog_state').findOne({_id: 'catalog', schemaVersion: {$gte: 2}});
  const card = await db.collection('products').findOne({schemaVersion: {$gte: 2}}, {projection: {_id: 1}});
  if (state || card) throw storageError('PERSISTENT_CATALOG_REPLACEMENT_FORBIDDEN');
}

module.exports = {
  productSlug, ensureProductCard, saveProductDraft, insertErpRow,
  inspectCatalogIdentifiers, prepareCatalogStorage, assertLegacyReplacementAllowed,
};
