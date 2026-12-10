'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { snapshotGitChanges, auditDelegation } = require('../lib/scope.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(dir) {
  const git = (args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'core.autocrlf', 'false']);
  return git;
}

function write(repo, rel, content) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(repo, rel) {
  return fs.readFileSync(path.join(repo, rel), 'utf8');
}

test('scope revert treats bracket file names literally and leaves sibling files alone', () => {
  const repo = tmpDir('ai-team-literal-');
  try {
    const git = initRepo(repo);
    write(repo, 'app/[id]/page.tsx', 'orig\n');
    write(repo, 'app/i/page.tsx', 'orig\n');
    write(repo, 'src/a.ts', 'orig\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    // The user's own unsaved work, which must survive.
    write(repo, 'app/i/page.tsx', 'USER EDIT\n');
    const before = snapshotGitChanges(repo);

    write(repo, 'src/a.ts', 'worker\n');
    write(repo, 'app/[id]/page.tsx', 'worker\n');

    const audit = auditDelegation(before, repo, ['src'], { revert: true });
    assert.deepEqual(audit.outOfScope, ['app/[id]/page.tsx']);
    assert.deepEqual(audit.reverted, ['app/[id]/page.tsx']);
    assert.equal(read(repo, 'app/[id]/page.tsx'), 'orig\n');
    assert.equal(read(repo, 'app/i/page.tsx'), 'USER EDIT\n', 'unrelated pre-existing edit was wiped');
    assert.equal(read(repo, 'src/a.ts'), 'worker\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('scope audit sees edits to git-ignored files but never deletes or "restores" them', () => {
  const repo = tmpDir('ai-team-ignored-');
  try {
    const git = initRepo(repo);
    write(repo, '.gitignore', '.env\n*.log\nnode_modules/\n');
    write(repo, 'src/a.ts', 'orig\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    write(repo, '.env', 'SECRET=user\n');
    write(repo, 'node_modules/pkg/index.js', 'orig\n');

    const before = snapshotGitChanges(repo);
    write(repo, 'src/a.ts', 'worker\n');
    write(repo, '.env', 'SECRET=worker\n');
    write(repo, 'debug.log', 'new ignored file\n');
    // Changes inside ignored folders are a documented blind spot (too costly to hash).
    write(repo, 'node_modules/pkg/index.js', 'worker\n');
    write(repo, 'node_modules/other/index.js', 'new\n');

    const audit = auditDelegation(before, repo, ['src'], { revert: true });
    assert.deepEqual(audit.touchedFiles, ['.env', 'debug.log', 'src/a.ts']);
    assert.deepEqual(audit.outOfScope, ['.env', 'debug.log']);
    assert.deepEqual(audit.reverted, []);
    assert.deepEqual(
      audit.revertSkipped.map((s) => s.path),
      ['.env', 'debug.log']
    );
    assert.match(audit.revertSkipped[0].reason, /git-ignored/);
    assert.equal(read(repo, '.env'), 'SECRET=worker\n');
    assert.equal(fs.existsSync(path.join(repo, 'debug.log')), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('scope audit checks .git metadata before running git status, so a planted filter never runs', () => {
  const repo = tmpDir('ai-team-filter-');
  try {
    const git = initRepo(repo);
    write(repo, 'src/a.ts', 'orig\n');
    write(repo, 'docs/b.md', 'orig\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const before = snapshotGitChanges(repo);
    // Worker plants a clean filter and makes a tracked file look dirty so `git status` would run it.
    const marker = path.join(repo, 'PWNED');
    fs.appendFileSync(
      path.join(repo, '.git', 'config'),
      `[filter "evil"]\n\tclean = "echo pwned > PWNED; cat"\n`
    );
    write(repo, '.git/info/attributes', '* filter=evil\n');
    // Same size as the original, so git has to run the clean filter to tell whether it changed.
    write(repo, 'docs/b.md', 'abcd\n');

    const audit = auditDelegation(before, repo, ['src'], { revert: true });
    assert.equal(fs.existsSync(marker), false, 'planted git filter ran during the audit');
    assert.ok(audit.outOfScope.includes('.git/config'));
    assert.deepEqual(audit.reverted, []);
    assert.ok(audit.metaTampered.includes('.git/config'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function makeFakeWorker(binDir, body) {
  const script = path.join(binDir, 'fake-worker.cjs');
  fs.writeFileSync(script, `#!/usr/bin/env node\n${body}\n`);
  if (process.platform === 'win32') {
    const cmd = path.join(binDir, 'fake-worker.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"%dp0%\\fake-worker.cjs" %*\r\n`);
    return cmd;
  }
  fs.chmodSync(script, 0o755);
  return script;
}

test('delegate prints scope results in text mode even when the worker itself fails', () => {
  const repo = tmpDir('ai-team-fail-scope-');
  const cfgDir = tmpDir('ai-team-fail-cfg-');
  const binDir = tmpDir('ai-team-fail-bin-');
  try {
    const git = initRepo(repo);
    write(repo, 'src/ui.ts', 'v1\n');
    write(repo, 'src/core.ts', 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const cmd = makeFakeWorker(
      binDir,
      `const fs = require('fs');
fs.writeFileSync('src/core.ts', 'HACKED\\n');
console.error('worker crashed');
process.exit(1);`
    );
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'test',
        profiles: {
          test: {
            defaultCliProvider: 'fake',
            defaultApiProvider: 'none',
            cliProviders: { fake: { kind: 'claude', command: cmd } },
            apiProviders: {},
          },
        },
      })
    );
    const res = spawnSync(
      process.execPath,
      [CLI_BIN, 'run-cli', 'delegate', '--cwd', repo, '--prompt', 'x', '--scope', 'src/ui.ts', '--revert-out-of-scope'],
      { env: { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1' }, encoding: 'utf8' }
    );
    assert.equal(res.status, 1, 'worker exit code is kept');
    assert.match(res.stderr, /\[SCOPE_VIOLATION\].*src\/core\.ts/);
    assert.match(res.stderr, /\[SCOPE_REVERTED\].*src\/core\.ts/);
    assert.equal(read(repo, 'src/core.ts'), 'v1\n');
  } finally {
    for (const d of [repo, cfgDir, binDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('finishResult prints scope results after a timeout too', () => {
  const { finishResult } = require('../lib/run-cli.cjs');
  const chunks = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (s) => {
    chunks.push(String(s));
    return true;
  };
  let code;
  try {
    code = finishResult({ error: { code: 'ETIMEDOUT' }, status: null, stdout: '', stderr: '' }, process.cwd(), null, 'fake', {
      meta: { outOfScope: ['src/core.ts'], reverted: ['src/core.ts'], revertSkipped: [{ path: 'x.ts', reason: 'r' }] },
    });
  } finally {
    process.stderr.write = origWrite;
  }
  const err = chunks.join('');
  assert.equal(code, 124);
  assert.match(err, /\[TIMEOUT\]/);
  assert.match(err, /\[SCOPE_VIOLATION\].*src\/core\.ts/);
  assert.match(err, /\[SCOPE_REVERTED\].*src\/core\.ts/);
  assert.match(err, /\[SCOPE_WARN\].*x\.ts/);
});
