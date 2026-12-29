const catalog = require('../services/catalog-reader');
const {metadata, failure} = require('../utils/catalogResponse');
const normalizeRu = require("../utils/normalizeRu"); // Ensure this utility is available
const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const { QueryError, scalar, allowed, pagination } = require("../utils/queryParameters");

const MAX_Q_LEN = 60;
const MIN_Q_LEN = 2;

exports.search = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    allowed(req.query, ['q', 'query', 'page', 'limit']);
    if (req.query.q !== undefined && req.query.query !== undefined) throw new QueryError('Use q or query');
    const rawQuery = scalar(req.query, req.query.q !== undefined ? 'q' : 'query', '');
    if (rawQuery.length > 200) throw new QueryError('Query too long');
    const qNorm = normalizeRu(rawQuery);
    const {page, limit, skip} = pagination(req.query, 20, 50);

    if (qNorm.length === 0) {
      return res
        .status(400)
        .json({ code: "EMPTY_QUERY", message: "Empty query" });
    }

    if (qNorm.length < MIN_Q_LEN) {
      return res
        .status(400)
        .json({ code: "QUERY_TOO_SHORT", message: `Min ${MIN_Q_LEN} chars` });
    }

    if (qNorm.length > MAX_Q_LEN) {
      return res
        .status(400)
        .json({ code: "QUERY_TOO_LONG", message: `Max ${MAX_Q_LEN} chars` });
    }

    if (!/[\p{L}\p{N}]/u.test(qNorm)) {
      return res
        .status(400)
        .json({ code: "INVALID_QUERY", message: "Use letters or digits" });
    }

    const esc = escapeRegex(qNorm);
    const prefix = new RegExp("^" + esc);

    const reader = await catalog.pin();
    const results = await reader.search(prefix, {page, limit, skip});
    return res.json({...metadata(reader), query: qNorm, page, limit, results});
  } catch (err) {
    if (err instanceof QueryError) return res.status(400).json({ code: "INVALID_QUERY", error: err.message });
    failure(res, err);
  }
};
