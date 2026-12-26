import { spawnSync } from 'node:child_process';

// Offline local checks. Infrastructure checks and network audit stay in CI.
for (const [label, args] of [
  ['environment', ['scripts/check-environment.mjs']],
  ['syntax', ['scripts/check.cjs']],
  ['tests (application and commit guard)', ['--test']],
]) {
  console.log(`\n--- ${label} ---`);
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
