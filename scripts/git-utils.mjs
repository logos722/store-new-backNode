import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';

export function git(...args) {
  return execFileSync('git', [
    '-c', `safe.directory=${process.cwd().replaceAll('\\', '/')}`, ...args,
  ], { encoding: 'utf8' });
}

export function assertCommitTree() {
  const reject = () => {
    throw new Error('Stage all changes before committing (including new files). No automatic staging or stash.');
  };
  if (git('diff', '--no-ext-diff', '--name-only').trim() ||
      git('ls-files', '--others', '--exclude-standard').trim()) reject();
  const index = git('ls-files', '--stage', '-z');
  const files = [];
  for (const entry of index.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(entry);
    if (!match || match[3] !== '0') throw new Error('Resolve index conflicts before committing.');
    const [, mode, oid, , file] = match;
    if (mode === '160000') throw new Error('Submodules require a project-specific validation strategy.');
    const stat = lstatSync(file);
    const contents = stat.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : readFileSync(file);
    // Hash through Git so CRLF and attributes are interpreted like staging, even
    // for assume-unchanged/skip-worktree entries that a normal diff may omit.
    const args = ['-c', `safe.directory=${process.cwd().replaceAll('\\', '/')}`, 'hash-object'];
    if (!stat.isSymbolicLink()) args.push(`--path=${file}`);
    args.push('--stdin');
    const current = execFileSync('git', args, { input: contents, encoding: 'utf8' }).trim();
    if (current !== oid) reject();
    files.push([file, createHash('sha256').update(contents).digest('hex')]);
  }
  return JSON.stringify({ index, files });
}
