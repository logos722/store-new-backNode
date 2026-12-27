const router = require("express").Router();
const ctrl = require("../controllers/product.controller");

router.get("/", ctrl.getAll); // GET /api/products
router.get("/:id", ctrl.getById); // GET /api/products/:id
// Catalog writes are performed by the explicit XML import, not the public API.
// … другие роуты …

module.exports = router;
