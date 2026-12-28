const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Order = require('../models/order.model');
const { sendOrderEmail } = require('./order-email');
const { ensureOrderIndexes } = require('./order-indexes');
const LEASE_MS = 120_000;

async function deliverOne({ now = new Date(), send = sendOrderEmail } = {}) {
  const leaseToken = randomUUID();
  const order = await Order.findOneAndUpdate({ $or: [
    { 'notification.status': { $in: ['pending', 'retry'] }, 'notification.nextAttemptAt': { $lte: now } },
    { 'notification.status': 'sending', 'notification.leaseUntil': { $lte: now } },
  ] }, { $set: { 'notification.status': 'sending', 'notification.leaseToken': leaseToken,
    'notification.leaseUntil': new Date(now.getTime() + LEASE_MS) },
  $inc: { 'notification.attempts': 1 } }, { returnDocument: 'after', sort: { 'notification.nextAttemptAt': 1 }, writeConcern: { w: 'majority' } });
  if (!order) return false;
  const owner = { _id: order._id, 'notification.leaseToken': leaseToken, 'notification.status': 'sending' };
  // Renewal prevents a second worker taking over during slow Excel/SMTP work.
  const heartbeat = setInterval(() => {
    Order.updateOne(owner, { $set: { 'notification.leaseUntil': new Date(Date.now() + LEASE_MS) } })
      .catch(() => console.error('Order notification lease renewal failed'));
  }, LEASE_MS / 3);
  heartbeat.unref();
  try {
    await send(order);
    await Order.updateOne(owner, { $set: { 'notification.status': 'sent', 'notification.sentAt': new Date() },
      $unset: { 'notification.leaseToken': '', 'notification.leaseUntil': '' } }, { writeConcern: { w: 'majority' } });
  } catch {
    const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(order.notification.attempts - 1, 7));
    await Order.updateOne(owner, { $set: { 'notification.status': 'retry',
      'notification.nextAttemptAt': new Date(now.getTime() + delay) },
    $unset: { 'notification.leaseToken': '', 'notification.leaseUntil': '' } }, { writeConcern: { w: 'majority' } });
    console.error('Order notification deferred');
  } finally { clearInterval(heartbeat); }
  return true;
}

function startNotificationWorker() {
  let running = false, stopped = false;
  const tick = async () => {
    if (running || stopped || mongoose.connection.readyState !== 1) return;
    running = true;
    try { await ensureOrderIndexes(); await deliverOne(); }
    catch { console.error('Order notification worker unavailable'); }
    finally { running = false; }
  };
  const timer = setInterval(tick, 5000);
  timer.unref();
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}
module.exports = { deliverOne, startNotificationWorker };
