const {QueryError} = require('./queryParameters');
const {CatalogUnavailable} = require('../services/catalog-reader');

function metadata(reader) {
  return reader.version ? {contractVersion: 1, catalogVersion: reader.version} : {};
}
function failure(res, error) {
  if (error instanceof QueryError)
    return res.status(400).json({code: 'INVALID_QUERY', error: error.message});
  if (error instanceof CatalogUnavailable)
    return res.status(503).json({code: 'CATALOG_UNAVAILABLE', error: 'Catalog unavailable'});
  console.error('Catalog lookup failed');
  return res.status(500).json({code: 'INTERNAL_ERROR', error: 'Internal Server Error'});
}
module.exports = {metadata, failure};
