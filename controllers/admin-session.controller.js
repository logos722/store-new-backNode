const bcrypt = require('bcryptjs');
const {Staff, StaffSession} = require('../models/staff.model');
const {
  SESSION_MS, newToken, digestToken, cookieName, cookieOptions, sessionDto,
} = require('../services/staff-session');
const {adminError} = require('../utils/admin-http');

// A valid bcrypt hash keeps absent/blocked accounts on the password comparison path.
const dummyHash = '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';

exports.login = async (req, res) => {
  try {
    const staff = await Staff.findOne({email: req.body.email}).select('+password').lean();
    const matches = await bcrypt.compare(req.body.password, staff?.password || dummyHash);
    if (!staff || !matches || !staff.active || !['staff', 'admin'].includes(staff.role)) {
      return adminError(res, 401, 'AUTH_REQUIRED', 'Invalid credentials');
    }
    const token = newToken();
    const session = await StaffSession.create({
      _id: digestToken(token), staffId: staff._id, sessionVersion: staff.sessionVersion,
      csrfToken: newToken(), expiresAt: new Date(Date.now() + SESSION_MS),
    });
    res.cookie(cookieName(), token, {...cookieOptions(), maxAge: SESSION_MS});
    return res.json(sessionDto(staff, session));
  } catch {
    return adminError(res, 503, 'STORAGE_UNAVAILABLE', 'Staff authentication unavailable');
  }
};

exports.me = (req, res) => res.json(sessionDto(req.staff, req.staffSession));

exports.logout = async (req, res) => {
  try {
    await StaffSession.deleteOne({_id: req.staffSession._id});
    res.clearCookie(cookieName(), cookieOptions());
    return res.status(204).end();
  } catch {
    return adminError(res, 503, 'STORAGE_UNAVAILABLE', 'Staff authentication unavailable');
  }
};
