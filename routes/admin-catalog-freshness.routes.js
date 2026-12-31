const router = require('express').Router();
const {getCatalogFreshness} = require('../services/catalog-invalidation');
const {adminError} = require('../utils/admin-http');

router.get('/catalog-freshness', async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
  try {
    return res.json(await getCatalogFreshness());
  } catch {
    return adminError(res, 503, 'CATALOG_UNAVAILABLE', 'Catalog freshness unavailable');
  }
});

module.exports = router;
