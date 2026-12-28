const Order = require('../models/order.model');
let ready;
function ensureOrderIndexes() {
  // Additive operation, never syncIndexes/drop indexes on the live collection.
  if (!ready) ready = Order.createIndexes().catch(error => { ready = undefined; throw error; });
  return ready;
}
module.exports = { ensureOrderIndexes };
