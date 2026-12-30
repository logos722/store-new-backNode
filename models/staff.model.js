const mongoose = require('mongoose');

// Staff identities are deliberately separate from public buyer registration/JWTs.
const staffSchema = new mongoose.Schema({
  email: {type: String, required: true, unique: true, trim: true, lowercase: true},
  name: {type: String, required: true, maxlength: 200},
  password: {type: String, required: true, select: false},
  role: {type: String, enum: ['staff', 'admin'], required: true},
  active: {type: Boolean, default: true, required: true},
  sessionVersion: {type: Number, default: 1, min: 1, required: true},
}, {timestamps: true, collection: 'staff_accounts'});

const sessionSchema = new mongoose.Schema({
  // Only a digest of the opaque cookie is stored. The cookie never enters a DTO.
  _id: {type: String, required: true},
  staffId: {type: mongoose.Schema.Types.ObjectId, required: true, index: true},
  sessionVersion: {type: Number, required: true},
  csrfToken: {type: String, required: true},
  expiresAt: {type: Date, required: true, expires: 0},
}, {timestamps: true, collection: 'staff_sessions'});

module.exports = {
  Staff: mongoose.model('Staff', staffSchema),
  StaffSession: mongoose.model('StaffSession', sessionSchema),
};
