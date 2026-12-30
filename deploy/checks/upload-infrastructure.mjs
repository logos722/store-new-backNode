// Real production image + Nginx + disposable Mongo; no production env or ports.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const image = process.argv[2] || 'gelion-check';
const prefix = 'ac21-' + randomUUID();
const mongo = prefix + '-mongo';
const backend = prefix + '-backend';
const nginx = prefix + '-nginx';
const volumes = ['uploads', 'media', 'legacy'].map(name => prefix + '-' + name);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ac21-docker-'));
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 180000, maxBuffer: 1024 ** 2, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const cleanup = (...args) => {try {docker(...args);} catch {/* Retain the original test error. */}};
const mounts = volumes.flatMap((volume, index) => ['-v', `${volume}:${[
  '/var/lib/gelion/uploads', '/var/lib/gelion/media', '/app/public/images',
][index]}${index === 2 ? ':ro' : ''}`]);
const environment = ['NODE_ENV=production', 'PUBLIC_URL=https://shop.example.invalid',
  `MONGO_URI=mongodb://${mongo}:27017/ac21_fixture`,
  'IMPORT_UPLOAD_ROOT=/var/lib/gelion/uploads', 'IMPORT_7Z_PATH=/usr/bin/7z',
  'MEDIA_ROOT=/var/lib/gelion/media', 'IMPORT_WORKER_ENABLED=false', 'COMMERCE_ML_PRICE_TYPE_ID=retail'];

function startBackend() {
  docker('run', '-d', '--name', backend, '--network', prefix, '--init', '--stop-timeout', '30',
    '--memory', '1536m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    ...mounts, '-v', `${root}/deploy/checks:/checks:ro`, '-v', `${root}/test/fixtures/commerceml:/fixtures:ro`,
    ...environment.flatMap(value => ['-e', value]), image);
}
async function waitForMongo() {
  // Match Compose's service_healthy dependency instead of racing first DB startup.
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      docker('exec', mongo, 'mongosh', '--quiet',
        'mongodb://127.0.0.1:27017/?serverSelectionTimeoutMS=1000&connectTimeoutMS=1000',
        '--eval', 'quit(db.adminCommand({ping:1}).ok ? 0 : 1)');
      return;
    } catch {await new Promise(resolve => setTimeout(resolve, 500));}
  }
  throw new Error('Fixture Mongo did not become ready');
}
async function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      docker('exec', backend, 'node', '-e',
        "fetch('http://127.0.0.1:5000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))");
      return;
    } catch {await new Promise(resolve => setTimeout(resolve, 500));}
  }
  throw new Error('Backend did not become ready');
}

try {
  docker('network', 'create', '--internal', prefix);
  for (const volume of volumes) docker('volume', 'create', volume);
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh',
    '-v', `${volumes[0]}:/storage/uploads`, '-v', `${volumes[1]}:/storage/media`, '-v', `${volumes[2]}:/legacy`, image,
    '-c', 'chown 1000:1000 /storage/uploads /storage/media; chmod 700 /storage/uploads /storage/media; printf legacy-fixture > /legacy/ac21.txt');
  docker('run', '-d', '--name', mongo, '--network', prefix,
    'mongo:8.0.34@sha256:b9924c330a8bbc5800fe9c69f04a84e221eca7b28fd049a0354147d9908fa142', '--bind_ip_all');
  await waitForMongo();
  startBackend();
  await waitReady();
  assert.equal(docker('exec', backend, 'id', '-u'), '1000');
  assert.equal(JSON.parse(docker('exec', backend, 'node', 'scripts/check-storage.cjs')).imports, true);

  // Keep the production locations/limits. Simulate TLS termination in this private
  // network; no host ports or actual certificates are needed for the fixture.
  let configuration = await fs.readFile(path.join(root, 'deploy/nginx/https.conf'), 'utf8');
  configuration = configuration.replace(/server \{[^}]*return 301[^}]*\}\s*/s, '')
    .replace(/listen (?:\[::\]:)?443 ssl;/g, match => match.includes('[::]') ? '' : 'listen 8080;')
    .replace(/^\s*ssl_.*;$/gm, '')
    .replace('proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_set_header X-Forwarded-Proto https;');
  await fs.writeFile(path.join(temporary, 'default.conf'), configuration);
  const startNginx = () => docker('run', '-d', '--name', nginx, '--network', `container:${backend}`,
    '-v', `${temporary}/default.conf:/etc/nginx/conf.d/default.conf:ro`,
    'nginx:stable-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce');
  startNginx();
  docker('exec', nginx, 'nginx', '-t');
  const run = mode => docker('exec', backend, 'node', '/checks/upload-probe.cjs', mode);
  run('seed');
  run('upload');
  // Recreate (not just restart) the application; database/files remain in volumes.
  docker('rm', '-f', nginx);
  docker('stop', backend);
  assert.equal(JSON.parse(docker('inspect', '--format', '{{json .State}}', backend)).ExitCode, 0);
  docker('rm', backend);
  startBackend();
  await waitReady();
  startNginx();
  run('persisted');
  docker('rm', '-f', nginx);
  docker('stop', backend);
  docker('rm', backend);
  environment[environment.indexOf('IMPORT_WORKER_ENABLED=false')] = 'IMPORT_WORKER_ENABLED=true';
  startBackend();
  await waitReady();
  run('processed');
  docker('stop', backend);
  assert.equal(JSON.parse(docker('inspect', '--format', '{{json .State}}', backend)).ExitCode, 0);
  console.log('AC-21: Linux image, 7z, staff uploads through Nginx, limits, private files, recreation, worker preparation and graceful stop passed');
} catch (error) {
  for (const name of [mongo, backend, nginx]) {
    try {
      console.error(name, docker('inspect', '--format', '{{json .State}}', name));
      // docker logs sends container stderr to stderr; capture both fixture streams.
      execFileSync('docker', ['logs', '--tail', '30', name], {timeout: 10000, stdio: 'inherit'});
    } catch {/* Missing containers have no logs. */}
  }
  throw error;
} finally {
  for (const name of [nginx, backend, mongo]) cleanup('rm', '-f', '-v', name);
  for (const volume of volumes) cleanup('volume', 'rm', volume);
  cleanup('network', 'rm', prefix);
  await fs.rm(temporary, {recursive: true, force: true});
}
