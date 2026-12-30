const mongoose = require('mongoose');

// One bounded document makes tree/namespace changes atomic on standalone Mongo.
// Service validation precedes every CAS; Mixed preserves exact scalar types.
const schema = new mongoose.Schema({
  _id: {type: String, default: 'catalog', enum: ['catalog']},
  revision: {type: Number, required: true},
  version: {type: String, required: true},
  categories: {type: [mongoose.Schema.Types.Mixed], default: []},
  definitions: {type: [mongoose.Schema.Types.Mixed], default: []},
  invalidation: {type: String, enum: ['pending', 'complete'], required: true},
}, {strict: 'throw', versionKey: false, autoCreate: false, autoIndex: false});

module.exports = mongoose.model('CatalogReferences', schema, 'catalog_references');
module.exports.WriteLock = mongoose.model('CatalogReferenceWriteLock', new mongoose.Schema({
  _id: String, owner: String, createdAt: Date,
}, {versionKey: false, autoCreate: false, autoIndex: false}), 'catalog_reference_write_lock');
