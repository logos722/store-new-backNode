const Product = require('../models/product.model');
const {ProductCard, CatalogState} = require('../models/catalog-storage.model');
const {host} = require('../constants/url');
const {toMinor} = require('./order-contract');
const {publicationVersion, catalogVersion} = require('./catalog-publication');
const {variantsEnabled, variantsVersion, pinVariants, identity, groupDto, collapseVariants} = require('./catalog-variants');

class CatalogUnavailable extends Error {
  constructor() { super('Catalog unavailable'); this.code = 'CATALOG_UNAVAILABLE'; }
}

// Until the coordinated cutover, migrated cards must never fall back to legacy fields.
const legacyVisibility = {schemaVersion: {$exists: false}};
const legacyFields = 'externalId slug name fullName description price currency quantity unit unitCode groupId category image weight';
const legacyImage = image => image ? `${host}/images/${image.replace(/^\//, '')}` : null;

function legacyDto(product) {
  return {
    id: product.externalId, slug: product.slug || product.externalId, name: product.name,
    fullName: product.fullName ?? null, description: product.description ?? '',
    price: product.price ?? null, stock: product.quantity ?? null,
    currency: product.currency ?? null, unit: product.unit ?? null, unitCode: product.unitCode ?? null,
    groupId: product.groupId ?? null, category: product.category ?? '',
    image: legacyImage(product.image), inStock: product.quantity > 0,
    characteristics: product.weight == null ? {} : {Вес: String(product.weight)},
  };
}

function publicDto(product) {
  const content = product.published.content;
  if (typeof product.category !== 'string' || !Array.isArray(product.categoryPath)
    || !product.categoryPath.length || product.categoryPath.at(-1) !== content.categoryId
    || !Array.isArray(product.gallery) || !Array.isArray(product.attributes))
    throw new CatalogUnavailable();
  const gallery = (product.gallery || []).map(asset => ({id: asset.id, url: asset.url, alt: asset.alt}));
  return {
    id: product.externalId, slug: product.slug || product.externalId, name: content.name,
    fullName: product.erp?.sourceName ?? null, description: content.description || '',
    article: product.erp?.article ?? null, price: product.price, currency: 'RUB',
    stock: product.quantity, unit: product.erp?.unit ?? null, unitCode: product.erp?.unitCode ?? null,
    inStock: product.canPurchase && product.quantity > 0,
    availability: product.canPurchase ? (product.quantity > 0 ? 'available' : 'on_request') : 'unavailable',
    canPurchase: product.canPurchase, reason: product.reason,
    groupId: product.erp?.groupId ?? null, category: product.category,
    categoryId: content.categoryId, categoryPath: product.categoryPath,
    image: gallery[0]?.url ?? null, gallery,
    attributes: (product.attributes || []).map(value => ({
      definitionId: value.definitionId, type: value.type, value: value.value,
      ...(value.type === 'number' ? {unit: value.unit ?? null} : {}),
    })),
    characteristics: product.characteristics || {}, publishedRevision: product.published.revision,
  };
}

function catalogFilter(options, groupId) {
  const filter = {};
  if (groupId !== undefined) filter.groupId = groupId;
  if (options.category !== undefined) filter.category = options.category;
  if (options.categories) filter.category = {$in: options.categories};
  if (options.minPrice !== undefined || options.maxPrice !== undefined) {
    filter.price = {$ne: null};
    if (options.minPrice !== undefined) filter.price.$gte = options.minPrice;
    if (options.maxPrice !== undefined) filter.price.$lte = options.maxPrice;
  }
  if (options.inStock) filter.quantity = {$gt: 0};
  return filter;
}

function normalizedSearch(field) {
  // Mongo $toLower guarantees ASCII only. Normalize Cyrillic explicitly as normalizeRu does.
  const stringValue = {$cond: [{$eq: [{$type: field}, 'string']}, field, '']};
  let expression = {$toLower: {$trim: {input: stringValue}}};
  for (const letter of 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ') {
    expression = {$replaceAll: {input: expression, find: letter, replacement: letter.toLowerCase()}};
  }
  return {$replaceAll: {input: expression, find: 'ё', replacement: 'е'}};
}

function createCatalogReader({mode = 'legacy', variants = false, groupModel, references = require('./catalog-reference-reader').createReferenceReader(), stateModel = CatalogState,
  cardModel = ProductCard, legacyModel = Product} = {}) {
  async function pin() {
    if (mode === 'legacy') return legacyReader(legacyModel);
    if (mode !== 'persistent' || typeof references?.pin !== 'function') throw new CatalogUnavailable();
    // Exactly one pointer read. No subsequent query reads catalog_state.
    const state = await stateModel.findById('catalog').lean();
    if (state?.schemaVersion !== 2 || !state.activeImportId || !state.catalogVersion)
      throw new CatalogUnavailable();
    // The writer may select only complete immutable snapshots. Keep old snapshots
    // until readers finish; AC-09 owns readiness validation and retention.
    const referenceReader = await references.pin({
      activeImportId: state.activeImportId, catalogVersion: state.catalogVersion,
    });
    if (!Array.isArray(referenceReader?.stages) || typeof referenceReader.categoryMatch !== 'function')
      throw new CatalogUnavailable();
    const publication = await publicationVersion(cardModel);
    const groups = await pinVariants({enabled: variants, model: groupModel});
    return persistentReader(cardModel, state, referenceReader, publication, groups);
  }
  return {pin};
}

function legacyReader(model) {
  const visible = filter => ({...filter, ...legacyVisibility});
  return {
    version: null,
    async detail(identifier) {
      const byId = await model.findOne(visible({externalId: identifier})).select(legacyFields).lean();
      const product = byId || await model.findOne(visible({slug: identifier})).select(legacyFields).lean();
      return product ? legacyDto(product) : null;
    },
    async page(options, groupId) {
      const filter = visible(catalogFilter(options, groupId));
      const total = await model.countDocuments(filter);
      const products = await model.find(filter).select(legacyFields).sort(options.sort)
        .skip(options.skip).limit(options.limit).lean();
      return {total, products: products.map(legacyDto)};
    },
    async search(prefix, options) {
      const products = await model.find(visible({$or: [{name_search: prefix}, {fullName_search: prefix}]}))
        .select(legacyFields).sort({name: 1, externalId: 1, _id: 1})
        .skip(options.skip).limit(options.limit).lean();
      return products.map(legacyDto);
    },
    categories: () => model.distinct('category', visible({category: {$nin: [null, '']}})),
    async orderProducts(ids) {
      return model.find(visible({externalId: {$in: ids}})).lean();
    },
  };
}

function persistentReader(model, state, references, publication, groups) {
  // references supplies read-only aggregation stages from AC-04/11. They use
  // published.content exclusively, never draft or mutable ERP pointers.
  const published = {
    schemaVersion: 2,
    'published.revision': {$gte: 1},
    'published.content.name': {$type: 'string', $ne: ''},
  };
  const joinErp = [
    {$lookup: {from: 'product_erp', localField: 'externalId', foreignField: 'externalId',
      pipeline: [{$match: {importId: state.activeImportId, schemaVersion: 2}},
        {$project: {_id: 0, sourceName: 1, article: 1, price: 1, currency: 1, quantity: 1,
          unit: 1, unitCode: 1, groupId: 1, priceTypeId: 1}}], as: 'erp'}},
    {$set: {erp: {$arrayElemAt: ['$erp', 0]}}},
    {$set: {canPurchase: {$and: [
      {$isNumber: '$erp.price'}, {$gte: ['$erp.price', 0]}, {$lte: ['$erp.price', 1e9]},
      {$isNumber: '$erp.quantity'}, {$gte: ['$erp.quantity', 0]}, {$lte: ['$erp.quantity', Number.MAX_VALUE]},
      {$eq: ['$erp.currency', 'RUB']},
      {$eq: [{$type: '$erp.sourceName'}, 'string']}, {$ne: ['$erp.sourceName', '']},
      {$eq: [{$type: '$erp.priceTypeId'}, 'string']}, {$ne: ['$erp.priceTypeId', '']},
      {$eq: [{$type: '$erp.unit'}, 'string']}, {$ne: ['$erp.unit', '']},
      {$eq: [{$type: '$erp.unitCode'}, 'string']}, {$ne: ['$erp.unitCode', '']},
    ]}}},
    {$set: {
      price: {$cond: ['$canPurchase', '$erp.price', null]},
      quantity: {$cond: ['$canPurchase', '$erp.quantity', null]},
      reason: {$cond: ['$canPurchase', null,
        {$cond: [{$eq: [{$type: '$erp'}, 'missing']}, 'ERP_MISSING',
          {$cond: [{$eq: [{$type: '$erp.price'}, 'null']}, 'PRICE_MISSING', 'INVALID_ERP_DATA']}]}]},
      name: '$published.content.name',
    }},
  ];
  const base = (filter = {}) => [
    {$match: {$and: [published, filter]}},
    {$project: {_id: 1, externalId: 1, slug: 1, published: {revision: 1, content: 1}}},
    ...joinErp,
    ...references.stages,
    ...groups.stages,
  ];
  const aggregate = pipeline => model.aggregate(pipeline).collation({locale: 'simple'});
  const dto = product => {
    const result = publicDto(product);
    if (result.price !== null) result.price = toMinor(result.price) / 100;
    if (result.reason === 'INVALID_ERP_DATA') console.error('Catalog contains invalid active ERP data');
    return result;
  };
  const listingDto = product => ({...dto(product),
    ...(product.variant ? {variantGroup: groupDto(product.variant)} : {})});
  const distinctCount = field => [
    {$group: {_id: {value: field, product: identity}}},
    {$group: {_id: '$_id.value', count: {$sum: 1}}},
  ];
  const listingStages = groups.enabled ? collapseVariants : [];
  const displayName = {$ifNull: ['$variant.name', '$name']};
  return {
    version: variantsVersion(catalogVersion(state, references, publication), groups.revision, groups.enabled),
    async tree() {
      if (!Array.isArray(references.categories)) throw new CatalogUnavailable();
      const counts = await aggregate([...base(), {$unwind: '$categoryPath'}, ...distinctCount('$categoryPath')]);
      const byId = new Map(counts.map(row => [row._id, row.count]));
      return references.categories.map(category => ({...category, productCount: byId.get(category.id) || 0}))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    },
    async filters(identifier) {
      const categoryMatch = await references.categoryMatch(identifier);
      if (!categoryMatch) return null;
      if (!Array.isArray(references.definitions)) throw new CatalogUnavailable();
      const [result] = await aggregate([...base(categoryMatch), {$facet: {
        price: [{$match: {price: {$ne: null}}}, {$group: {_id: null, min: {$min: '$price'}, max: {$max: '$price'}}}],
        categories: [...distinctCount({id: '$published.content.categoryId', name: '$category'}),
          {$sort: {'_id.id': 1}}],
        attributes: [{$unwind: '$attributes'}, {$match: {'attributes.definitionId': {
          $in: references.definitions.map(definition => definition.id),
        }}}, ...distinctCount({id: '$attributes.definitionId', value: '$attributes.value'}),
          {$sort: {'_id.id': 1, '_id.value': 1}}],
      }}]);
      const selectedId = references.resolveCategory?.(identifier);
      const attributes = references.definitions.flatMap(definition => {
        const values = result.attributes.filter(row => row._id.id === definition.id)
          .map(row => ({value: row._id.value, count: row.count}));
        return values.length ? [{definitionId: definition.id, type: definition.type,
          ...(definition.type === 'number' ? {unit: definition.unit} : {}), values}] : [];
      });
      return {categoryId: selectedId || identifier,
        price: {min: result.price[0]?.min ?? null, max: result.price[0]?.max ?? null},
        categories: result.categories.map(row => ({...row._id, count: row.count})), attributes};
    },
    async detail(identifier) {
      let products = await aggregate([...base({externalId: identifier}), {$limit: 1}]);
      if (!products.length) products = await aggregate([...base({slug: identifier}), {$limit: 1}]);
      if (!products.length) return null;
      const result = dto(products[0]);
      const group = groups.byMember.get(result.id);
      if (!group) return result;
      const members = await aggregate(base({externalId: {$in: group.members.map(member => member.id)}}));
      const byId = new Map(members.map(product => [product.externalId, dto(product)]));
      return {...result, variantGroup: groupDto(group), variants: group.members.flatMap(member => {
        const product = byId.get(member.id);
        return product ? [{id: product.id, slug: product.slug, label: member.label,
          availability: product.availability}] : [];
      })};
    },
    async page(options, category) {
      const filter = catalogFilter(options);
      const categoryMatch = category === undefined ? {} : await references.categoryMatch(category);
      if (categoryMatch === null) return {total: 0, products: [], unknownCategory: true};
      // An omitted category is the full SKU feed, used by /api/product/sitemap.
      const listing = category !== undefined;
      const sort = Object.fromEntries(Object.entries(options.sort).map(([field, direction]) =>
        [listing && field === 'name' ? 'displayName' : field, direction]));
      const sortStages = Object.hasOwn(sort, 'price')
        ? [{$set: {priceMissing: {$cond: [{$eq: ['$price', null]}, 1, 0]}}},
          {$sort: {priceMissing: 1, ...sort}}]
        : [{$sort: sort}];
      const [result] = await aggregate([...base(categoryMatch), {$match: filter},
        ...(listing ? listingStages : []), {$set: {displayName}}, {$facet: {
        metadata: [{$count: 'total'}],
        products: [...sortStages, {$skip: options.skip}, {$limit: options.limit}],
      }}]);
      return {total: result.metadata[0]?.total || 0, products: result.products.map(listing ? listingDto : dto)};
    },
    async search(prefix, options) {
      // Publication owns the name: legacy search fields and ERP names cannot expose drafts.
      const products = await aggregate([...base(), {$set: {
        searchName: normalizedSearch('$name'), searchFullName: normalizedSearch('$erp.sourceName'),
        searchGroupName: normalizedSearch('$variant.name'),
      }}, {$match: {$or: [{searchName: prefix}, {searchFullName: prefix}, {searchGroupName: prefix}]}},
        ...listingStages, {$set: {displayName}},
        {$sort: {displayName: 1, externalId: 1, _id: 1}},
        {$skip: options.skip}, {$limit: options.limit}]);
      return products.map(listingDto);
    },
    async categories() {
      const values = await aggregate([...base(), {$match: {category: {$type: 'string', $ne: ''}}},
        {$group: {_id: '$category'}}, {$sort: {_id: 1}}]);
      return values.map(value => value._id);
    },
    async orderProducts(ids) {
      const products = await aggregate([...base({externalId: {$in: ids}})]);
      return products.map(product => ({...dto(product), externalId: product.externalId,
        quantity: product.quantity}));
    },
  };
}

// One process-level choice is shared by public controllers, references and new
// orders. Replaying a saved order still precedes catalog lookup in its controller.
function createConfiguredCatalogReader(env = process.env) {
  const mode = env.CATALOG_READER_MODE || 'legacy';
  if (!['legacy', 'persistent'].includes(mode)) throw Object.assign(new Error('CATALOG_READER_CONFIGURATION'), {code: 'CATALOG_READER_CONFIGURATION'});
  const reader = createCatalogReader({mode, variants: variantsEnabled(env)});
  return {async pin() {
    if (mode === 'persistent' && !await CatalogState.db.db.collection('catalog_migrations').findOne({status: 'complete'}, {projection: {_id: 1}})) {
      throw new CatalogUnavailable();
    }
    return reader.pin();
  }};
}

module.exports = {...createConfiguredCatalogReader(), createCatalogReader, createConfiguredCatalogReader, CatalogUnavailable};
