// Disposable real Mongo/image roundtrip, including the actual import worker.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const image = process.argv[2] || 'gelion-check';
const mongoImage = 'mongo:8.0.34@sha256:b9924c330a8bbc5800fe9c69f04a84e221eca7b28fd049a0354147d9908fa142';
const prefix = 'ac22-' + randomUUID();
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ac22-roundtrip-'));
const manifestFile = path.join(temporary, 'manifest.json');
const manifestMount = ['-v', `${manifestFile}:/backup/manifest.json:ro`];
const containers = [];
const volumes = [];
const names = ['images', 'xml', 'uploads', 'media'];
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 ** 2,
  stdio: ['pipe', 'pipe', 'pipe']}).trim();
const cleanup = (...args) => {try {docker(...args);} catch {}};
const pause = () => new Promise(resolve => setTimeout(resolve, 300));
const makeContainer = name => {const id = `${prefix}-${name}`; containers.push(id); return id;};
const source = makeContainer('source');
const restored = makeContainer('restored');
const worker = makeContainer('worker');
const guard = makeContainer('backup');
const candidate = makeContainer('candidate');
const application = makeContainer('application');
const mounted = (group, targets) => names.flatMap((name, index) => ['-v', `${prefix}-${group}-${name}:${targets[index]}`]);
const appTargets = ['/app/public/images', '/app/data', '/var/lib/gelion/uploads', '/var/lib/gelion/media'];
const lockMount = ['-v', `${prefix}-coordination:/coordination`, '-e', 'HOST_WRITER_LOCK=/coordination/writers.lock'];
async function ready(mongo) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {docker('exec', mongo, 'mongosh', '--quiet', '--eval', 'quit(db.adminCommand({ping:1}).ok ? 0 : 1)'); return;}
    catch {await pause();}
  }
  throw new Error('Fixture Mongo unavailable');
}
try {
  docker('network', 'create', '--internal', prefix);
  for (const name of ['coordination', ...['source', 'restored'].flatMap(group => names.map(name => `${group}-${name}`))]) {
    volumes.push(`${prefix}-${name}`); docker('volume', 'create', `${prefix}-${name}`);
  }
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', ...mounted('source', appTargets), ...lockMount, image, '-c',
    'chown 1000:1000 /app/public/images /app/data /var/lib/gelion/uploads /var/lib/gelion/media; touch /coordination/writers.lock; chown 1000:1000 /coordination/writers.lock');
  for (const mongo of [source, restored]) docker('run', '-d', '--name', mongo, '--network', prefix, mongoImage,
    '--bind_ip_all', '--setParameter', 'ttlMonitorEnabled=false');
  await ready(source); await ready(restored);
  const env = mongo => ['-e', `MONGO_URI=mongodb://${mongo}:27017/gelion`, '-e', 'NODE_ENV=test',
    '-e', 'MEDIA_ROOT=/var/lib/gelion/media'];
  docker('run', '--rm', '--network', prefix, ...env(source), ...mounted('source', appTargets), ...lockMount,
    '-v', `${root}/deploy/checks:/checks:ro`, image, 'node', '/checks/catalog-maintenance-probe.cjs', 'seed');
  docker('run', '-d', '--name', worker, '--init', '--network', prefix, ...env(source), ...mounted('source', appTargets), ...lockMount,
    '-v', `${root}/deploy/checks:/checks:ro`, image, 'node', '/checks/catalog-maintenance-probe.cjs', 'hold-worker');
  let claimed = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (docker('logs', worker).includes('WORKER_CLAIMED')) {claimed = true; break;}
    await pause();
  }
  assert.ok(claimed);
  assert.throws(() => docker('run', '--rm', '--entrypoint', 'flock', ...lockMount, image, '-x', '-n', '/coordination/writers.lock', 'true'));
  docker('stop', '-t', '30', worker);
  assert.equal(docker('inspect', '--format', '{{.State.ExitCode}}', worker), '0');
  assert.match(docker('logs', worker), /WORKER_DRAINED/);
  // The host exclusive lock outlives the stopped process and blocks a new image.
  docker('run', '-d', '--name', guard, '--entrypoint', 'flock', ...lockMount, image,
    '-x', '-F', '/coordination/writers.lock', 'node', '-e', "console.log('BACKUP_LOCKED'); setInterval(()=>{},1000)");
  for (let attempt = 0; attempt < 60 && !docker('logs', guard).includes('BACKUP_LOCKED'); attempt++) await pause();
  assert.match(docker('logs', guard), /BACKUP_LOCKED/);
  docker('run', '-d', '--name', candidate, ...lockMount, image, 'node', '-e', "console.log('CANDIDATE_STARTED')");
  await pause(); assert.equal(docker('logs', candidate), '');
  docker('exec', source, 'mongosh', '--quiet', '--eval', 'db.fsyncLock()');
  const manifest = docker('run', '--rm', '--network', prefix, '--entrypoint', 'node', ...env(source), ...mounted('source', appTargets),
    image, 'scripts/catalog-maintenance.cjs', 'manifest');
  await fs.writeFile(manifestFile, manifest);
  // The host runner and image node user have different UIDs on Linux. Keep the
  // mkdtemp directory private and bind only this readable fixture file into app.
  await fs.chmod(manifestFile, 0o644);
  docker('run', '--rm', '--user', '10001:10001', '--network', 'none', '--entrypoint', 'node', ...manifestMount,
    image, '-e', "JSON.parse(require('node:fs').readFileSync('/backup/manifest.json', 'utf8'))");
  const dump = execFileSync('docker', ['exec', source, 'mongodump', '--db', 'gelion', '--archive', '--gzip'],
    {maxBuffer: 8 * 1024 ** 2, stdio: ['pipe', 'pipe', 'pipe']});
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', ...mounted('source', names.map(name => `/files/${name}`)),
    '-v', `${temporary}:/backup`, image, '-c', 'tar -C /files -czf /backup/files.tar.gz images xml uploads media');
  docker('exec', source, 'mongosh', '--quiet', '--eval', 'db.fsyncUnlock()');
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', ...mounted('restored', names.map(name => `/files/${name}`)),
    '-v', `${temporary}:/backup:ro`, image, '-c', 'tar -C /files -xzf /backup/files.tar.gz');
  execFileSync('docker', ['exec', '-i', restored, 'mongorestore', '--archive', '--gzip'],
    {input: dump, maxBuffer: 8 * 1024 ** 2, stdio: ['pipe', 'pipe', 'pipe']});
  docker('rm', '-f', guard);
  assert.equal(docker('wait', candidate), '0');
  assert.match(docker('logs', candidate), /CANDIDATE_STARTED/);
  docker('run', '-d', '--name', application, '--init', '--network', prefix, ...env(restored), ...mounted('restored', appTargets),
    ...manifestMount, image, 'node', 'scripts/restore-application.cjs');
  let live = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {docker('exec', application, 'node', '-e', "fetch('http://127.0.0.1:5000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"); live = true; break;}
    catch {await pause();}
  }
  assert.ok(live);
  const verified = docker('exec', application, 'node', 'scripts/catalog-maintenance.cjs', 'verify', '/backup/manifest.json');
  assert.match(verified, /verified/);
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', ...mounted('restored', appTargets), image, '-c', 'echo corrupt > /app/public/images/legacy.jpg');
  assert.throws(() => docker('exec', application, 'node', 'scripts/catalog-maintenance.cjs', 'verify', '/backup/manifest.json'));
  console.log('Actual worker graceful stop, host lock exclusion, Mongo/files roundtrip, app/reader/links and corruption rejection passed');
} finally {
  for (const container of containers.reverse()) cleanup('rm', '-f', container);
  cleanup('network', 'rm', prefix);
  for (const volume of volumes) cleanup('volume', 'rm', volume);
  await fs.rm(temporary, {recursive: true, force: true});
}
