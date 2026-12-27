class QueryError extends Error {}

function scalar(query, key, fallback) {
  const value = query[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new QueryError(`Invalid ${key}`);
  return value.trim();
}
function allowed(query, keys) {
  if (Object.keys(query).some(key => !keys.includes(key))) throw new QueryError('Unsupported query parameter');
}
function pagination(query, defaultLimit, maxLimit) {
  const integer = (key, fallback, max) => {
    const raw = scalar(query, key, String(fallback));
    if (!/^\d+$/.test(raw)) throw new QueryError(`Invalid ${key}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new QueryError(`Invalid ${key}`);
    return value;
  };
  const page = integer('page', 1, 10000);
  const limit = integer('limit', defaultLimit, maxLimit);
  const skip = (page - 1) * limit;
  if (skip > 1_000_000) throw new QueryError('Page offset too large');
  return {page, limit, skip};
}
function catalogParameters(query) {
  allowed(query, ['page', 'limit', 'minPrice', 'maxPrice', 'inStock', 'category', 'categories', 'sort']);
  const paging = pagination(query, 10, 5000); // Existing sitemap requests 5000.
  const price = key => {
    const raw = scalar(query, key);
    if (raw === undefined) return undefined;
    if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(Number(raw)) || Number(raw) > 1e12)
      throw new QueryError(`Invalid ${key}`);
    return Number(raw);
  };
  const minPrice = price('minPrice');
  const maxPrice = price('maxPrice');
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) throw new QueryError('Invalid price range');
  const inStock = scalar(query, 'inStock', '0');
  if (!['0', '1', 'true', 'false'].includes(inStock)) throw new QueryError('Invalid inStock');
  const category = scalar(query, 'category');
  if (category !== undefined && (!category || category.length > 200)) throw new QueryError('Invalid category');
  let categories;
  if (query.categories !== undefined) {
    const values = Array.isArray(query.categories) ? query.categories : [query.categories];
    if (category !== undefined || values.length > 50 || !values.length || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 200))
      throw new QueryError('Invalid categories');
    categories = [...new Set(values.map(value => value.trim()))];
  }
  const sort = scalar(query, 'sort', 'name-asc');
  if (!['name-asc', 'name-desc', 'price-asc', 'price-desc'].includes(sort)) throw new QueryError('Invalid sort');
  const [field, direction] = sort.split('-');
  return {...paging, minPrice, maxPrice, category, categories,
    inStock: inStock === '1' || inStock === 'true',
    sort: {[field]: direction === 'asc' ? 1 : -1, externalId: 1, _id: 1}};
}
module.exports = {QueryError, scalar, allowed, pagination, catalogParameters};
