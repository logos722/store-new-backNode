const router = require('express').Router();
const {resolveAsset} = require('../services/media');

router.get('/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (Object.keys(req.query).length) return res.sendStatus(400);
  try {
    const {asset, file} = await resolveAsset(req.params.id, true);
    res.set('Content-Type', asset.mimeType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(file, {cacheControl: false, lastModified: false}, error => {
      if (error && !res.headersSent) res.sendStatus(503);
    });
  } catch (error) {res.sendStatus(error.status === 404 ? 404 : 503);}
});
module.exports = router;
