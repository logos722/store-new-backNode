const router = require("express").Router();
const ctrl = require("../controllers/order.controller");

router.post("/", ctrl.createOrder);
router.get('/result', ctrl.lookupOrder);

module.exports = router;
