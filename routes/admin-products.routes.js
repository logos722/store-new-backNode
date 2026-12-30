const router = require('express').Router();
const products = require('../services/admin-products');
const {saveProductDraft} = require('../services/catalog-storage');
const input = require('../services/catalog-content');
const {allowed, scalar, pagination, QueryError} = require('../utils/queryParameters');
const {adminError} = require('../utils/admin-http');

const handle = operation => async (req, res) => {
  try {
    if (req.params.externalId !== undefined && !input.id(req.params.externalId)) {
      return adminError(res, 400, 'INVALID_QUERY', 'Invalid product ID');
    }
    await operation(req, res);
  } catch (error) {
    if (error instanceof QueryError) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
    const status = error.status || {PRODUCT_NOT_FOUND: 404, REVISION_CONFLICT: 409}[error.code] || 503;
    return adminError(res, status, status === 503 ? 'STORAGE_UNAVAILABLE' : error.code, 'Product request rejected');
  }
};

router.get('/products', handle(async (req, res) => {
  allowed(req.query, ['page', 'limit', 'q', 'categoryId', 'publication', 'erp']);
  const options = pagination(req.query, 20, 100);
  for (const key of ['q', 'categoryId', 'publication', 'erp']) {
    const value = scalar(req.query, key);
    if (value === undefined) continue;
    if (!value || value.length > 200
      || (key === 'publication' && !['draft', 'published'].includes(value))
      || (key === 'erp' && !['present', 'missing'].includes(value))) throw new QueryError('Invalid filter');
    options[key] = value;
  }
  res.json(await products.list(options));
}));

router.get('/products/:externalId', handle(async (req, res) => {
  allowed(req.query, []);
  res.json(await products.detail(req.params.externalId));
}));

router.get('/products/:externalId/preview', handle(async (req, res) => {
  allowed(req.query, []);
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.json(await products.preview(req.params.externalId));
}));

for (const publish of [false, true]) {
  router[publish ? 'post' : 'patch'](`/products/:externalId${publish ? '/publish' : ''}`, handle(async (req, res) => {
    allowed(req.query, []);
    if (!input.fields(req.body, publish ? ['revision'] : ['revision', 'draft'])
      || !input.revision(req.body.revision) || (!publish && !input.validDraftPatch(req.body.draft))) {
      return adminError(res, 400, 'INVALID_BODY', 'Invalid product mutation');
    }
    const externalId = req.params.externalId;
    const actor = String(req.staff._id);
    if (publish) return res.json(await products.publish(externalId, req.body.revision, actor));
    const card = await saveProductDraft({externalId, revision: req.body.revision, draft: req.body.draft, actor});
    res.json(await products.detail(externalId, card));
  }));
}

module.exports = router;
