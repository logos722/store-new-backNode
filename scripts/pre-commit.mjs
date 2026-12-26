import { spawnSync } from 'node:child_process';
import { assertCommitTree } from './git-utils.mjs';

try {
  const before = assertCommitTree();
  const result = spawnSync(process.execPath, ['scripts/validate.mjs'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
  if (before !== assertCommitTree()) throw new Error('Index or working files changed during validation. Retry the commit.');
} catch (error) {
  console.error(`Commit blocked: ${error.message}`);
  process.exit(1);
}
