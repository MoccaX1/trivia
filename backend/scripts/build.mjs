import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const buildId = process.env.TRIVIA_BUILD_ID || randomUUID();
if (!/^[A-Za-z0-9._-]{1,128}(?![\s\S])/.test(buildId)) throw new Error('Invalid TRIVIA_BUILD_ID');

const sha = process.env.TRIVIA_GIT_SHA || git('rev-parse', '--short=12', 'HEAD');
const changes = git('status', '--porcelain');
const dirty = process.env.TRIVIA_GIT_DIRTY || undefined;
if (dirty !== undefined && dirty !== 'true' && dirty !== 'false')
  throw new Error('Invalid TRIVIA_GIT_DIRTY');

const info = {
  version,
  buildId,
  builtAt: new Date().toISOString(),
  gitSha: sha && /^[0-9a-f]{7,64}(?![\s\S])/i.test(sha) ? sha.slice(0, 12) : null,
  dirty: dirty === undefined ? (changes === null ? null : changes !== '') : dirty === 'true',
};

const result = spawnSync(
  process.execPath,
  ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
  { stdio: 'inherit' },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (result.status === 0) writeFileSync('dist/build-info.json', JSON.stringify(info) + '\n');
