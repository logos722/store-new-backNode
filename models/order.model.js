const mongoose = require("mongoose");

const OrderSchema = new mongoose.Schema({
  items: [
    {
      product: {
        id: String,
        name: String,
        price: Number,
        image: String,
      },
      quantity: { type: Number, required: true },
    },
  ],
  total: Number,
  customerInfo: {
    email: String,
    name: String,
    phone: String,
    city: String,
    comment: String,
  },
  createdAt: { type: Date, default: Date.now },
  notification: {
    status: { type: String, enum: ['pending', 'sending', 'sent', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    leaseUntil: Date,
    claimId: String,
    sentAt: Date,
    lastError: String,
  },
});
OrderSchema.index({ 'notification.status': 1, 'notification.nextAttemptAt': 1 });

module.exports = mongoose.model("Order", OrderSchema);
