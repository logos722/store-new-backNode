const router = require('express').Router();
const groups = require('../services/variant-groups');
const {allowed, scalar, pagination, QueryError} = require('../utils/queryParameters');
const {adminError} = require('../utils/admin-http');

const handle = operation => async (req, res) => {
  try {await operation(req, res);}
  catch (error) {
    if (error instanceof QueryError) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
    const status = error.status || 503;
    return res.status(status).json({error: {
      code: status === 503 ? 'STORAGE_UNAVAILABLE' : error.code,
      message: 'Variant group request rejected', ...(error.fields ? {fields: error.fields} : {}),
    }});
  }
};

router.get('/variant-groups', handle(async (req, res) => {
  allowed(req.query, ['page', 'limit', 'q']);
  const options = pagination(req.query, 20, 100);
  const q = scalar(req.query, 'q');
  if (q !== undefined) {
    if (!q.trim() || q.length > 300) throw new QueryError('Invalid search');
    options.q = q.trim();
  }
  res.json(await groups.list(options));
}));

router.get('/variant-groups/:id', handle(async (req, res) => {
  allowed(req.query, []);
  res.json(await groups.detail(req.params.id));
}));

for (const [method, suffix, operation] of [
  ['post', '', 'create'], ['patch', '/:id', 'save'],
  ['post', '/:id/publish', 'publish'], ['post', '/:id/unpublish', 'unpublish'],
]) {
  router[method]('/variant-groups' + suffix, handle(async (req, res) => {
    allowed(req.query, []);
    const result = await groups.mutate(operation, req.params.id, req.body, String(req.staff._id));
    res.status(operation === 'create' ? 201 : 200).json(result);
  }));
}

module.exports = router;
