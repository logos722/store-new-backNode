const catalog = require('../services/catalog-reader');
const {QueryError, allowed, pagination} = require('../utils/queryParameters');
const {metadata, failure} = require('../utils/catalogResponse');

exports.getAll = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    allowed(req.query, ['page', 'limit']);
    const options = {...pagination(req.query, 20, 100), sort: {name: 1, externalId: 1, _id: 1}};
    const reader = await catalog.pin();
    const {products, total} = await reader.page(options);
    res.set({
      'X-Page': String(options.page), 'X-Limit': String(options.limit),
      'X-Total': String(total), 'X-Total-Pages': String(Math.ceil(total / options.limit)),
    });
    if (reader.version) res.set({'X-Catalog-Contract-Version': '1', 'X-Catalog-Version': reader.version});
    res.json(products);
  } catch (error) { failure(res, error); }
};

exports.getById = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const identifier = req.params.id;
    if (typeof identifier !== 'string' || !identifier || identifier.length > 200)
      throw new QueryError('Invalid identifier');
    const reader = await catalog.pin();
    const product = await reader.detail(identifier);
    if (!product) return res.status(404).json({code: 'PRODUCT_NOT_FOUND', error: 'Product not found'});
    res.json({...product, ...metadata(reader)});
  } catch (error) { failure(res, error); }
};
