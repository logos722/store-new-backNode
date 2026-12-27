const { randomUUID } = require('node:crypto');
const Order = require('../models/order.model');
const { deliverOrderNotification } = require('../controllers/order.controller');

const MAX_ATTEMPTS = 5;
const LEASE_MS = 120_000;

// Atomic claims live in Mongo, so another process can resume after a crash.
async function deliverNext({ model = Order, deliver = deliverOrderNotification, now = new Date() } = {}) {
  await model.updateMany({
    'notification.status': 'sending', 'notification.leaseUntil': { $lte: now },
    'notification.attempts': { $gte: MAX_ATTEMPTS },
  }, { $set: { 'notification.status': 'failed', 'notification.lastError': 'lease_expired' } });
  const claimId = randomUUID();
  const order = await model.findOneAndUpdate({
    'notification.attempts': { $lt: MAX_ATTEMPTS },
    $or: [
      { 'notification.status': 'pending', 'notification.nextAttemptAt': { $lte: now } },
      { 'notification.status': 'sending', 'notification.leaseUntil': { $lte: now } },
    ],
  }, {
    $set: { 'notification.status': 'sending', 'notification.claimId': claimId,
      'notification.leaseUntil': new Date(now.getTime() + LEASE_MS) },
    $inc: { 'notification.attempts': 1 },
  }, { returnDocument: 'after', sort: { 'notification.nextAttemptAt': 1 } });
  if (!order) return false;
  const claim = { _id: order._id, 'notification.claimId': claimId, 'notification.status': 'sending' };
  // Keep the claim while Excel/SMTP runs. Ownership loss stops renewal; the
  // fenced update below cannot overwrite the next worker's result.
  const heartbeat = setInterval(() => {
    model.updateOne(claim, { $set: { 'notification.leaseUntil': new Date(Date.now() + LEASE_MS) } })
      .catch(() => console.error('Notification lease renewal failed'));
  }, LEASE_MS / 3);
  heartbeat.unref();
  try {
    await deliver(order);
    await model.updateOne(claim, { $set: {
      'notification.status': 'sent', 'notification.sentAt': new Date(),
    }, $unset: { 'notification.claimId': '', 'notification.leaseUntil': '', 'notification.lastError': '' } });
  } catch {
    await model.updateOne(claim, { $set: {
      'notification.status': order.notification.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      'notification.lastError': 'delivery_failed',
      'notification.nextAttemptAt': new Date(now.getTime() + 30_000 * 2 ** (order.notification.attempts - 1)),
    }, $unset: { 'notification.claimId': '', 'notification.leaseUntil': '' } });
  } finally { clearInterval(heartbeat); }
  return true;
}

function startNotificationWorker() {
  let stopped = false;
  let running;
  const tick = () => {
    if (stopped || running || Order.db.readyState !== 1) return;
    running = deliverNext().catch(() => console.error('Notification worker unavailable'))
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  tick();
  return async () => { stopped = true; clearInterval(timer); await running; };
}

module.exports = { deliverNext, startNotificationWorker, MAX_ATTEMPTS, LEASE_MS };
