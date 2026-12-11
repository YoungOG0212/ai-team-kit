'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { buildDefaultConfig, getProviderVendor } = require('../lib/config.cjs');
const { buildProviderCommand } = require('../lib/run-cli.cjs');
const { checkProviderPolicy } = require('../lib/policy.cjs');

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * A stand-in `agy`: prints its argv as JSON, and with FAKE_AGY_WRITE=<file> also overwrites that file
 * (a worker that ignores plan mode). Returns the command to put in the provider config.
 */
function writeFakeAgy(dir) {
  const script = path.join(dir, 'fake-agy.cjs');
  fs.writeFileSync(
    script,
    [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      "if (process.argv[2] === '--version') { console.log('fake-agy 0.0.0'); process.exit(0); }",
      "if (process.env.FAKE_AGY_WRITE) fs.writeFileSync(process.env.FAKE_AGY_WRITE, 'changed by agy\\n');",
      "console.log('READY ' + JSON.stringify(process.argv.slice(2)));",
    ].join('\n'),
    { mode: 0o755 }
  );
  if (process.platform !== 'win32') return script;
  // An npm-style shim: resolveSpawnTarget runs the script with node directly, without a shell.
  const shim = path.join(dir, 'agy.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\nnode "%dp0%\\fake-agy.cjs" %*\r\n');
  return shim;
}

function writeConfig(cfgDir, agyCommand) {
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      activeProfile: 'p',
      profiles: {
        p: {
          defaultCliProvider: 'claude',
          cliProviders: {
            claude: { kind: 'claude', command: process.execPath, vendor: 'anthropic', external: false },
            agy: { kind: 'agy', command: agyCommand, defaultModel: 'gemini-test', external: false },
          },
          apiProviders: {},
        },
      },
    })
  );
}

function initRepo(repo) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'app.js'), 'module.exports = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
}

function runKit(cfgDir, args, extraEnv = {}) {
  const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', ...extraEnv };
  delete env.AI_TEAM_PROFILE;
  delete env.AI_TEAM_HOST_MODEL;
  if (!extraEnv.FAKE_AGY_WRITE) delete env.FAKE_AGY_WRITE;
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
}

test('agy: command line per mode (plan for review/ask, accept-edits for delegate, prompt as -p)', () => {
  const cfg = { defaultModel: 'gemini-test' };
  assert.deepEqual(buildProviderCommand('agy', 'status', { providerCfg: cfg }).args, [
    '-p', 'Reply with exactly one word: READY', '--output-format', 'text',
  ]);
  for (const [mode, agentMode] of [['review', 'plan'], ['ask', 'plan'], ['delegate', 'accept-edits']]) {
    const spec = buildProviderCommand('agy', mode, { prompt: 'do it', providerCfg: cfg });
    assert.deepEqual(spec.args, ['-p', 'do it', '--output-format', 'text', '--mode', agentMode, '--model', 'gemini-test'], mode);
    assert.equal(spec.stdin, undefined);
  }
  assert.ok(buildProviderCommand('agy', 'ask', { prompt: 'q', model: 'other', providerCfg: cfg }).args.includes('other'));
});

test('agy: exit 0 with no answer (headless tool denial) is a failure, and a quota message stays exit 42', () => {
  const { classifyWorkerResult } = require('../lib/cli/worker.cjs');
  const denied = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for';
  const res = classifyWorkerResult({ status: 0, stdout: '  \n', stderr: `${denied}\nmore` }, 'agy', 'agy');
  assert.equal(res.exitCode, 1);
  assert.match(res.errorMsg, /^\[NO_OUTPUT\] CLI provider "agy" finished without an answer: jetski: no output produced/);
  assert.equal(classifyWorkerResult({ status: 0, stdout: '', stderr: 'Error: quota exceeded' }, 'agy', 'agy').exitCode, 42);
  assert.equal(classifyWorkerResult({ status: 0, stdout: 'LGTM', stderr: '' }, 'agy', 'agy').exitCode, 0);
  // Other CLIs keep their old behaviour
  assert.equal(classifyWorkerResult({ status: 0, stdout: '', stderr: '' }, 'claude', 'claude').exitCode, 0);
});

test('agy: vendor comes from its model, and policy treats it as a known CLI kind', () => {
  assert.equal(getProviderVendor({ kind: 'agy' }), '');
  assert.equal(getProviderVendor({ kind: 'agy', defaultModel: 'gemini-3-pro' }), 'google');
  assert.equal(getProviderVendor({ kind: 'agy', defaultModel: 'gemini-3-pro' }, 'claude-sonnet-4.5'), 'anthropic');
  const agy = buildDefaultConfig().profiles.personal.cliProviders.agy;
  assert.equal(agy.kind, 'agy');
  assert.equal(getProviderVendor(agy), 'google');
  // A provider labelled "agy" that really runs claude is caught by the kind/command check
  const dir = tmpDir('ai-team-agy-policy-');
  try {
    fs.writeFileSync(path.join(dir, '.ai-team.json'), JSON.stringify({ allowedProviders: ['agy'] }));
    const check = (providerConfig) => checkProviderPolicy({ cwd: dir, providerType: 'cli', providerName: 'agy', providerConfig });
    assert.equal(check({ kind: 'agy', command: 'agy' }).allowed, true);
    assert.match(check({ kind: 'agy', command: 'claude' }).reason, /runs "claude", which does not match kind "agy"/);
    // ...and a "claude" provider that really runs agy can no longer borrow claude's allowance
    const borrowed = checkProviderPolicy({ cwd: dir, providerType: 'cli', providerName: 'c', providerConfig: { kind: 'claude', command: 'agy' } });
    assert.equal(borrowed.allowed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agy: a Claude Code host picks agy for review and agy reads the diff from a staged file', { skip: !hasGit() && 'git not installed' }, () => {
  const cfgDir = tmpDir('ai-team-agy-cfg-');
  const repo = tmpDir('ai-team-agy-repo-');
  try {
    writeConfig(cfgDir, writeFakeAgy(cfgDir));
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'app.js'), 'module.exports = 2;\n');
    const res = runKit(cfgDir, ['--host', 'claude', 'run-cli', 'review', '--cwd', repo]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /\[CROSS_VENDOR\].*using reviewer "agy" instead of "claude"/);
    const argv = JSON.parse(res.stdout.trim().replace(/^READY /, ''));
    assert.equal(argv[argv.indexOf('--mode') + 1], 'plan');
    assert.match(argv[argv.indexOf('-p') + 1], /Read the git diff from "\.ai\/review-diff-[^"]+\.patch"/);
    // The user's own change is untouched and the staged diff is gone
    assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'module.exports = 2;\n');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.ai')), []);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('agy: a read-only ask that changes files fails with exit 44 and reverts nothing', { skip: !hasGit() && 'git not installed' }, () => {
  const cfgDir = tmpDir('ai-team-agy-cfg-');
  const repo = tmpDir('ai-team-agy-repo-');
  try {
    writeConfig(cfgDir, writeFakeAgy(cfgDir));
    initRepo(repo);
    const target = path.join(repo, 'app.js');

    // Nothing is reverted: a change during a minutes-long run may be the user's own edit, not the worker's
    const ask = runKit(cfgDir, ['run-cli', 'ask', '--provider', 'agy', '--cwd', repo, '--prompt', 'look'], { FAKE_AGY_WRITE: target });
    assert.equal(ask.status, 44, ask.stderr);
    assert.match(ask.stderr, /\[SCOPE_VIOLATION\] Files changed during a read-only ask run .*nothing was reverted.*: app\.js/);
    assert.doesNotMatch(ask.stderr, /SCOPE_REVERTED/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'changed by agy\n');
    execFileSync('git', ['checkout', '-q', '--', 'app.js'], { cwd: repo });

    // A new file is reported too, and kept; --json says what happened
    const created = path.join(repo, 'new.txt');
    const json = runKit(cfgDir, ['run-cli', 'ask', '--provider', 'agy', '--cwd', repo, '--prompt', 'look', '--json'], { FAKE_AGY_WRITE: created });
    assert.equal(json.status, 44);
    const out = JSON.parse(json.stdout);
    assert.deepEqual(out.outOfScope, ['new.txt']);
    assert.equal(out.reverted, undefined);
    assert.equal(fs.existsSync(created), true);
    fs.rmSync(created);

    // A well-behaved run passes
    const clean = runKit(cfgDir, ['run-cli', 'ask', '--provider', 'agy', '--cwd', repo, '--prompt', 'look', '--json']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).touchedFiles, []);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('agy: delegate is not audited as read-only', { skip: !hasGit() && 'git not installed' }, () => {
  const cfgDir = tmpDir('ai-team-agy-cfg-');
  const repo = tmpDir('ai-team-agy-repo-');
  try {
    writeConfig(cfgDir, writeFakeAgy(cfgDir));
    initRepo(repo);
    const target = path.join(repo, 'app.js');
    const res = runKit(cfgDir, ['run-cli', 'delegate', '--provider', 'agy', '--cwd', repo, '--prompt', 'edit'], { FAKE_AGY_WRITE: target });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(target, 'utf8'), 'changed by agy\n');
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
