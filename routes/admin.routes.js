const express = require('express');
const {body, validationResult} = require('express-validator');
const {rateLimit} = require('express-rate-limit');
const ctrl = require('../controllers/admin-session.controller');
const {requireStaff, requireStaffCsrf} = require('../middleware/staff.middleware');
const {allowedOrigin, cookieOptions} = require('../services/staff-session');
const {adminError, adminHeaders} = require('../utils/admin-http');

const router = express.Router();
router.use(adminHeaders);
router.use((req, res, next) => {
  if (cookieOptions().secure && !req.secure) {
    return adminError(res, 403, 'FORBIDDEN', 'HTTPS required');
  }
  next();
});

const loginLimit = rateLimit({
  windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (_req, res) => adminError(res, 429, 'RATE_LIMITED', 'Too many login attempts'),
});
router.post('/session', loginLimit, (req, res, next) => {
  if (!allowedOrigin(req)) return adminError(res, 403, 'CSRF_INVALID', 'Invalid request origin');
  next();
}, express.json({limit: '4kb'}), [
  body('email').isString().bail().trim().isLength({max: 254}).isEmail().toLowerCase(),
  body('password').isString().bail().isLength({min: 1, max: 72})
    .custom(value => Buffer.byteLength(value, 'utf8') <= 72),
], (req, res, next) => {
  if (!validationResult(req).isEmpty() || !req.body || Array.isArray(req.body) ||
      Object.keys(req.body).some(key => !['email', 'password'].includes(key)) ||
      Object.keys(req.query).length) {
    return adminError(res, 400, 'INVALID_BODY', 'Invalid login request');
  }
  next();
}, ctrl.login);

// Every current and future admin operation passes through this boundary.
// Mount product/category/media/import routers BELOW it, never directly in app.js.
router.use(requireStaff, requireStaffCsrf);
router.use(require('./admin-media.routes'));
router.use(require('./admin-imports.routes'));
router.use(express.json({limit: '256kb'}));
router.get('/me', (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
  return ctrl.me(req, res);
});
router.delete('/session', ctrl.logout);
router.use(require('./admin-products.routes'));
router.use(require('./admin-variant-groups.routes'));
router.use(require('./admin-catalog-references.routes'));
router.use(require('./admin-catalog-freshness.routes'));
router.use((_req, res) => adminError(res, 404, 'NOT_FOUND', 'Admin route not found'));
router.use((error, _req, res, _next) => {
  if (error.type === 'entity.too.large') return adminError(res, 413, 'UPLOAD_TOO_LARGE', 'Request too large');
  if (error.type === 'entity.parse.failed') return adminError(res, 400, 'INVALID_BODY', 'Invalid JSON');
  return adminError(res, 500, 'INTERNAL_ERROR', 'Admin request failed');
});

module.exports = router;
