import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const readJson = file => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
const expected = readFileSync(new URL('.nvmrc', root), 'utf8').trim().replace(/^v/, '');
assert.equal(process.versions.node, expected, `Use Node ${expected} from .nvmrc`);
const manifest = readJson('package.json');
const lock = readJson('package-lock.json');
for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  assert.deepEqual(manifest[kind] || {}, lock.packages[''][kind] || {}, `${kind}: manifest differs from lockfile; run npm install --package-lock-only`);
}
const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
for (const name of Object.keys(dependencies)) {
  const installed = readJson(`node_modules/${name}/package.json`);
  assert.equal(installed.version, lock.packages[`node_modules/${name}`]?.version,
    `${name}: installed version differs from package-lock.json; run npm ci`);
}
console.log(`Node ${expected}; ${Object.keys(dependencies).length} direct dependencies match lockfile`);
