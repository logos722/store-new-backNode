// Explicit Docker check for the downloaded-copy probe; no production data.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const image = process.argv[2] || 'gelion-ac24-check';
const prefix = 'downloaded-drill-' + randomUUID();
const mongo = prefix + '-mongo', app = prefix + '-app';
const names = ['images', 'xml', 'uploads', 'media', 'report'];
const targets = ['/app/public/images', '/app/data', '/var/lib/gelion/uploads', '/var/lib/gelion/media', '/restore'];
const volumes = names.map(name => prefix + '-' + name);
const mounts = volumes.flatMap((name, index) => ['-v', name + ':' + targets[index]]);
const env = ['-e', `MONGO_URI=mongodb://${mongo}:27017/gelion`, '-e', 'NODE_ENV=test',
  '-e', 'MEDIA_ROOT=/var/lib/gelion/media'];
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8', timeout: 120000,
  stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 ** 2}).trim();
const cleanup = (...args) => {try {docker(...args);} catch {}};
const pause = () => new Promise(resolve => setTimeout(resolve, 300));
try {
  docker('network', 'create', '--internal', prefix);
  for (const volume of volumes) docker('volume', 'create', volume);
  docker('run', '-d', '--name', mongo, '--network', prefix,
    'mongo:8.0.34@sha256:b9924c330a8bbc5800fe9c69f04a84e221eca7b28fd049a0354147d9908fa142',
    '--bind_ip_all', '--setParameter', 'ttlMonitorEnabled=false');
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {docker('exec', mongo, 'mongosh', '--quiet', '--eval', 'quit(db.adminCommand({ping:1}).ok?0:1)'); ready = true; break;}
    catch {await pause();}
  }
  assert.ok(ready);
  docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', ...mounts, image, '-c',
    'chown 1000:1000 /app/public/images /app/data /var/lib/gelion/uploads /var/lib/gelion/media /restore');
  docker('run', '--rm', '--network', prefix, '--entrypoint', 'node', ...env, ...mounts, image, '-e', `
    const mongoose = require('mongoose'), fs = require('fs');
    (async () => {
      await mongoose.connect(process.env.MONGO_URI);
      await mongoose.connection.db.collection('products').insertOne({externalId:'fixture',slug:'fixture-url',name:'Fixture',price:12,quantity:0});
      fs.writeFileSync('/app/public/images/fixture.jpg','fixture-image');
      fs.writeFileSync('/app/data/import.xml','fixture-xml');
      await mongoose.disconnect();
    })().catch(() => process.exit(1));
  `);
  docker('run', '-d', '--name', app, '--network', prefix, '--entrypoint', 'node', ...env, ...mounts,
    '-v', `${root}/deploy/checks/downloaded-restore-probe.cjs:/restore-tools/probe.cjs:ro`,
    '-v', `${root}/scripts/restore-application.cjs:/app/scripts/restore-application.cjs:ro`,
    image, '/app/scripts/restore-application.cjs');
  ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {docker('exec', app, 'node', '-e', "fetch('http://127.0.0.1:5000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"); ready = true; break;}
    catch {await pause();}
  }
  assert.ok(ready);
  const first = JSON.parse(docker('exec', app, 'node', '/restore-tools/probe.cjs'));
  assert.equal(first.productsChecked, 1); assert.equal(first.imagesChecked, 1); assert.equal(first.sourceManifest, false);
  docker('exec', app, 'node', '-e', "require('fs').copyFileSync('/restore/restored-manifest.json','/restore/source-manifest.json')");
  assert.equal(JSON.parse(docker('exec', app, 'node', '/restore-tools/probe.cjs')).sourceManifest, true);
  docker('run', '--rm', '--entrypoint', 'node', ...mounts, image, '-e',
    "require('fs').writeFileSync('/app/public/images/fixture.jpg','corrupt')");
  assert.throws(() => docker('exec', app, 'node', '/restore-tools/probe.cjs'));
  console.log('Isolated saved app: legacy/full-manifest verification, real HTTP/files and corruption rejection passed');
} finally {
  for (const name of [app, mongo]) cleanup('rm', '-f', name);
  cleanup('network', 'rm', prefix);
  for (const volume of volumes) cleanup('volume', 'rm', volume);
}
