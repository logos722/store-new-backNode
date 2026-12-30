function adminError(res, status, code, message) {
  return res.status(status).json({error: {code, message}});
}

function adminHeaders(_req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
}

module.exports = {adminError, adminHeaders};
