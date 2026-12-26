import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, cpSync, chmodSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Hooks inherit GIT_INDEX_FILE etc. Never let a fixture touch the real index.
const localKeys = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split(/\r?\n/);
function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'backend-guard-'));
  const env = { ...process.env, CI: '', PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
  for (const key of localKeys) delete env[key];
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', `safe.directory=${cwd.replaceAll('\\', '/')}`, ...args], { cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const node = (...args) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 20000 });
  git('init', '--quiet');
  git('config', 'user.email', 'guard@example.invalid');
  git('config', 'user.name', 'Guard fixture');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(path.join(cwd, 'scripts'));
  mkdirSync(path.join(cwd, '.githooks'));
  for (const file of ['git-utils.mjs', 'pre-commit.mjs', 'install-hooks.mjs', 'check-environment.mjs']) {
    cpSync(path.join(root, 'scripts', file), path.join(cwd, 'scripts', file));
  }
  cpSync(path.join(root, '.githooks/pre-commit'), path.join(cwd, '.githooks/pre-commit'));
  // Match a fresh checkout of the tracked 100644 hook, regardless of the
  // source checkout's permissions (prepare or a Windows mount can change them).
  chmodSync(path.join(cwd, '.githooks/pre-commit'), 0o644);
  writeFileSync(path.join(cwd, 'scripts/validate.mjs'), 'process.exit(0);\n');
  writeFileSync(path.join(cwd, 'sample.txt'), 'one\n');
  git('add', '.');
  return { cwd, env, git, node, write: (file, value) => writeFileSync(path.join(cwd, file), value) };
}
test('installer enables a real successful commit after staging hook permissions', t => {
  const f = fixture(t);
  assert.equal(f.node('scripts/install-hooks.mjs').status, 0);
  assert.equal(f.git('config', '--local', '--get', 'core.hooksPath').trim(), '.githooks');
  if (process.platform !== 'win32') {
    assert.match(f.git('diff', '--summary'), /mode change 100644 => 100755 \.githooks\/pre-commit/);
    const unstaged = f.node('scripts/pre-commit.mjs');
    assert.notEqual(unstaged.status, 0);
    assert.match(unstaged.stderr, /Stage all changes/);
  }
  f.git('add', '--', '.githooks/pre-commit');
  assert.doesNotThrow(() => f.git('commit', '--quiet', '-m', 'fixture'));
});
test('guard blocks untracked and partially staged files without altering index', t => {
  const f = fixture(t);
  const index = f.git('ls-files', '--stage');
  f.write('new.txt', 'new\n');
  assert.notEqual(f.node('scripts/pre-commit.mjs').status, 0);
  f.git('add', 'new.txt');
  f.write('sample.txt', 'two\n');
  const rejected = f.node('scripts/pre-commit.mjs');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Stage all changes/);
  assert.equal(f.git('show', ':sample.txt'), 'one\n');
  assert.ok(index.includes('sample.txt'));
});
test('guard blocks skipped worktree changes even when git diff omits them', t => {
  const f = fixture(t);
  f.git('update-index', '--assume-unchanged', 'sample.txt');
  f.write('sample.txt', 'hidden change\n');
  assert.notEqual(f.node('scripts/pre-commit.mjs').status, 0);
});
test('failing validation prevents a real commit', t => {
  const f = fixture(t);
  f.write('scripts/validate.mjs', "console.error('fixture validation failed'); process.exit(7);\n");
  f.git('add', '.');
  assert.equal(f.node('scripts/install-hooks.mjs').status, 0);
  f.git('add', '--', '.githooks/pre-commit');
  assert.throws(() => f.git('commit', '--quiet', '-m', 'must fail'), error => {
    assert.match(error.stderr.toString(), /fixture validation failed/);
    return true;
  });
  assert.throws(() => f.git('rev-parse', '--verify', 'HEAD'));
});
test('guard rejects changes staged during validation', t => {
  const f = fixture(t);
  f.write('scripts/validate.mjs', "import {writeFileSync} from 'node:fs'; import {git} from './git-utils.mjs'; writeFileSync('sample.txt','changed'); git('add','sample.txt');\n");
  f.git('add', '.');
  const result = f.node('scripts/pre-commit.mjs');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed during validation/);
});
test('guard rejects working file changes during validation', t => {
  const f = fixture(t);
  f.write('scripts/validate.mjs', "import {writeFileSync} from 'node:fs'; writeFileSync('sample.txt','changed');\n");
  f.git('add', '.');
  assert.notEqual(f.node('scripts/pre-commit.mjs').status, 0);
  assert.equal(f.git('show', ':sample.txt'), 'one\n');
});
test('installer preserves existing hooksPath and hook', t => {
  const f = fixture(t);
  f.git('config', 'core.hooksPath', 'custom-hooks');
  assert.notEqual(f.node('scripts/install-hooks.mjs').status, 0);
  assert.equal(f.git('config', '--get', 'core.hooksPath').trim(), 'custom-hooks');
  f.git('config', '--unset', 'core.hooksPath');
  f.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 9\n');
  assert.notEqual(f.node('scripts/install-hooks.mjs').status, 0);
  assert.equal(readFileSync(path.join(f.cwd, '.git/hooks/pre-commit'), 'utf8'), '#!/bin/sh\nexit 9\n');
});
test('installer skips CI and packaged sources with no Git metadata', t => {
  const f = fixture(t);
  const ci = spawnSync(process.execPath, ['scripts/install-hooks.mjs'], { cwd: f.cwd, env: { ...f.env, CI: 'true' }, encoding: 'utf8' });
  assert.equal(ci.status, 0);
  assert.throws(() => f.git('config', '--get', 'core.hooksPath'));
  const packaged = path.join(f.cwd, 'packaged');
  mkdirSync(packaged);
  cpSync(path.join(f.cwd, 'scripts'), path.join(packaged, 'scripts'), { recursive: true });
  assert.equal(spawnSync(process.execPath, ['scripts/install-hooks.mjs'], { cwd: packaged, env: f.env }).status, 0);
  assert.equal(existsSync(path.join(packaged, '.git')), false);
});
test('environment check rejects wrong Node, manifest drift and installed dependency drift', t => {
  const f = fixture(t);
  f.write('.nvmrc', '0.0.0\n');
  const manifest = { dependencies: { fixture: '^1.0.0' } };
  f.write('package.json', JSON.stringify(manifest));
  f.write('package-lock.json', JSON.stringify({ packages: { '': manifest, 'node_modules/fixture': { version: '1.0.0' } } }));
  mkdirSync(path.join(f.cwd, 'node_modules/fixture'), { recursive: true });
  f.write('node_modules/fixture/package.json', '{"version":"1.0.0"}');
  assert.notEqual(f.node('scripts/check-environment.mjs').status, 0);
  f.write('.nvmrc', `${process.versions.node}\n`);
  assert.equal(f.node('scripts/check-environment.mjs').status, 0);
  f.write('node_modules/fixture/package.json', '{"version":"2.0.0"}');
  assert.notEqual(f.node('scripts/check-environment.mjs').status, 0);
  f.write('node_modules/fixture/package.json', '{"version":"1.0.0"}');
  f.write('package.json', '{"dependencies":{"fixture":"^2.0.0"}}');
  assert.notEqual(f.node('scripts/check-environment.mjs').status, 0);
});
