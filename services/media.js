const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const Busboy = require('busboy');
const Asset = require('../models/media-asset.model');
const {ProductCard} = require('../models/catalog-storage.model');
const {requireDisk} = require('./import-archive');

const MAX_BYTES = 10 * 1024 ** 2;
const assetId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const fail = (code, status) => Object.assign(new Error(code), {code, status});

function mediaRoot(env = process.env) {
  const configured = env.MEDIA_ROOT;
  if (!configured || !path.isAbsolute(configured)) throw fail('STORAGE_UNAVAILABLE', 503);
  const root = path.resolve(configured);
  const relative = path.relative(path.resolve(__dirname, '..'), root);
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    throw fail('STORAGE_UNAVAILABLE', 503);
  }
  return root;
}

function receiveMedia(req) {
  return new Promise((resolve, reject) => {
    let parser;
    try { parser = Busboy({headers: req.headers, limits: {
      files: 1, fields: 1, parts: 3, fileSize: MAX_BYTES + 1, fieldSize: 800, fieldNameSize: 100,
    }}); } catch { reject(fail('INVALID_BODY', 400)); return; }
    let error;
    let productExternalId;
    let mimeType;
    let bytes = 0;
    let received = 0;
    const chunks = [];
    const stop = reason => {error ||= reason; req.unpipe(parser); parser.destroy();};
    const onData = chunk => {
      received += chunk.length;
      if (received > MAX_BYTES + 65536) stop(fail('UPLOAD_TOO_LARGE', 413));
    };
    const onAbort = () => stop(fail('INVALID_BODY', 400));
    const timer = setTimeout(() => stop(fail('UPLOAD_TIMEOUT', 408)), 30000);
    req.on('data', onData);
    req.once('aborted', onAbort);
    req.once('error', onAbort);
    parser.on('field', (name, value, info) => {
      if (name !== 'productExternalId' || productExternalId !== undefined || info.valueTruncated ||
          !value.trim() || value.length > 200) {stop(fail('INVALID_BODY', 400)); return;}
      productExternalId = value;
    });
    parser.on('file', (name, stream, info) => {
      stream.on('error', () => {});
      if (name !== 'file' || !['image/jpeg', 'image/png', 'image/webp'].includes(info.mimeType) ||
          !['7bit', 'binary'].includes(info.encoding)) {
        stream.resume(); stop(fail('UNSUPPORTED_FORMAT', 415)); return;
      }
      mimeType = info.mimeType;
      stream.on('limit', () => stop(fail('UPLOAD_TOO_LARGE', 413)));
      stream.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) {stop(fail('UPLOAD_TOO_LARGE', 413)); return;}
        chunks.push(chunk);
      });
    });
    for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit']) {
      parser.on(event, () => stop(fail('INVALID_BODY', 400)));
    }
    parser.on('error', () => {error ||= fail('INVALID_BODY', 400);});
    parser.once('close', () => {
      clearTimeout(timer);
      req.unpipe(parser);
      req.removeListener('data', onData);
      req.removeListener('aborted', onAbort);
      req.removeListener('error', onAbort);
      if (error) reject(error);
      else if (!productExternalId || !bytes) reject(fail('INVALID_BODY', 400));
      else resolve({productExternalId, mimeType, buffer: Buffer.concat(chunks)});
    });
    req.pipe(parser);
  });
}

function assetDto(asset) {
  return {id: asset._id, productExternalId: asset.productExternalId, mimeType: asset.mimeType,
    bytes: asset.bytes, width: asset.width, height: asset.height,
    previewUrl: `/api/admin/media/${asset._id}/preview`, createdAt: asset.createdAt, createdBy: asset.createdBy};
}

// Single admission bounds buffered multipart data and native decoder processes.
let uploading = false;
async function uploadMedia(req) {
  if (uploading) throw fail('MEDIA_BUSY', 409);
  uploading = true;
  let directory;
  let insertionStarted = false;
  try {
    const root = mediaRoot();
    const upload = await receiveMedia(req);
    if (!await ProductCard.exists({externalId: upload.productExternalId, schemaVersion: 2})) {
      throw fail('PRODUCT_NOT_FOUND', 404);
    }
    await fs.mkdir(root, {recursive: true, mode: 0o700});
    const realRoot = await fs.realpath(root);
    const sameRoot = process.platform === 'win32' ? realRoot.toLowerCase() === root.toLowerCase() : realRoot === root;
    if (!sameRoot ||
        (await fs.lstat(root)).isSymbolicLink()) throw fail('STORAGE_UNAVAILABLE', 503);
    await requireDisk(root, 2 * MAX_BYTES, 512 * 1024 ** 2);
    const id = randomUUID();
    directory = path.join(root, id);
    await fs.mkdir(directory, {mode: 0o700});
    const input = path.join(directory, 'input');
    const output = path.join(directory, 'image');
    await fs.writeFile(input, upload.buffer, {flag: 'wx', mode: 0o600});
    let decoded;
    try {
      const {stdout} = await promisify(execFile)(process.execPath,
        [path.join(__dirname, '../scripts/decode-media.cjs'), input, output, upload.mimeType],
        {timeout: 10000, maxBuffer: 4096, windowsHide: true});
      decoded = JSON.parse(stdout);
    } catch {throw fail('UNSUPPORTED_FORMAT', 415);}
    await fs.chmod(output, 0o600);
    await fs.unlink(input);
    const asset = {_id: id, productExternalId: upload.productExternalId, storageKey: `${id}/image`,
      ...decoded, createdAt: new Date(), createdBy: String(req.staff._id)};
    await fs.writeFile(path.join(directory, 'receipt.json'), JSON.stringify(asset), {flag: 'wx', mode: 0o600});
    // Unknown DB outcome retains files and receipt for reconciliation.
    insertionStarted = true;
    await Asset.create(asset);
    return assetDto(asset);
  } finally {
    try {
      if (directory && !insertionStarted) await fs.rm(directory, {recursive: true, force: true});
    } finally {uploading = false;}
  }
}

async function validateGallery(productExternalId, gallery) {
  if (!Array.isArray(gallery) || gallery.length > 20 || gallery.some(item =>
    !item || Object.keys(item).some(key => !['assetId', 'alt'].includes(key)) || !assetId(item.assetId) ||
    (item.alt !== undefined && (typeof item.alt !== 'string' || item.alt.length > 300))) ||
    new Set(gallery.map(item => item.assetId)).size !== gallery.length) throw fail('VALIDATION_FAILED', 422);
  if (!gallery.length) return;
  const count = await Asset.countDocuments({_id: {$in: gallery.map(item => item.assetId)}, productExternalId});
  if (count !== gallery.length) throw fail('VALIDATION_FAILED', 422);
}

async function resolveAsset(id, publicOnly = false) {
  if (!assetId(id)) throw fail('ASSET_NOT_FOUND', 404);
  const asset = await Asset.findById(id).lean();
  if (!asset) throw fail('ASSET_NOT_FOUND', 404);
  if (publicOnly && !await ProductCard.exists({schemaVersion: 2, externalId: asset.productExternalId,
    'published.content.gallery.assetId': id})) throw fail('ASSET_NOT_FOUND', 404);
  if (asset.storageKey !== `${id}/image`) throw fail('STORAGE_UNAVAILABLE', 503);
  return {asset, file: path.join(mediaRoot(), id, 'image')};
}

// No delete API or automatic cleanup: both content snapshots and pending receipts
// must be considered under the future maintenance/cleanup gate (AC-22).
module.exports = {MAX_BYTES, assetId, mediaRoot, receiveMedia, uploadMedia, validateGallery, resolveAsset};
