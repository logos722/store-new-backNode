const {isDeepStrictEqual} = require('node:util');
const {ProductCard, ProductErp, CatalogState} = require('../models/catalog-storage.model');
const {loadReferences, withReferenceWrite, validateContent, createReferenceContext} = require('./catalog-references');
const {validateGallery} = require('./media');
const {publicationVersion, catalogVersion} = require('./catalog-publication');
const {toMinor} = require('./order-contract');
const normalizeRu = require('../utils/normalizeRu');
const {validDraftPatch} = require('./catalog-content');

const fail = (code, status) => { throw Object.assign(new Error(code), {code, status}); };
const cardFields = 'externalId slug draft published revision updatedAt updatedBy';
const contentDto = content => ({
  name: content.name, description: content.description, categoryId: content.categoryId,
  attributes: content.attributes.map(({definitionId, type, value}) => ({definitionId, type, value})),
  gallery: content.gallery.map(({assetId, alt}) => ({assetId, alt})),
});

async function pinState() {
  const state = await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean();
  if (!state) fail('STORAGE_UNAVAILABLE', 503);
  return state;
}

async function findCard(externalId) {
  const card = await ProductCard.findOne({externalId, schemaVersion: 2}).select(cardFields).lean();
  if (!card) fail('PRODUCT_NOT_FOUND', 404);
  return card;
}

async function currentErp(state, externalId) {
  if (!state.activeImportId) return null;
  return ProductErp.findOne({importId: state.activeImportId, externalId, schemaVersion: 2}).lean();
}

function erpDto(state, erp) {
  return {
    importId: state.activeImportId, presence: erp ? 'present' : 'missing',
    ...Object.fromEntries(['sourceName', 'article', 'price', 'priceTypeId', 'currency',
      'quantity', 'unit', 'unitCode', 'groupId'].map(key => [key, erp?.[key] ?? null])),
  };
}

function summary(card, erp) {
  return {
    id: card.externalId, slug: card.slug, name: card.draft.name, article: erp?.article ?? null,
    publication: card.published ? 'published' : 'draft',
    hasUnpublishedChanges: !card.published || !isDeepStrictEqual(contentDto(card.draft), contentDto(card.published.content)),
    revision: card.revision, updatedAt: card.updatedAt, updatedBy: card.updatedBy,
    erpPresence: erp ? 'present' : 'missing',
  };
}

function detailDto(card, state, erp) {
  const {article: _article, erpPresence: _presence, name: _name, ...base} = summary(card, erp);
  return {
    contractVersion: 1, ...base, draft: contentDto(card.draft),
    published: card.published ? {
      revision: card.published.revision, content: contentDto(card.published.content),
      publishedAt: card.published.publishedAt, publishedBy: card.published.publishedBy,
    } : null,
    erp: erpDto(state, erp),
  };
}

async function detail(externalId, card) {
  const state = await pinState();
  card ||= await findCard(externalId);
  return detailDto(card, state, await currentErp(state, externalId));
}

function normalizedField(field) {
  // Mongo only guarantees ASCII $toLower. Match the shared Russian normalization.
  let value = {$toLower: {$trim: {input: {$ifNull: [field, '']}}}};
  for (const letter of 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ') {
    value = {$replaceAll: {input: value, find: letter, replacement: letter.toLowerCase()}};
  }
  return {$replaceAll: {input: value, find: 'ё', replacement: 'е'}};
}

function comparableContent(path) {
  return [`$${path}.name`, `$${path}.description`, `$${path}.categoryId`,
    {$map: {input: `$${path}.attributes`, as: 'attribute',
      in: ['$$attribute.definitionId', '$$attribute.type', '$$attribute.value']}},
    {$map: {input: `$${path}.gallery`, as: 'asset', in: ['$$asset.assetId', '$$asset.alt']}},
  ];
}

const summaryProjection = {
  _id: 0, id: '$externalId', slug: 1, name: '$draft.name', article: {$ifNull: ['$erp.article', null]},
  publication: {$cond: [{$eq: ['$published', null]}, 'draft', 'published']},
  hasUnpublishedChanges: {$or: [{$eq: ['$published', null]},
    {$ne: [comparableContent('draft'), comparableContent('published.content')]}]},
  revision: 1, updatedAt: 1, updatedBy: 1,
  erpPresence: {$cond: [{$eq: ['$erp', null]}, 'missing', 'present']},
};

function listPipeline(state, options) {
  const cardFilter = {schemaVersion: 2};
  if (options.categoryId) cardFilter['draft.categoryId'] = options.categoryId;
  if (options.publication) cardFilter.published = options.publication === 'draft' ? null : {$ne: null};
  const filters = [];
  if (options.erp) filters.push({erp: options.erp === 'present' ? {$ne: null} : null});
  if (options.q) {
    const query = normalizeRu(options.q);
    filters.push({$expr: {$or: ['$draft.name', '$externalId', '$erp.article'].map(field => ({
      $gte: [{$indexOfCP: [normalizedField(field), {$literal: query}]}, 0],
    }))}});
  }
  return [
    {$match: cardFilter},
    {$sort: {updatedAt: -1, externalId: 1}},
    {$project: {externalId: 1, slug: 1, draft: 1, published: 1, revision: 1, updatedAt: 1, updatedBy: 1}},
    {$lookup: {from: 'product_erp', localField: 'externalId', foreignField: 'externalId',
      pipeline: [{$match: {importId: state.activeImportId, schemaVersion: 2}}, {$project: {_id: 0, article: 1}}], as: 'erp'}},
    {$set: {erp: {$ifNull: [{$arrayElemAt: ['$erp', 0]}, null]}}},
    ...(filters.length ? [{$match: {$and: filters}}] : []),
    // Keep full snapshots out of the facet's single BSON result (16 MiB limit).
    {$project: summaryProjection},
    {$facet: {
      metadata: [{$count: 'total'}],
      items: [{$skip: options.skip}, {$limit: options.limit}],
    }},
  ];
}

async function list(options) {
  const state = await pinState();
  const [result] = await ProductCard.aggregate(listPipeline(state, options)).collation({locale: 'simple'});
  const total = result.metadata[0]?.total || 0;
  return {contractVersion: 1, items: result.items,
    page: options.page, limit: options.limit, total, totalPages: Math.ceil(total / options.limit)};
}

async function publish(externalId, revision, actor) {
  return withReferenceWrite(async () => {
    const state = await pinState();
    const card = await findCard(externalId);
    if (card.revision !== revision) fail('REVISION_CONFLICT', 409);
    if (!validDraftPatch(card.draft)) fail('PUBLISH_INVALID', 422);
    const registry = await loadReferences();
    validateContent(card.draft, registry, {published: true});
    await require('./variant-groups').assertMemberCategory(externalId, card.draft.categoryId);
    await validateGallery(externalId, card.draft.gallery);
    const now = new Date();
    const product = await ProductCard.findOneAndUpdate({externalId, schemaVersion: 2, revision}, {
      $set: {
        published: {revision: revision + 1, content: card.draft, publishedAt: now, publishedBy: actor},
        updatedAt: now, updatedBy: actor, publicationInvalidation: 'pending',
      },
      $inc: {revision: 1},
    }, {returnDocument: 'after', runValidators: true}).select(cardFields).lean();
    if (!product) fail('REVISION_CONFLICT', 409);
    return {contractVersion: 1, product: detailDto(product, state, await currentErp(state, externalId)),
      catalogVersion: catalogVersion(state, registry, await publicationVersion(ProductCard)), invalidation: 'pending'};
  });
}

function previewDto(card, erp, registry) {
  const content = contentDto(card.draft);
  const context = createReferenceContext(registry);
  const category = context.categoriesById.get(content.categoryId);
  const definitions = context.definitionsById;
  const gallery = content.gallery.map(asset => ({id: asset.assetId,
    url: `/api/admin/media/${encodeURIComponent(asset.assetId)}/preview`, alt: asset.alt}));
  const attributes = content.attributes.map(attribute => ({...attribute,
    ...(attribute.type === 'number' ? {unit: definitions.get(attribute.definitionId)?.unit ?? null} : {}),
  }));
  const characteristics = Object.fromEntries(attributes.map(attribute => {
    const definition = definitions.get(attribute.definitionId);
    const value = attribute.type === 'enum' ? definition?.options.find(option => option.id === attribute.value)?.label
      : attribute.type === 'bool' ? (attribute.value ? 'Да' : 'Нет')
        : attribute.type === 'number' ? `${attribute.value}${attribute.unit ? ` ${attribute.unit}` : ''}` : attribute.value;
    return [definition?.name ?? attribute.definitionId, String(value ?? '')];
  }));
  const canPurchase = !!erp && Number.isFinite(erp.price) && erp.price >= 0 && erp.price <= 1e9
    && Number.isFinite(erp.quantity) && erp.quantity >= 0 && erp.currency === 'RUB'
    && ['sourceName', 'priceTypeId', 'unit', 'unitCode'].every(key => typeof erp[key] === 'string' && erp[key].length);
  const stock = canPurchase ? erp.quantity : null;
  return {
    id: card.externalId, slug: card.slug, name: content.name, description: content.description,
    fullName: erp?.sourceName ?? null, article: erp?.article ?? null,
    price: canPurchase ? toMinor(erp.price) / 100 : null, currency: 'RUB', stock,
    unit: erp?.unit ?? null, unitCode: erp?.unitCode ?? null, groupId: erp?.groupId ?? null,
    inStock: canPurchase && stock > 0, canPurchase,
    availability: canPurchase ? (stock > 0 ? 'available' : 'on_request') : 'unavailable',
    reason: canPurchase ? null : !erp ? 'ERP_MISSING' : erp.price === null ? 'PRICE_MISSING' : 'INVALID_ERP_DATA',
    category: category?.name ?? '', categoryId: content.categoryId,
    categoryPath: context.paths.get(content.categoryId) ?? [],
    image: gallery[0]?.url ?? null, gallery, attributes, characteristics,
    publishedRevision: card.published?.revision ?? null,
  };
}

async function preview(externalId) {
  const state = await pinState();
  const card = await findCard(externalId);
  const registry = await loadReferences();
  await validateGallery(externalId, card.draft.gallery);
  return {contractVersion: 1, revision: card.revision,
    catalogVersion: catalogVersion(state, registry, await publicationVersion(ProductCard)),
    product: previewDto(card, await currentErp(state, externalId), registry)};
}

module.exports = {detail, list, publish, preview, listPipeline};
