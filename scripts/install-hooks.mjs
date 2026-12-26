import { existsSync, chmodSync } from 'node:fs';
import { git } from './git-utils.mjs';

// Packaged sources/container dependencies and CI must not configure local Git.
if (existsSync('.git') && !process.env.CI) {
  let existing = '';
  try { existing = git('config', '--get', 'core.hooksPath').trim(); }
  catch (error) { if (error.status !== 1) throw error; }
  if (existing && existing !== '.githooks') {
    throw new Error(`Existing hooksPath=${existing}; integrate project hooks before installing.`);
  }
  if (!existing && existsSync(git('rev-parse', '--git-path', 'hooks/pre-commit').trim())) {
    throw new Error('Existing pre-commit hook found; integrate it before installing project hooks.');
  }
  chmodSync('.githooks/pre-commit', 0o755);
  git('config', '--local', 'core.hooksPath', '.githooks');
  console.log('Installed project pre-commit guard.');
}
