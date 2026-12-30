const bcrypt = require('bcryptjs');
const {body, validationResult} = require('express-validator');
const {Staff} = require('../models/staff.model');

const BOOTSTRAP_ID = '000000000000000000000001';

async function normalizeStaffEmail(email) {
  const request = {body: {email}};
  await body('email').isString().bail().trim().isLength({max: 254}).isEmail().toLowerCase().run(request);
  if (!validationResult(request).isEmpty()) throw new Error('Invalid email');
  return request.body.email;
}

function validateStaffPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password must contain at least 12 characters and at most 72 UTF-8 bytes');
  }
}

async function authenticateAdmin(email, password) {
  const actor = await Staff.findOne({email: await normalizeStaffEmail(email)}).select('+password').lean();
  if (!actor || !actor.active || actor.role !== 'admin' || !(await bcrypt.compare(password, actor.password))) {
    throw new Error('Admin authentication required');
  }
  return actor;
}

async function changeStaffAccess(options, {actor, password} = {}) {
  const email = await normalizeStaffEmail(options.email);
  if (['bootstrap', 'create', 'reset-password'].includes(options.command)) validateStaffPassword(password);
  if (['bootstrap', 'create'].includes(options.command) &&
      (typeof options.name !== 'string' || !options.name.trim() || options.name.trim().length > 200)) {
    throw new Error('Name must contain 1..200 characters');
  }
  if (options.command === 'bootstrap') {
    if (!options.confirmed || await Staff.exists({})) throw new Error('Bootstrap unavailable');
    const hash = await bcrypt.hash(password, 12);
    // Fixed _id makes concurrent first-admin attempts mutually exclusive without transactions.
    await Staff.create({_id: BOOTSTRAP_ID, email, name: options.name.trim(), password: hash,
      role: 'admin', active: true, sessionVersion: 1});
    return;
  }
  const currentActor = actor && await Staff.findOne({
    _id: actor._id, active: true, role: 'admin', sessionVersion: actor.sessionVersion,
  }).lean();
  if (!currentActor) throw new Error('Admin authentication required');
  if (options.command === 'create') {
    if (!['staff', 'admin'].includes(options.role)) throw new Error('Invalid staff role');
    const hash = await bcrypt.hash(password, 12);
    await Staff.create({email, name: options.name.trim(), password: hash,
      role: options.role, active: true, sessionVersion: 1});
    return;
  }
  const target = await Staff.findOne({email}).lean();
  if (!target) throw new Error('Staff account unavailable');
  if (options.command === 'block' && String(target._id) === String(actor._id)) {
    throw new Error('Use another active admin to block this account');
  }
  const changes = {};
  if (options.command === 'reset-password') changes.password = await bcrypt.hash(password, 12);
  else if (options.command === 'block') changes.active = false;
  else if (options.command === 'unblock') changes.active = true;
  else if (options.command !== 'revoke') throw new Error('Unknown staff operation');
  // CAS avoids overwriting concurrent access changes. Old sessions fail immediately
  // by version, even if they are created by an in-flight password comparison.
  const result = await Staff.updateOne({_id: target._id, sessionVersion: target.sessionVersion}, {
    $set: changes, $inc: {sessionVersion: 1},
  }, {runValidators: true});
  if (result.modifiedCount !== 1) throw new Error('Access changed concurrently; retry');
}

module.exports = {normalizeStaffEmail, validateStaffPassword, authenticateAdmin, changeStaffAccess};
