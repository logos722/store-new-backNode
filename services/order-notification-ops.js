const Order = require('../models/order.model');
const { MAX_ATTEMPTS } = require('./order-notifications');

async function notificationReport({ limit = 20, staleMinutes = 15, now = new Date() } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(staleMinutes) || staleMinutes < 1 || staleMinutes > 10080)
    throw new Error('Invalid report bounds');
  const [report] = await Order.aggregate([{ $facet: {
    counts: [{ $group: { _id: { $ifNull: ['$notification.status', 'legacy'] }, count: { $sum: 1 } } }],
    stale: [{ $match: { 'notification.status': { $in: ['pending', 'retry', 'sending'] },
      $expr: { $lt: [{ $ifNull: ['$notification.lastManualRetryAt', '$createdAt'] },
        new Date(now.getTime() - staleMinutes * 60000)] } } }, { $count: 'count' }],
    records: [{ $match: { 'notification.status': { $in: ['pending', 'retry', 'sending', 'failed'] } } },
      { $sort: { createdAt: 1, _id: 1 } }, { $limit: limit },
      { $project: { _id: 1, createdAt: 1, 'notification.status': 1, 'notification.attempts': 1,
        'notification.attemptLimit': 1, 'notification.manualRetries': 1, 'notification.lastErrorCode': 1,
        'notification.nextAttemptAt': 1, 'notification.leaseUntil': 1, 'notification.lastAttemptAt': 1,
        'notification.failedAt': 1, 'notification.lastManualRetryAt': 1 } }],
  } }]);
  const counts = Object.fromEntries(report.counts.map(row => [row._id, row.count]));
  const stale = report.stale[0]?.count || 0;
  return { counts, stale, attentionRequired: Boolean(counts.failed || stale), records: report.records };
}

async function retryFailedNotification(orderId, now = new Date()) {
  if (typeof orderId !== 'string' || !/^[a-f\d]{24}$/i.test(orderId)) throw new Error('Invalid order id');
  // One atomic transition: concurrent operators cannot grant two budgets. Never send directly.
  const result = await Order.updateOne({ _id: orderId, 'notification.status': 'failed' }, [
    { $set: { 'notification.status': 'pending', 'notification.nextAttemptAt': now,
      'notification.lastManualRetryAt': now,
      'notification.attemptLimit': { $add: [{ $ifNull: ['$notification.attempts', 0] }, MAX_ATTEMPTS] },
      'notification.manualRetries': { $add: [{ $ifNull: ['$notification.manualRetries', 0] }, 1] } } },
    { $unset: ['notification.failedAt', 'notification.leaseToken', 'notification.leaseUntil'] },
  ], { updatePipeline: true, writeConcern: { w: 'majority' } });
  return result.modifiedCount === 1;
}
module.exports = { notificationReport, retryFailedNotification };
