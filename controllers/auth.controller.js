const { validationResult } = require("express-validator");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/user.model");

// Delegate duration parsing to the same JWT library used for actual issuance.
function jwtConfiguration() {
  const secret = process.env.JWT_SECRET;
  const expiresIn = process.env.JWT_EXPIRES_IN;
  if (typeof secret !== "string" || !secret.trim() || !expiresIn) {
    throw new Error("Missing JWT configuration");
  }
  const probe = jwt.decode(jwt.sign({}, secret, { expiresIn }));
  if (!Number.isFinite(probe.exp) || probe.exp <= probe.iat) {
    throw new Error("Invalid JWT lifetime");
  }
  return { secret, expiresIn };
}

// POST /api/auth/register
exports.register = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: "Invalid request" });
  }
  const { email, password, name } = req.body;
  try {
    if (await User.findOne({ email })) {
      return res.status(409).json({ error: "Registration unavailable" });
    }
    const hash = await bcrypt.hash(password, 12);
    const user = await User.create({ email, password: hash, name });
    res.status(201).json({ message: "User created", userId: user._id });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: "Registration unavailable" });
    console.error("Registration failed");
    res.status(500).json({ error: "Server error" });
  }
};

// POST /api/auth/login
exports.login = async (req, res) => {
  if (!validationResult(req).isEmpty()) {
    return res.status(400).json({ error: "Invalid request" });
  }
  let configuration;
  try {
    configuration = jwtConfiguration();
  } catch {
    return res.status(503).json({ error: "Authentication unavailable" });
  }
  const { email, password } = req.body;
  try {
    const user = await User.findOne({ email });
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const payload = { userId: user._id, roles: user.roles };
    const token = jwt.sign(payload, configuration.secret, {
      expiresIn: configuration.expiresIn,
    });
    res.json({ token });
  } catch (err) {
    console.error("Login failed");
    res.status(500).json({ error: "Server error" });
  }
};

// GET /api/auth/me
exports.me = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("-password");
    res.json({ user });
  } catch (err) {
    console.error("Profile lookup failed");
    res.status(500).json({ error: "Server error" });
  }
};
