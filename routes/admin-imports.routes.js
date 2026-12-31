const express = require('express');
const {uploadImport} = require('../services/import-upload');
const {adminError} = require('../utils/admin-http');
const {getImport, listImports, cancelImport} = require('../services/import-jobs');
const {getImportReport, reviewImport, recalculateImport} = require('../services/import-report');
const {applyImport} = require('../services/import-apply');

const router = express.Router();
router.post('/imports', async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid import query');
  if (!/^multipart\/form-data(?:;|$)/i.test(req.get('content-type') || '')) {
    return adminError(res, 415, 'UNSUPPORTED_FORMAT', 'Expected one multipart 7z file');
  }
  try {
    const job = await uploadImport(req, res);
    return res.status(202).json({contractVersion: 1, job});
  } catch (error) {
    const status = error.status || 503;
    const diskFull = ['ENOSPC', 'EDQUOT'].includes(error.code);
    const code = diskFull ? 'IMPORT_DISK_FULL' : error.status ? error.code : 'STORAGE_UNAVAILABLE';
    return adminError(res, status, code, 'Import upload failed');
  }
});

function jobHandler(handler) {
  return async (req, res) => {
    try { return await handler(req, res); }
    catch (error) {
      return adminError(res, error.status || 503, error.status ? error.code : 'STORAGE_UNAVAILABLE', 'Import request failed');
    }
  };
}

router.get('/imports', jobHandler(async (req, res) => res.json(await listImports(req.query, req.staff._id))));
router.get('/imports/:id', jobHandler(async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
  return res.json({contractVersion: 1, job: await getImport(req.params.id, req.staff._id)});
}));
router.post('/imports/:id/cancel', express.json({limit: '4kb'}), jobHandler(async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
  return res.status(202).json({contractVersion: 1, job: await cancelImport(req.params.id, req.body, req.staff._id)});
}));

router.get('/imports/:id/report', jobHandler(async (req, res) =>
  res.json(await getImportReport(req.params.id, req.query, req.staff._id))));
router.post('/imports/:id/apply', express.json({limit: '4kb'}), jobHandler(async (req, res) => {
  if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
  const result = await applyImport(req.params.id, req.body, req.staff._id);
  return res.status(result.status).json({contractVersion: 1, job: result.job});
}));
for (const [action, handler, status] of [['review', reviewImport, 200], ['recalculate', recalculateImport, 202]]) {
  router.post(`/imports/:id/${action}`, express.json({limit: '4kb'}), jobHandler(async (req, res) => {
    if (Object.keys(req.query).length) return adminError(res, 400, 'INVALID_QUERY', 'Invalid query');
    const result = await handler(req.params.id, req.body, req.staff._id);
    return res.status(status).json(action === 'recalculate' ? {contractVersion: 1, job: result} : result);
  }));
}

module.exports = router;
