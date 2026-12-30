const router = require('express').Router();
const references = require('../services/catalog-references');
const {allowed, pagination, QueryError} = require('../utils/queryParameters');
const {adminError} = require('../utils/admin-http');

const handle = operation => async (req, res) => {
  try { await operation(req, res); }
  catch (error) {
    if (error instanceof QueryError) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
    if (error.status) return adminError(res, error.status, error.code, 'Catalog reference request rejected');
    return adminError(res, 503, 'STORAGE_UNAVAILABLE', 'Catalog references unavailable');
  }
};

for (const [path, kind, key] of [
  ['/categories', 'categories', 'category'],
  ['/attribute-definitions', 'definitions', 'definition'],
]) {
  router.get(path, handle(async (req, res) => {
    allowed(req.query, kind === 'categories' ? [] : ['page', 'limit']);
    const paging = kind === 'definitions' ? pagination(req.query, 20, 100) : null;
    const registry = await references.loadReferences();
    const items = registry[kind].sort((a, b) => (kind === 'categories' ? a.sortOrder - b.sortOrder : 0)
      || a.id.localeCompare(b.id));
    const envelope = {contractVersion: 1, catalogVersion: registry.version};
    if (paging) {
      const {page, limit, skip} = paging;
      return res.json({...envelope, items: items.slice(skip, skip + limit), page, limit,
        total: items.length, totalPages: Math.ceil(items.length / limit)});
    }
    res.json({...envelope, categories: items});
  }));
  for (const [method, operation] of [['post', 'create'], ['patch', 'patch'], ['delete', 'delete']]) {
    router[method](operation === 'create' ? path : path + '/:id', handle(async (req, res) => {
      allowed(req.query, []);
      const result = await references.mutateReferences(kind, operation, req.params.id, req.body, String(req.staff._id));
      if (operation === 'delete') return res.status(204).end();
      res.status(operation === 'create' ? 201 : 200).json({contractVersion: 1,
        [key]: result.item, catalogVersion: result.catalogVersion, invalidation: result.invalidation});
    }));
  }
}

module.exports = router;
