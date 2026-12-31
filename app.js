require("dotenv").config();
const express = require("express");
const path = require("path");
const cors = require("cors");
const connectDB = require("./config/db");
const mongoose = require("mongoose");
const { rateLimit } = require("express-rate-limit");

const app = express();
app.disable("x-powered-by");
app.disable('etag');
// Only the host gateway running Nginx and local development connections.
app.set("trust proxy", ["loopback", "172.30.55.1"]);
// Staff API owns parsing/errors and has no cross-origin credentialed access.
app.use("/api/admin", require("./routes/admin.routes"));
// Middleware
app.use(cors({ origin: process.env.PUBLIC_URL || "https://gelionaqua.ru",
  exposedHeaders: ['X-Catalog-Contract-Version', 'X-Catalog-Version', 'X-Page', 'X-Limit', 'X-Total', 'X-Total-Pages'],
}));
// Cover routing/parser errors as well as successful catalog responses. Media
// keeps its immutable/legacy cache policy and is deliberately outside this list.
app.use(['/api/categories', '/api/catalog', '/api/product', '/api/search',
  '/api/catalog-tree', '/api/catalog-filters'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: "256kb" }));
app.get("/health/live", (_req, res) => res.json({ status: "ok" }));
app.get("/health/ready", async (_req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) throw new Error("not ready");
    await mongoose.connection.db.admin().ping();
    res.json({ status: "ready" });
  } catch { res.status(503).json({ status: "unavailable" }); }
});
app.use("/api/auth", rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-7", legacyHeaders: false }));
app.use("/api/orders", rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false }));

app.use("/images", express.static(path.join(__dirname, "public", "images")));

// Импорт роутов

// в app.js
const categoryRoutes = require("./routes/category.routes");
const catalogRoutes = require("./routes/catalog.routes");
const productRoutes = require("./routes/product.routes");
const searchRoutes = require("./routes/search.routes");
const imagesRoutes = require("./routes/images.routes");
const orderRoutes = require("./routes/order.routes");
const authRoutes = require("./routes/auth.routes");

app.use("/api/categories", categoryRoutes);
app.use("/api", require('./routes/catalog-references.routes'));
app.use("/api/auth", authRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/product", productRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/images", imagesRoutes);
app.use('/api/media', require('./routes/media.routes'));
app.use("/api/orders", orderRoutes);

// Запуск
const PORT = process.env.PORT || 5000;
async function startServer() {
  await require('./services/storage-check').checkStorage();
  connectDB();
  const stopNotifications = require('./services/order-notifications').startNotificationWorker();
  const stopImports = require('./services/import-worker').startImportWorker();
  const stopCatalogInvalidation = require('./services/catalog-invalidation').startCatalogInvalidationWorker();
  const server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  // The import's own deadline (at most 600s) must run before Node's HTTP timeout.
  server.requestTimeout = 660000;
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopNotifications();
    const httpClosed = new Promise(resolve => server.close(resolve));
    Promise.all([httpClosed, stopImports(), stopCatalogInvalidation()])
      .then(() => mongoose.disconnect()).then(() => process.exit(0))
      .catch(() => process.exit(1));
    setTimeout(() => process.exit(1), 15000).unref();
  });
}
if (require.main === module) startServer().catch(error => {
  const codes = ['IMPORT_CONFIGURATION', 'STORAGE_CONFIGURATION', 'IMPORT_ARCHIVER_UNAVAILABLE', 'IMPORT_DISK_FULL'];
  console.error('Startup storage check failed:', codes.includes(error.code) ? error.code : 'STORAGE_UNAVAILABLE');
  process.exitCode = 1;
});
module.exports = app;
