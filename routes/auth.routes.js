const router = require("express").Router();
const { body } = require("express-validator");
const ctrl = require("../controllers/auth.controller");
const authMiddleware = require("../middleware/auth.middleware");

// Регистрация
router.post(
  "/register",
  [
    body("email").isString().bail().trim().isLength({ max: 254 }).isEmail().toLowerCase(),
    body("password").isString().bail()
      .isLength({ min: 6, max: 1024 })
      .withMessage("Пароль минимум 6 символов"),
    body("name").isString().bail().trim().isLength({ min: 1, max: 200 }),
  ],
  ctrl.register
);

// Логин
router.post(
  "/login",
  [body("email").isString().bail().trim().isLength({ max: 254 }).isEmail().toLowerCase(),
   body("password").isString().bail().isLength({ min: 1, max: 1024 })],
  ctrl.login
);

// Получить свой профиль
router.get("/me", authMiddleware, ctrl.me);

module.exports = router;
