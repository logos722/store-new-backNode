const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: {type: String, required: true},
  productExternalId: {type: String, required: true, immutable: true, maxlength: 200},
  storageKey: {type: String, required: true, immutable: true},
  mimeType: {type: String, enum: ['image/jpeg', 'image/png', 'image/webp'], required: true},
  bytes: {type: Number, required: true, min: 1},
  width: {type: Number, required: true, min: 1},
  height: {type: Number, required: true, min: 1},
  createdAt: {type: Date, required: true},
  createdBy: {type: String, required: true},
}, {strict: 'throw', versionKey: false, autoCreate: false, autoIndex: false});

schema.index({productExternalId: 1});
module.exports = mongoose.model('MediaAsset', schema, 'media_assets');
