const catalog = require('../services/catalog-reader');
const {failure, metadata} = require('../utils/catalogResponse');

exports.list = async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const reader = await catalog.pin();
    res.json({...metadata(reader), categories: await reader.categories()});
  } catch (error) { failure(res, error); }
};
