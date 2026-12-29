const catalog = require('../services/catalog-reader');
const {QueryError, catalogParameters} = require('../utils/queryParameters');
const {metadata, failure} = require('../utils/catalogResponse');

exports.getByCategory = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const category = req.params.category;
    if (typeof category !== 'string' || !category || category.length > 200) throw new QueryError('Invalid group');
    const options = catalogParameters(req.query);
    const reader = await catalog.pin();
    const {products, total, unknownCategory} = await reader.page(options, category);
    if (unknownCategory || (!reader.version && total === 0))
      return res.status(404).json({code: 'CATEGORY_NOT_FOUND', error: 'Category not found'});
    res.json({...metadata(reader), category, products, page: options.page, limit: options.limit,
      totalPages: Math.ceil(total / options.limit), total});
  } catch (error) { failure(res, error); }
};
