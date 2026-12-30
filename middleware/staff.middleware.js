const {Staff, StaffSession} = require('../models/staff.model');
const {sessionCookie, digestToken, allowedOrigin, equalToken} = require('../services/staff-session');
const {adminError} = require('../utils/admin-http');

async function requireStaff(req, res, next) {
  const token = sessionCookie(req);
  if (!token) return adminError(res, 401, 'AUTH_REQUIRED', 'Staff session required');
  try {
    const session = await StaffSession.findById(digestToken(token)).lean();
    if (!session) return adminError(res, 401, 'AUTH_REQUIRED', 'Staff session required');
    if (session.expiresAt <= new Date()) {
      return adminError(res, 401, 'SESSION_EXPIRED', 'Staff session expired');
    }
    const staff = await Staff.findById(session.staffId).lean();
    if (!staff || !staff.active || staff.sessionVersion !== session.sessionVersion) {
      return adminError(res, 401, 'AUTH_REQUIRED', 'Staff session required');
    }
    if (!['staff', 'admin'].includes(staff.role)) {
      return adminError(res, 403, 'FORBIDDEN', 'Staff access required');
    }
    req.staff = staff;
    req.staffSession = session;
    next();
  } catch {
    return adminError(res, 503, 'STORAGE_UNAVAILABLE', 'Staff authentication unavailable');
  }
}

function requireStaffCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!allowedOrigin(req) || !equalToken(req.get('X-CSRF-Token'), req.staffSession.csrfToken)) {
    return adminError(res, 403, 'CSRF_INVALID', 'Invalid request origin or CSRF token');
  }
  next();
}

module.exports = {requireStaff, requireStaffCsrf};
