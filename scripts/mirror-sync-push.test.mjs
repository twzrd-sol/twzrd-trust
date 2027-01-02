// The bot branch head is the SHA a gate attestation and a merge GO name: an unchanged tree must not move it.
// Every repository here is a throwaway under the OS temp directory; its base branch is named `base`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mirror-sync-push.sh');
const BRANCH = 'automation/intel-mirror-sync';
const BASE = 'base';
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();
const publish = (dir) => git(dir, 'push', '-q', 'origin', `HEAD:refs/heads/${BASE}`);

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mirror-sync-'));
  const remote = join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', BASE, remote);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', remote, seed);
  mkdirSync(join(seed, 'server'));
  writeFileSync(join(seed, 'server/llms.txt'), 'old\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'seed');
  publish(seed);
  return { root, remote, seed };
}
// One scheduled run: a fresh checkout of the base branch, the mirror written and staged, then the script.
function run(ctx, content, n) {
  const work = join(ctx.root, `run${n}`);
  git(ctx.root, 'clone', '-q', '--depth', '1', `file://${ctx.remote}`, work);
  writeFileSync(join(work, 'server/llms.txt'), content);
  git(work, 'add', 'server/llms.txt');
  return execFileSync('bash', [SCRIPT, BRANCH], { cwd: work, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const head = (ctx) => git(ctx.root, '--git-dir', ctx.remote, 'rev-parse', `refs/heads/${BRANCH}`);
const done = (ctx) => rmSync(ctx.root, { recursive: true, force: true });

test('first run pushes; a second run with the same bytes leaves the head unchanged', () => {
  const ctx = setup();
  try {
    assert.equal(run(ctx, 'live-1\n', 1), 'pushed=true');
    const first = head(ctx);
    assert.equal(run(ctx, 'live-1\n', 2), 'pushed=false');
    assert.equal(head(ctx), first);
  } finally { done(ctx); }
});

test('changed live bytes move the head', () => {
  const ctx = setup();
  try {
    run(ctx, 'live-1\n', 1);
    const first = head(ctx);
    assert.equal(run(ctx, 'live-2\n', 2), 'pushed=true');
    assert.notEqual(head(ctx), first);
  } finally { done(ctx); }
});

test('a moved base branch changes the tree, so the bot branch is rebuilt on it', () => {
  const ctx = setup();
  try {
    run(ctx, 'live-1\n', 1);
    const first = head(ctx);
    writeFileSync(join(ctx.seed, 'other.txt'), 'x\n');
    git(ctx.seed, 'add', '.');
    git(ctx.seed, 'commit', '-q', '-m', 'base moves');
    publish(ctx.seed);
    assert.equal(run(ctx, 'live-1\n', 2), 'pushed=true');
    assert.notEqual(head(ctx), first);
  } finally { done(ctx); }
});
