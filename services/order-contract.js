const { createHash } = require('node:crypto');
const { normalizeItemsImages } = require('../utils/normalizeImageUrl');
class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function keyDigest(key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY');
  return digest(key.toLowerCase());
}
function parseRequest(data) {
  const invalid = () => { throw new HttpError(400, 'INVALID_ORDER'); };
  if (!record(data) || !Array.isArray(data.items) || !data.items.length || data.items.length > 200) invalid();
  const seen = new Set();
  const items = data.items.map(item => {
    if (!record(item) || !text(item.id, 1, 200) || typeof item.quantity !== 'number' ||
      !Number.isFinite(item.quantity) || item.quantity < 0.001 || item.quantity > 1_000_000 ||
      Math.abs(item.quantity * 1000 - Math.round(item.quantity * 1000)) > 1e-6) invalid();
    const id = item.id.trim();
    if (seen.has(id)) invalid();
    seen.add(id);
    return { id, quantity: Math.round(item.quantity * 1000) / 1000 };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const c = data.customerInfo;
  if (!record(c) || !text(c.email, 3, 254) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email.trim()) ||
    !text(c.name, 2, 200) || !text(c.phone, 10, 30) || !/^\+?[\d ()-]{10,30}$/.test(c.phone) ||
    !/^\d{10,15}$/.test(c.phone.replace(/\D/g, '')) ||
    !text(c.city, 2, 200) || c.privacyConsent !== true ||
    (c.comment !== undefined && (typeof c.comment !== 'string' || c.comment.length > 500))) invalid();
  return { items, customerInfo: { email: c.email.trim(), name: c.name.trim(), phone: c.phone.trim(),
    city: c.city.trim(), comment: (c.comment || '').trim() } };
}
function snapshot(items, products) {
  const byId = new Map(products.map(p => [p.externalId, p]));
  let totalMinor = 0;
  const lines = items.map(item => {
    const p = byId.get(item.id);
    if (!p) throw new HttpError(422, 'UNKNOWN_PRODUCT');
    if (p.reason === 'ERP_MISSING') throw new HttpError(422, 'PRODUCT_UNAVAILABLE');
    if (p.reason === 'INVALID_ERP_DATA') throw new HttpError(422, 'INVALID_PRODUCT_PRICE');
    if (p.canPurchase === false) throw new HttpError(422, 'PRODUCT_UNAVAILABLE');
    if (!Number.isFinite(p.price) || p.price < 0 || p.price > 1_000_000_000 ||
      (p.currency && !['RUB', 'RUR', 'руб', 'руб.', '643'].includes(p.currency)))
      throw new HttpError(422, 'INVALID_PRODUCT_PRICE');
    const priceMinor = toMinor(p.price);
    const lineMinor = Number((BigInt(priceMinor) * BigInt(Math.round(item.quantity * 1000)) + 500n) / 1000n);
    totalMinor += lineMinor;
    if (!Number.isSafeInteger(totalMinor)) throw new HttpError(422, 'ORDER_TOTAL_LIMIT');
    return { id: p.externalId, name: p.name, image: p.image || '', unit: p.unit || '',
      price: priceMinor / 100, quantity: item.quantity, lineTotal: lineMinor / 100,
      availability: !Number.isFinite(p.quantity) ? 'unknown' :
        p.quantity >= item.quantity ? 'available' : 'on_request',
      stock: Number.isFinite(p.quantity) ? p.quantity : null };
  });
  return { items: normalizeItemsImages(lines).map(({ quantity, lineTotal, availability, stock, ...product }) =>
    ({ product, quantity, lineTotal, availability, stock })), total: totalMinor / 100, currency: 'RUB' };
}
// Round the catalog number's decimal representation, avoiding 10.075 * 100 drift.
function toMinor(value) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const shift = 2 + Number(exponent) - fraction.length;
  if (shift >= 0) return Number(digits * 10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return Number((digits + divisor / 2n) / divisor);
}
function confirmation(order) {
  return { success: true, orderId: String(order._id), total: order.total, currency: order.currency,
    items: order.items.map(i => ({ id: i.product.id, name: i.product.name, price: i.product.price,
      image: i.product.image, unit: i.product.unit, quantity: i.quantity, lineTotal: i.lineTotal,
      availability: i.availability, stock: i.stock })), notification: { status: order.notification.status } };
}
module.exports = { HttpError, parseRequest, keyDigest, digest, snapshot, confirmation, toMinor };
