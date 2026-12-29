const { randomUUID } = require('node:crypto');

function requestContext(req, res, next) {
  req.requestId = randomUUID();
  res.set('X-Request-ID', req.requestId);
  res.once('finish', () => {
    if (res.statusCode < 400) return;
    // Never log URL/query, headers, body or exception text.
    console.error(JSON.stringify({
      event: 'http_error', requestId: req.requestId,
      status: res.statusCode, method: req.method,
    }));
  });
  next();
}

function sendError(req, res, status, code, message) {
  return res.status(status).json({ error: message, code, requestId: req.requestId });
}

function notFound(req, res) {
  return sendError(req, res, 404, 'NOT_FOUND', 'Route not found');
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(new Error('Response already started'));
  if (error.type === 'entity.too.large') {
    return sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  }
  if (error.type === 'entity.parse.failed') {
    return sendError(req, res, 400, 'INVALID_JSON', 'Malformed JSON');
  }
  if (error instanceof URIError || error.status === 400) {
    return sendError(req, res, 400, 'INVALID_REQUEST', 'Invalid request');
  }
  if (['MongoServerError', 'MongoNetworkError', 'MongoServerSelectionError', 'MongooseServerSelectionError'].includes(error.name)) {
    return sendError(req, res, 503, 'SERVICE_UNAVAILABLE', 'Service unavailable');
  }
  return sendError(req, res, 500, 'INTERNAL_ERROR', 'Internal server error');
}

const rateLimitHandler = (req, res) => sendError(req, res, 429, 'RATE_LIMITED', 'Too many requests');
module.exports = { requestContext, sendError, notFound, errorHandler, rateLimitHandler };
