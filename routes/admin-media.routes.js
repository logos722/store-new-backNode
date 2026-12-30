const router = require('express').Router();
const {uploadMedia, resolveAsset} = require('../services/media');
const {adminError} = require('../utils/admin-http');

router.post('/media', async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid media query');
  if (!/^multipart\/form-data(?:;|$)/i.test(req.get('content-type') || '')) {
    return adminError(res, 415, 'UNSUPPORTED_FORMAT', 'Expected multipart image');
  }
  try {return res.status(201).json({contractVersion: 1, asset: await uploadMedia(req)});}
  catch (error) {return adminError(res, error.status || 503, error.status ? error.code : 'STORAGE_UNAVAILABLE', 'Media upload failed');}
});

router.get('/media/:id/preview', async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid media query');
  try {
    const {asset, file} = await resolveAsset(req.params.id);
    res.set('Content-Type', asset.mimeType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(file, {cacheControl: false, lastModified: false}, error => {
      if (error && !res.headersSent) adminError(res, 503, 'STORAGE_UNAVAILABLE', 'Media unavailable');
    });
  } catch (error) {adminError(res, error.status || 503, error.status ? error.code : 'STORAGE_UNAVAILABLE', 'Media unavailable');}
});
module.exports = router;
