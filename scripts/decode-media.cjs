// Separate process gives the caller a hard deadline even inside native decoding.
const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(1);

async function decode() {
  const [input, output, declaredMime] = process.argv.slice(2);
  const image = sharp(input, {limitInputPixels: 16000000, failOn: 'warning'});
  const metadata = await image.metadata();
  const mimeType = {jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp'}[metadata.format];
  if (!mimeType || mimeType !== declaredMime || (metadata.pages || 1) !== 1 ||
      !metadata.width || !metadata.height || metadata.width > 8000 || metadata.height > 8000) {
    throw new Error('Invalid image');
  }
  // Full decode/re-encode strips client metadata and trailing payloads.
  const result = await image.rotate().toFormat(metadata.format).timeout({seconds: 8}).toFile(output);
  if (result.size > 10 * 1024 ** 2) throw new Error('Output too large');
  process.stdout.write(JSON.stringify({mimeType, bytes: result.size, width: result.width, height: result.height}));
}
decode().catch(() => {process.exitCode = 1;});
