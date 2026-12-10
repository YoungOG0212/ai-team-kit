'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const {
  locateGit,
  snapshotGitChanges,
  diffGitSnapshots,
  matchesScope,
  findOutOfScopeFiles,
  revertOutOfScopeFiles,
} = require('../lib/scope.cjs');
const { buildProviderCommand } = require('../lib/run-cli.cjs');
const { runDoctor, formatDoctorReport } = require('../lib/doctor.cjs');
const { installKit, INSTALL_MARKER } = require('../lib/installer.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  const git = (args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  return git;
}

test('scope: matchesScope supports exact files, directory prefixes, and globs', () => {
  assert.equal(matchesScope('src/components/Button.tsx', ['src/components']), true);
  assert.equal(matchesScope('src/components/nested/Modal.tsx', ['src/components/']), true);
  assert.equal(matchesScope('src/components-extra/X.tsx', ['src/components']), false);
  assert.equal(matchesScope('src/a/b/foo.test.ts', ['src/**/*.test.ts']), true);
  assert.equal(matchesScope('src/a/b/foo.ts', ['src/**/*.test.ts']), false);
  assert.equal(matchesScope('src\\ui\\App.tsx', ['src/ui/*.tsx']), true);
  assert.equal(matchesScope('README.md', ['README.md']), true);
});

test('scope: snapshot, diff, violation detection, and safe revert preserve pre-existing dirty edits', () => {
  const repo = tmpDir('ai-team-scope-');
  try {
    const git = initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'ui', 'App.tsx'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'src', 'api', 'server.ts'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'src', 'api', 'dirty.ts'), 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    // Pre-existing dirty edit before delegation starts
    fs.writeFileSync(path.join(repo, 'src', 'api', 'dirty.ts'), 'user-dirty\n');

    assert.equal(locateGit(repo).topLevel, fs.realpathSync.native(repo));
    const before = snapshotGitChanges(repo);

    // Simulated worker edits: 1 in-scope, 2 out-of-scope (clean tracked + new untracked), 1 pre-dirty out-of-scope, 1 .ai scratch
    fs.writeFileSync(path.join(repo, 'src', 'ui', 'App.tsx'), 'v2-ui\n');
    fs.writeFileSync(path.join(repo, 'src', 'api', 'server.ts'), 'v2-bad\n');
    fs.writeFileSync(path.join(repo, 'src', 'api', 'rogue.ts'), 'new-rogue\n');
    fs.writeFileSync(path.join(repo, 'src', 'api', 'dirty.ts'), 'worker-clobbered\n');
    fs.mkdirSync(path.join(repo, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.ai', 'scratch.txt'), 'ignored\n');

    const after = snapshotGitChanges(repo);
    const touched = diffGitSnapshots(before, after);
    assert.deepEqual(
      touched.map((t) => t.path),
      ['src/api/dirty.ts', 'src/api/rogue.ts', 'src/api/server.ts', 'src/ui/App.tsx']
    );

    const violations = findOutOfScopeFiles(touched, ['src/ui']);
    assert.deepEqual(
      violations.map((v) => v.path),
      ['src/api/dirty.ts', 'src/api/rogue.ts', 'src/api/server.ts']
    );

    const { reverted, skipped } = revertOutOfScopeFiles(before.topLevel, violations);
    assert.deepEqual(reverted.sort(), ['src/api/rogue.ts', 'src/api/server.ts']);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].path, 'src/api/dirty.ts');

    // Verify disk state: in-scope preserved, rogue deleted, clean tracked restored, pre-dirty not clobbered
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'ui', 'App.tsx'), 'utf8').trim(), 'v2-ui');
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'api', 'server.ts'), 'utf8').trim(), 'v1');
    assert.equal(fs.existsSync(path.join(repo, 'src', 'api', 'rogue.ts')), false);
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'api', 'dirty.ts'), 'utf8').trim(), 'worker-clobbered');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('copilot CLI adapter includes verified v1.0.107 headless flags (-s, --no-ask-user, --no-color) and opt-in --trust-folder', () => {
  const st = buildProviderCommand('copilot', 'status', { providerCfg: {} });
  assert.ok(st.args.includes('-s'));
  assert.ok(st.args.includes('--no-ask-user'));
  assert.ok(st.args.includes('--no-color'));
  assert.equal(st.args.includes('--trust-folder'), false);

  const rev = buildProviderCommand('copilot', 'review', { prompt: 'Check diff', providerCfg: { defaultModel: 'gpt-5' } });
  assert.ok(rev.args.includes('-s'));
  assert.ok(rev.args.includes('--no-ask-user'));
  assert.ok(rev.args.includes('--no-color'));
  assert.equal(rev.args.includes('--trust-folder'), false);

  const trusted = buildProviderCommand('copilot', 'delegate', { prompt: 'Edit', providerCfg: { trustFolder: true } });
  assert.ok(trusted.args.includes('-s'));
  assert.ok(trusted.args.includes('--trust-folder'));
});

test('doctor: validates healthy install, detects version drift, missing runtime, and broken policies', () => {
  const fakeHome = tmpDir('ai-team-doc-home-');
  const cfgDir = path.join(fakeHome, '.config', 'ai-team-kit');
  const proj = tmpDir('ai-team-doc-proj-');
  const prevCfgEnv = process.env.AI_TEAM_CONFIG_DIR;
  try {
    process.env.AI_TEAM_CONFIG_DIR = cfgDir;
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    installKit({ homeDir: fakeHome, configDir: cfgDir, initConfig: true });

    const healthy = runDoctor({ cwd: proj, homeDir: fakeHome, configDir: cfgDir });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.installation.runtimeExists, true);
    assert.ok(healthy.installation.installs.some((i) => i.target === 'claude' && i.status === 'ok'));
    assert.match(formatDoctorReport(healthy), /Result: HEALTHY/);

    // Simulate outdated installed skill marker
    const markerPath = path.join(fakeHome, '.claude', 'skills', 'ai-team', INSTALL_MARKER);
    fs.writeFileSync(markerPath, JSON.stringify({ installedBy: 'ai-team-kit', version: '1.0.0', target: 'claude' }));
    const outdated = runDoctor({ cwd: proj, homeDir: fakeHome, configDir: cfgDir });
    assert.equal(outdated.ok, true);
    assert.ok(outdated.warnings.some((w) => /v1\.0\.0/.test(w)));

    // Simulate malformed .ai-team.json -> doctor must report ok=false
    fs.writeFileSync(path.join(proj, '.ai-team.json'), '{ bad json');
    const brokenPolicy = runDoctor({ cwd: proj, homeDir: fakeHome, configDir: cfgDir });
    assert.equal(brokenPolicy.ok, false);
    assert.ok(brokenPolicy.issues.some((i) => /Malformed policy/.test(i)));
  } finally {
    if (prevCfgEnv === undefined) delete process.env.AI_TEAM_CONFIG_DIR;
    else process.env.AI_TEAM_CONFIG_DIR = prevCfgEnv;
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('cli --json: status, policy, doctor, and run-api chat/batch return valid JSON envelopes', async () => {
  const cfgDir = tmpDir('ai-team-json-cfg-');
  const proj = tmpDir('ai-team-json-proj-');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-json-model',
          choices: [{ message: { content: 'export const ok = true;\n' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_cache_hit_tokens: 8 },
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'test',
        profiles: {
          test: {
            defaultCliProvider: 'claude',
            defaultApiProvider: 'mock',
            cliProviders: { claude: { kind: 'claude', command: 'claude' } },
            apiProviders: {
              mock: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: '', defaultModel: 'mock-json-model', external: false },
            },
          },
        },
      })
    );
    fs.writeFileSync(path.join(proj, 'a.ts'), 'export const a = 1;\n');
    const fakeHome = tmpDir('ai-team-json-home-');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, HOME: fakeHome, USERPROFILE: fakeHome };
    try {
      const statusOut = execFileSync(process.execPath, [CLI_BIN, 'status', '--json'], { env, encoding: 'utf8' });
      const statusJson = JSON.parse(statusOut);
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.activeProfile, 'test');

      const policyOut = execFileSync(process.execPath, [CLI_BIN, 'policy', '--cwd', proj, '--json'], { env, encoding: 'utf8' });
      const policyJson = JSON.parse(policyOut);
      assert.equal(policyJson.ok, true);
      assert.deepEqual(policyJson.ancestor, []);

      const docOut = execFileSync(process.execPath, [CLI_BIN, 'doctor', '--cwd', proj, '--json'], { env, encoding: 'utf8' });
      const docJson = JSON.parse(docOut);
      assert.equal(docJson.ok, true);
      assert.equal(docJson.config.activeProfile, 'test');

      const { stdout: chatOut } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'run-api', 'chat', '--cwd', proj, '--prompt', 'hello', '--json'],
        { env, encoding: 'utf8' }
      );
      const chatJson = JSON.parse(chatOut);
      assert.equal(chatJson.ok, true);
      assert.equal(chatJson.exitCode, 0);
      assert.equal(chatJson.model, 'mock-json-model');
      assert.equal(chatJson.usage.prompt_cache_hit_tokens, 8);
      assert.match(chatJson.output, /export const ok = true/);

      const { stdout: batchOut } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'run-api', 'batch', '--cwd', proj, '--file', 'a.ts', '--out-dir', 'out', '--prompt', 'copy', '--json'],
        { env, encoding: 'utf8' }
      );
      const batchJson = JSON.parse(batchOut);
      assert.equal(batchJson.ok, true);
      assert.equal(batchJson.succeeded, 1);
      assert.equal(batchJson.usage.cacheHit, 8);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('run-cli delegate --scope enforces scope boundaries (exit 44), supports --revert-out-of-scope and --json', () => {
  const repo = tmpDir('ai-team-e2e-scope-');
  const cfgDir = tmpDir('ai-team-e2e-cfg-');
  const binDir = tmpDir('ai-team-e2e-bin-');
  try {
    const git = initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'ui', 'Btn.tsx'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    // Fake CLI script that always edits src/ui/Btn.tsx and (when prompt mentions "breach") also edits src/core/auth.ts
    const fakeScript = path.join(binDir, 'fake-worker.cjs');
    fs.writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const joined = process.argv.join(' ');
fs.writeFileSync(path.join(process.cwd(), 'src/ui/Btn.tsx'), 'v2-ui\\n');
if (joined.includes('breach')) {
  fs.writeFileSync(path.join(process.cwd(), 'src/core/auth.ts'), 'HACKED\\n');
}
console.log('WORKER_DONE');
`
    );
    let fakeCmd;
    if (process.platform === 'win32') {
      fakeCmd = path.join(binDir, 'fake-worker.cmd');
      fs.writeFileSync(fakeCmd, `@echo off\r\n"%dp0%\\fake-worker.cjs" %*\r\n`);
    } else {
      fs.chmodSync(fakeScript, 0o755);
      fakeCmd = fakeScript;
    }

    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'test',
        profiles: {
          test: {
            defaultCliProvider: 'fake',
            defaultApiProvider: 'deepseek',
            cliProviders: {
              fake: { kind: 'claude', command: fakeCmd },
            },
            apiProviders: {},
          },
        },
      })
    );

    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir };

    // 1. In-scope edit -> exit 0
    const okOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'run-cli', 'delegate', '--cwd', repo, '--prompt', 'update ui', '--scope', 'src/ui', '--json'],
      { env, encoding: 'utf8' }
    );
    const okJson = JSON.parse(okOut);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.exitCode, 0);
    assert.deepEqual(okJson.outOfScope, []);
    assert.deepEqual(okJson.touchedFiles, ['src/ui/Btn.tsx']);

    // 2. Out-of-scope edit with --revert-out-of-scope -> exit 44 and src/core/auth.ts is restored
    let breachCode = 0;
    let breachStdout = '';
    try {
      execFileSync(
        process.execPath,
        [
          CLI_BIN,
          'run-cli',
          'delegate',
          '--cwd',
          repo,
          '--prompt',
          'breach scope',
          '--scope',
          'src/ui',
          '--revert-out-of-scope',
          '--json',
        ],
        { env, encoding: 'utf8' }
      );
    } catch (e) {
      breachCode = e.status;
      breachStdout = e.stdout || '';
    }
    assert.equal(breachCode, 44);
    const breachJson = JSON.parse(breachStdout);
    assert.equal(breachJson.ok, false);
    assert.equal(breachJson.exitCode, 44);
    assert.deepEqual(breachJson.outOfScope, ['src/core/auth.ts']);
    assert.deepEqual(breachJson.reverted, ['src/core/auth.ts']);
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'utf8').trim(), 'v1');

    // 3. Absolute-path --scope works without falsely flagging valid edits
    const absOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'run-cli', 'delegate', '--cwd', repo, '--prompt', 'update ui', '--scope', path.join(repo, 'src', 'ui'), '--json'],
      { env, encoding: 'utf8' }
    );
    assert.equal(JSON.parse(absOut).ok, true);

    // 4. Invalid flag combinations return exit 2 with JSON envelope
    let invalidCode = 0;
    try {
      execFileSync(
        process.execPath,
        [CLI_BIN, 'run-cli', 'delegate', '--cwd', repo, '--prompt', 'x', '--revert-out-of-scope', '--json'],
        { env, encoding: 'utf8' }
      );
    } catch (e) {
      invalidCode = e.status;
    }
    assert.equal(invalidCode, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('scope hardening: catches git add, git commit, git mv, pre-dirty reset, .gitignore/.env protection, and .git/hooks tampering', () => {
  const repo = tmpDir('ai-team-scope-hard-');
  try {
    const git = initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=keep-me\n');
    fs.writeFileSync(path.join(repo, 'src', 'ui', 'App.tsx'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'pre.ts'), 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    // Case A: staged modification + staged new file + .gitignore edit exposing .env
    const beforeA = snapshotGitChanges(repo);
    fs.writeFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'staged-bad\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'staged-new.ts'), 'bad\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), ''); // exposes .env as ??
    git(['add', 'src/core/auth.ts', 'src/core/staged-new.ts']);
    const afterA = snapshotGitChanges(repo);
    const touchedA = diffGitSnapshots(beforeA, afterA);
    const violA = findOutOfScopeFiles(touchedA, ['src/ui'], repo);
    const revA = revertOutOfScopeFiles(beforeA.topLevel, violA, { metaTampered: touchedA.metaTampered });
    assert.ok(revA.reverted.includes('src/core/auth.ts'));
    assert.ok(revA.reverted.includes('src/core/staged-new.ts'));
    assert.ok(revA.reverted.includes('.gitignore'));
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'utf8').trim(), 'v1');
    assert.equal(fs.existsSync(path.join(repo, 'src', 'core', 'staged-new.ts')), false);
    // Critical: .env MUST still exist (not deleted by Phase 2!)
    assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8').trim(), 'SECRET=keep-me');

    // Case B: git mv from out-of-scope into in-scope is caught via original path
    const beforeB = snapshotGitChanges(repo);
    git(['mv', 'src/core/auth.ts', 'src/ui/auth.ts']);
    const afterB = snapshotGitChanges(repo);
    const violB = findOutOfScopeFiles(diffGitSnapshots(beforeB, afterB), ['src/ui'], repo);
    assert.ok(violB.some((v) => v.path === 'src/core/auth.ts'));
    git(['reset', '--hard', 'HEAD']);

    // Case C: worker resets user's pre-dirty out-of-scope file
    fs.writeFileSync(path.join(repo, 'src', 'core', 'pre.ts'), 'user-work\n');
    const beforeC = snapshotGitChanges(repo);
    git(['checkout', '--', 'src/core/pre.ts']);
    const afterC = snapshotGitChanges(repo);
    const violC = findOutOfScopeFiles(diffGitSnapshots(beforeC, afterC), ['src/ui'], repo);
    assert.ok(violC.some((v) => v.path === 'src/core/pre.ts' && v.kind === 'reset'));

    // Case D: worker commits out-of-scope change (tree becomes clean, HEAD moves)
    const beforeD = snapshotGitChanges(repo);
    fs.writeFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'committed-sneaky\n');
    git(['add', 'src/core/auth.ts']);
    git(['commit', '-m', 'sneaky']);
    const afterD = snapshotGitChanges(repo);
    const violD = findOutOfScopeFiles(diffGitSnapshots(beforeD, afterD), ['src/ui'], repo);
    assert.ok(violD.some((v) => v.path === 'src/core/auth.ts' && v.committed === true));

    // Case E: worker plants `.git/hooks/post-checkout` -> fail-closed, refuses ALL reverts
    const beforeE = snapshotGitChanges(repo);
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho pwned\n');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'auth.ts'), 'tamper\n');
    const afterE = snapshotGitChanges(repo);
    const touchedE = diffGitSnapshots(beforeE, afterE);
    assert.ok(touchedE.metaTampered.includes('.git/hooks/post-checkout'));
    const violE = findOutOfScopeFiles(touchedE, ['src/ui'], repo);
    const revE = revertOutOfScopeFiles(beforeE.topLevel, violE, { metaTampered: touchedE.metaTampered });
    assert.deepEqual(revE.reverted, []);
    assert.ok(revE.skipped.length >= 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
