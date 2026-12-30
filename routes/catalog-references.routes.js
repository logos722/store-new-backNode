const router = require('express').Router();
const catalog = require('../services/catalog-reader');
const {allowed, QueryError} = require('../utils/queryParameters');

const handle = operation => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    allowed(req.query, []);
    if (req.params.categoryId && (req.params.categoryId.length > 200 || !/^[A-Za-z0-9-]+$/.test(req.params.categoryId)))
      throw new QueryError('Invalid category identifier');
    const reader = await catalog.pin();
    // Same composition as products/orders; no independent persistent activation.
    if (!reader.version || !reader.tree || !reader.filters) {
      return res.status(503).json({error: {code: 'CATALOG_UNAVAILABLE', message: 'Catalog unavailable'}});
    }
    const result = await operation(reader, req);
    if (!result) return res.status(404).json({error: {code: 'CATEGORY_NOT_FOUND', message: 'Category not found'}});
    res.json({contractVersion: 1, catalogVersion: reader.version, ...result});
  } catch (error) {
    const status = error instanceof QueryError ? 400 : 503;
    res.status(status).json({error: {code: status === 400 ? 'INVALID_QUERY' : 'CATALOG_UNAVAILABLE',
      message: status === 400 ? 'Invalid query' : 'Catalog unavailable'}});
  }
};
router.get('/catalog-tree', handle(async reader => ({categories: await reader.tree()})));
router.get('/catalog-filters/:categoryId', handle((reader, req) => reader.filters(req.params.categoryId)));
module.exports = router;
