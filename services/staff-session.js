const {createHash, randomBytes, timingSafeEqual} = require('node:crypto');

const SESSION_MS = 8 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString('base64url');
const digestToken = value => createHash('sha256').update(value).digest('hex');

function cookieOptions() {
  // Fail closed outside explicit local development/test modes.
  const secure = !['development', 'test'].includes(process.env.NODE_ENV);
  return {httpOnly: true, secure, sameSite: 'lax', path: '/api/admin'};
}

function cookieName() {
  return cookieOptions().secure ? '__Secure-gelion-staff' : 'gelion-staff';
}

function sessionCookie(req) {
  const name = cookieName();
  const values = (req.headers.cookie || '').split(';')
    .map(part => part.trim()).filter(part => part.startsWith(name + '='));
  if (values.length !== 1) return null;
  const value = values[0].slice(name.length + 1);
  return tokenPattern.test(value) ? value : null;
}

function equalToken(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' ||
      !tokenPattern.test(actual) || !tokenPattern.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function allowedOrigin(req) {
  try {
    const configured = new URL(process.env.PUBLIC_URL);
    if (configured.username || configured.password || configured.pathname !== '/' ||
        configured.search || configured.hash) return false;
    const local = ['development', 'test'].includes(process.env.NODE_ENV);
    if (configured.protocol !== 'https:' && !(local && configured.protocol === 'http:')) return false;
    return req.get('Origin') === configured.origin &&
      (!req.get('Sec-Fetch-Site') || req.get('Sec-Fetch-Site') === 'same-origin');
  } catch { return false; }
}

function sessionDto(staff, session) {
  return {
    contractVersion: 1,
    user: {id: String(staff._id), name: staff.name, role: staff.role},
    expiresAt: session.expiresAt.toISOString(),
    csrfToken: session.csrfToken,
  };
}

module.exports = {
  SESSION_MS, newToken, digestToken, cookieOptions, cookieName,
  sessionCookie, equalToken, allowedOrigin, sessionDto,
};
