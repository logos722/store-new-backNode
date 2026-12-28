const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Order = require('../models/order.model');
const { sendOrderEmail } = require('./order-email');
const { ensureOrderIndexes } = require('./order-indexes');
const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
const budget = { $lt: [{ $ifNull: ['$notification.attempts', 0] },
  { $ifNull: ['$notification.attemptLimit', MAX_ATTEMPTS] }] };
const due = now => ({ $or: [
  { 'notification.status': { $in: ['pending', 'retry'] }, 'notification.nextAttemptAt': { $lte: now } },
  { 'notification.status': 'sending', 'notification.leaseUntil': { $lte: now } },
] });

async function deliverOne({ now = new Date(), send = sendOrderEmail } = {}) {
  const leaseToken = randomUUID();
  // Also terminalize legacy exhausted records and a crash during the final lease.
  await Order.updateMany({ ...due(now), $expr: { $not: [budget] } }, { $set: {
    'notification.status': 'failed', 'notification.failedAt': now,
    'notification.lastErrorCode': 'ATTEMPTS_EXHAUSTED',
  }, $unset: { 'notification.leaseToken': '', 'notification.leaseUntil': '', 'notification.nextAttemptAt': '' } },
  { writeConcern: { w: 'majority' } });
  const order = await Order.findOneAndUpdate({ ...due(now), $expr: budget }, { $set: {
    'notification.lastAttemptAt': now, 'notification.status': 'sending', 'notification.leaseToken': leaseToken,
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
      $unset: { 'notification.leaseToken': '', 'notification.leaseUntil': '', 'notification.nextAttemptAt': '',
        'notification.lastErrorCode': '', 'notification.failedAt': '' } }, { writeConcern: { w: 'majority' } });
  } catch (error) {
    const exhausted = order.notification.attempts >= (order.notification.attemptLimit ?? MAX_ATTEMPTS);
    const cycleAttempt = Math.max(1, order.notification.attempts -
      (order.notification.attemptLimit ?? MAX_ATTEMPTS) + MAX_ATTEMPTS);
    const delay = 30_000 * 2 ** Math.min(cycleAttempt - 1, MAX_ATTEMPTS - 1);
    const code = ['SMTP_CONFIG', 'EXCEL_FAILED', 'SMTP_FAILED'].includes(error?.notificationCode)
      ? error.notificationCode : 'DELIVERY_FAILED';
    await Order.updateOne(owner, { $set: { 'notification.status': exhausted ? 'failed' : 'retry',
      'notification.lastErrorCode': code,
      ...(exhausted ? { 'notification.failedAt': now } : { 'notification.nextAttemptAt': new Date(now.getTime() + delay) }) },
    $unset: { 'notification.leaseToken': '', 'notification.leaseUntil': '',
      ...(exhausted ? { 'notification.nextAttemptAt': '' } : {}) } }, { writeConcern: { w: 'majority' } });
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
module.exports = { deliverOne, startNotificationWorker, MAX_ATTEMPTS };
