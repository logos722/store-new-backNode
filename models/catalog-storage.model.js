const mongoose = require('mongoose');

const schemaOptions = {strict: 'throw', _id: false};
const contentSchema = new mongoose.Schema({
  name: {type: String, default: '', maxlength: 300},
  description: {type: String, default: '', maxlength: 20000},
  categoryId: {type: String, default: null, maxlength: 200},
  attributes: {type: [new mongoose.Schema({
    definitionId: {type: String, required: true},
    type: {type: String, enum: ['text', 'number', 'enum', 'bool'], required: true},
    value: {type: mongoose.Schema.Types.Mixed, required: true},
  }, schemaOptions)], default: [], validate: {
    validator: values => values.length <= 100 && values.every(value => value != null)
      && new Set(values.map(value => value.definitionId)).size === values.length,
    message: 'Attributes must have unique definition IDs and at most 100 entries',
  }},
  gallery: {type: [new mongoose.Schema({
    assetId: {type: String, required: true},
    alt: {type: String, default: '', maxlength: 300},
  }, schemaOptions)], default: [], validate: {
    validator: values => values.length <= 20 && values.every(value => value != null)
      && new Set(values.map(value => value.assetId)).size === values.length,
    message: 'Gallery must have unique asset IDs and at most 20 entries',
  }},
}, schemaOptions);

const publishedSchema = new mongoose.Schema({
  revision: {type: Number, required: true, min: 1, validate: Number.isSafeInteger},
  content: {type: contentSchema, required: true},
  publishedAt: {type: Date, required: true},
  publishedBy: {type: String, required: true},
}, schemaOptions);

// A second view of products: old fields survive updates, but cannot be written here.
// Index creation is explicit, never a side effect of importing a model/app.
const storageOptions = {strict: 'throw', autoIndex: false, autoCreate: false, versionKey: false};
const productCardSchema = new mongoose.Schema({
  externalId: {type: String, required: true, immutable: true, maxlength: 200},
  slug: {type: String, required: true, immutable: true},
  schemaVersion: {type: Number, enum: [2], default: 2, required: true, immutable: true},
  draft: {type: contentSchema, required: true},
  published: {type: publishedSchema, default: null},
  publicationInvalidation: {type: String, enum: ['pending', 'complete']},
  revision: {type: Number, default: 1, required: true, min: 1, validate: Number.isSafeInteger},
  createdAt: {type: Date, required: true},
  createdBy: {type: String, required: true},
  updatedAt: {type: Date, required: true},
  updatedBy: {type: String, required: true},
}, storageOptions);
productCardSchema.index({externalId: 1}, {unique: true});
productCardSchema.index({schemaVersion: 1, updatedAt: -1, externalId: 1});
productCardSchema.index({schemaVersion: 1, publicationInvalidation: 1, 'published.revision': 1});
productCardSchema.index({slug: 1}, {
  name: 'catalog_slug_unique', unique: true,
  partialFilterExpression: {slug: {$type: 'string'}}, collation: {locale: 'simple'},
});

const finiteNonnegative = {type: Number, required: true, min: 0, validate: Number.isFinite};
const productErpSchema = new mongoose.Schema({
  schemaVersion: {type: Number, enum: [2], default: 2, required: true},
  importId: {type: String, required: true},
  externalId: {type: String, required: true},
  sourceName: {type: String, required: true},
  article: {type: String, default: null},
  price: {type: Number, min: 0,
    required() { return this.price !== null; },
    validate: value => value === null || Number.isFinite(value)},
  priceTypeId: {type: String, required: true},
  currency: {type: String, enum: ['RUB'], required: true},
  quantity: finiteNonnegative,
  unit: {type: String, required: true},
  unitCode: {type: String, required: true},
  groupId: {type: String, default: null},
}, storageOptions);
productErpSchema.index({importId: 1, externalId: 1}, {unique: true});

const catalogStateSchema = new mongoose.Schema({
  _id: {type: String, enum: ['catalog'], default: 'catalog'},
  schemaVersion: {type: Number, enum: [2], default: 2, required: true},
  activeImportId: {type: String, default: null},
  previousImportId: {type: String, default: null},
  activeJobId: {type: String, default: null},
  catalogVersion: {type: String, required: true},
  switchedAt: {type: Date, default: null},
  invalidation: {type: String, enum: ['pending', 'complete']},
  applyFence: {type: Number},
  applyOwner: {type: String},
  applyUntil: {type: Date},
}, storageOptions);

const importJobSchema = new mongoose.Schema({
  _id: {type: String, required: true},
  schemaVersion: {type: Number, enum: [2], default: 2, required: true},
  state: {type: String, required: true,
    enum: ['uploaded', 'validating', 'ready', 'applying', 'applied', 'failed', 'cancelled']},
  revision: {type: Number, default: 1, required: true, min: 1, validate: Number.isSafeInteger},
  createdAt: {type: Date, required: true},
  createdBy: {type: String, required: true},
  updatedAt: {type: Date, required: true},
  baseImportId: {type: String, default: null},
  reportVersion: {type: String, default: null},
  reviewId: {type: String, default: null},
  reviewedBy: {type: String, default: null},
  report: {type: mongoose.Schema.Types.Mixed, default: null},
  archiveChecksum: {type: String, required: true},
  archiveBytes: {type: Number, min: 1, validate: Number.isSafeInteger},
  extractedBytes: {type: Number, min: 0, validate: Number.isSafeInteger},
  extractedFiles: {type: Number, min: 0, validate: Number.isSafeInteger},
  storageKey: {type: String, required: true},
  leaseOwner: {type: String, default: null},
  leaseUntil: {type: Date, default: null},
  heartbeatAt: {type: Date, default: null},
  attempts: {type: Number, default: 0, min: 0, validate: Number.isSafeInteger},
  priceTypeId: {type: String, default: null},
  validation: {type: new mongoose.Schema({
    products: {type: Number, required: true},
    errorCount: {type: Number, required: true},
    warningCount: {type: Number, required: true},
  }, schemaOptions), default: null},
  errorCode: {type: String, default: null},
  history: {type: [new mongoose.Schema({
    state: {type: String, required: true},
    at: {type: Date, required: true},
    actor: {type: String, required: true},
    code: {type: String, default: null},
  }, schemaOptions)], default: []},
  result: {type: new mongoose.Schema({
    activeImportId: {type: String, required: true},
    appliedAt: {type: Date, required: true},
    catalogVersion: {type: String},
    invalidation: {type: String, enum: ['pending', 'complete']},
  }, schemaOptions), default: null},
}, storageOptions);
importJobSchema.index({state: 1, leaseUntil: 1});
importJobSchema.index({createdAt: -1, _id: 1});

// The built-in unique _id index serializes all import executors, even before
// explicit maintenance index preparation. No TTL: expiry is checked by CAS.
const importLeaseSchema = new mongoose.Schema({
  _id: {type: String, enum: ['import-worker'], required: true},
  owner: {type: String, default: null},
  until: {type: Date, default: null},
  fence: {type: Number, default: 0},
}, storageOptions);

// One namespace for IDs and slugs, including reservations after interrupted creation.
const identifierSchema = new mongoose.Schema({
  _id: {type: String, required: true},
  externalId: {type: String, required: true},
}, storageOptions);

module.exports = {
  ImportReportItem: mongoose.model('ImportReportItem', new mongoose.Schema({
    _id: {type: String, required: true},
    reportVersion: {type: String, required: true},
    createdAt: {type: Date},
    position: {type: Number, required: true},
    item: {type: mongoose.Schema.Types.Mixed, required: true},
    row: {type: mongoose.Schema.Types.Mixed, default: null},
  }, storageOptions).index({reportVersion: 1, position: 1}, {unique: true}), 'import_report_items'),
  ProductCard: mongoose.model('ProductCard', productCardSchema, 'products'),
  ProductErp: mongoose.model('ProductErp', productErpSchema, 'product_erp'),
  CatalogState: mongoose.model('CatalogState', catalogStateSchema, 'catalog_state'),
  ImportJob: mongoose.model('ImportJob', importJobSchema, 'import_jobs'),
  ImportLease: mongoose.model('ImportLease', importLeaseSchema, 'import_leases'),
  CatalogIdentifier: mongoose.model('CatalogIdentifier', identifierSchema, 'catalog_identifiers'),
};
