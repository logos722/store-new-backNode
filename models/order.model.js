const mongoose = require("mongoose");

const OrderSchema = new mongoose.Schema({
  items: [
    {
      product: {
        id: String,
        name: String,
        price: Number,
        image: String,
        unit: String,
      },
      quantity: { type: Number, required: true },
      lineTotal: Number,
      availability: String,
      stock: Number,
    },
  ],
  total: Number,
  currency: String,
  idempotencyKeyHash: String,
  requestHash: String,
  privacyConsent: { accepted: Boolean, acceptedAt: Date },
  notification: {
    status: { type: String, enum: ['pending', 'sending', 'retry', 'sent', 'failed'] },
    attempts: Number,
    attemptLimit: Number,
    manualRetries: Number,
    lastAttemptAt: Date,
    lastErrorCode: String,
    failedAt: Date,
    lastManualRetryAt: Date,
    nextAttemptAt: Date,
    leaseUntil: Date,
    leaseToken: String,
    sentAt: Date,
  },
  customerInfo: {
    email: String,
    name: String,
    phone: String,
    city: String,
    comment: String,
  },
  createdAt: { type: Date, default: Date.now },
});

OrderSchema.index({ idempotencyKeyHash: 1 }, { unique: true,
  partialFilterExpression: { idempotencyKeyHash: { $type: 'string' } } });
OrderSchema.index({ 'notification.status': 1, 'notification.nextAttemptAt': 1, 'notification.leaseUntil': 1 });
module.exports = mongoose.model("Order", OrderSchema);
