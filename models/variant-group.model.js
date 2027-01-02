const mongoose = require('mongoose');

const nested = {strict: 'throw', _id: false};
const content = new mongoose.Schema({
  name: {type: String, default: '', maxlength: 300},
  option: {type: new mongoose.Schema({
    name: {type: String, default: '', maxlength: 100},
    unit: {type: String, default: null, maxlength: 30},
  }, nested), required: true},
  members: {type: [new mongoose.Schema({
    id: {type: String, required: true, maxlength: 200},
    label: {type: String, required: true, maxlength: 80},
  }, nested)], default: [], validate: members => members.length <= 32},
}, nested);
const schema = new mongoose.Schema({
  _id: {type: String, required: true},
  draft: {type: content, required: true},
  published: {type: new mongoose.Schema({
    revision: {type: Number, required: true, min: 1, validate: Number.isSafeInteger},
    content: {type: content, required: true},
    publishedAt: {type: Date, required: true},
    publishedBy: {type: String, required: true},
  }, nested), default: null},
  claims: {type: [String], default: []},
  revision: {type: Number, required: true, min: 1, validate: Number.isSafeInteger},
  // Retained after unpublish; draft saves never change the public version.
  publicationRevision: {type: Number, default: 0, min: 0, validate: Number.isSafeInteger},
  invalidation: {type: String, enum: ['pending', 'complete']},
  createdAt: {type: Date, required: true},
  createdBy: {type: String, required: true},
  updatedAt: {type: Date, required: true},
  updatedBy: {type: String, required: true},
}, {strict: 'throw', autoIndex: false, autoCreate: false, versionKey: false});

schema.index({claims: 1}, {name: 'variant_member_unique', unique: true,
  partialFilterExpression: {claims: {$type: 'string'}}, collation: {locale: 'simple'}});
schema.index({updatedAt: -1, _id: 1});
schema.index({invalidation: 1, publicationRevision: 1});

module.exports = mongoose.model('VariantGroup', schema, 'variant_groups');
