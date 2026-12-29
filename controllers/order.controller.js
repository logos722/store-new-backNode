const Order = require('../models/order.model');
const catalog = require('../services/catalog-reader');
const { parseRequest, keyDigest, digest, snapshot, confirmation, HttpError } = require('../services/order-contract');
const { ensureOrderIndexes } = require('../services/order-indexes');

exports.createOrder = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const request = parseRequest(req.body);
    const idempotencyKeyHash = keyDigest(req.get('Idempotency-Key'));
    const requestHash = digest(request);
    await ensureOrderIndexes();
    const existing = await Order.findOne({ idempotencyKeyHash });
    const reply = order => {
      if (order.requestHash !== requestHash) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
      return res.status(201).json(confirmation(order));
    };
    if (existing) return reply(existing);
    const reader = await catalog.pin();
    const products = await reader.orderProducts(request.items.map(item => item.id));
    const priced = snapshot(request.items, products);
    try {
      const order = await new Order({ ...priced, customerInfo: request.customerInfo,
        privacyConsent: { accepted: true, acceptedAt: new Date() }, idempotencyKeyHash, requestHash,
        notification: { status: 'pending', attempts: 0, nextAttemptAt: new Date() }
      }).save({ w: 'majority' });
      return reply(order);
    } catch (error) {
      if (error.code !== 11000) throw error;
      const winner = await Order.findOne({ idempotencyKeyHash });
      if (!winner) throw error;
      return reply(winner);
    }
  } catch (error) {
    return res.status(error instanceof HttpError ? error.status : 503)
      .json({ error: error instanceof HttpError ? error.code : 'ORDER_UNAVAILABLE' });
  }
};

// Random key is a bearer capability. Never put it in a URL or return contacts.
exports.lookupOrder = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const idempotencyKeyHash = keyDigest(req.get('Idempotency-Key'));
    const order = await Order.findOne({ idempotencyKeyHash });
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
    return res.status(200).json(confirmation(order));
  } catch (error) {
    return res.status(error instanceof HttpError ? error.status : 503)
      .json({ error: error instanceof HttpError ? error.code : 'ORDER_UNAVAILABLE' });
  }
};
