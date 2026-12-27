require('dotenv').config();
const mongoose = require('mongoose');
const Order = require('../models/order.model');
async function main() {
  const [command = 'status', id] = process.argv.slice(2);
  if (!['status', 'retry'].includes(command) || (command === 'retry' && !mongoose.isObjectIdOrHexString(id)))
    throw new Error('Usage: order-notifications.cjs status | retry <failed-order-id>');
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  if (command === 'status') {
    const counts = await Order.aggregate([
      { $match: { 'notification.status': { $exists: true } } },
      { $group: { _id: '$notification.status', count: { $sum: 1 }, oldest: { $min: '$createdAt' } } },
    ]);
    const failed = await Order.find({ 'notification.status': 'failed' })
      .select({ _id: 1, 'notification.attempts': 1 }).sort({ createdAt: 1 }).limit(20).lean();
    console.log(JSON.stringify({ counts, failed }));
  } else {
    const result = await Order.updateOne({ _id: id, 'notification.status': 'failed' }, {
      $set: { 'notification.status': 'pending', 'notification.attempts': 0, 'notification.nextAttemptAt': new Date() },
      $unset: { 'notification.lastError': '', 'notification.claimId': '', 'notification.leaseUntil': '' },
    });
    console.log(JSON.stringify({ requeued: result.modifiedCount }));
  }
}
if (require.main === module) main().catch(() => {
  console.error('Notification administration failed; verify command and database availability');
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
