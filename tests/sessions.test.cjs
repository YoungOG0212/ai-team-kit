'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { buildProviderCommand } = require('../lib/run-cli.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A fake worker CLI that appends its argv to calls.jsonl and prints a short answer. */
function makeFakeWorker(binDir) {
  const script = path.join(binDir, 'fake-worker.cjs');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.join(' ').includes('FAIL_NOW')) {
  console.error('Execution failed: Model "gone" is not available.');
  process.exit(1);
}
console.log('FAKE_ANSWER');
`
  );
  if (process.platform === 'win32') {
    const cmd = path.join(binDir, 'fake-worker.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"%dp0%\\fake-worker.cjs" %*\r\n`);
    return cmd;
  }
  fs.chmodSync(script, 0o755);
  return script;
}

function readCalls(binDir) {
  const file = path.join(binDir, 'calls.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

function writeConfig(cfgDir, cliProviders, defaultCliProvider) {
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      activeProfile: 'test',
      profiles: { test: { defaultCliProvider, defaultApiProvider: 'none', cliProviders, apiProviders: {} } },
    })
  );
}

function runCli(args, env, cwd) {
  return spawnSync(process.execPath, [CLI_BIN, 'run-cli', ...args], { env, cwd, encoding: 'utf8' });
}

test('sessions: claude and copilot get --session-id for a new session and --resume to continue; codex gets neither', () => {
  const session = { id: '11111111-2222-3333-4444-555555555555', resume: false };
  for (const kind of ['claude', 'copilot']) {
    for (const mode of ['review', 'ask', 'delegate']) {
      const fresh = buildProviderCommand(kind, mode, { prompt: 'p', session });
      assert.equal(flagValue(fresh.args, '--session-id'), session.id, `${kind} ${mode} new`);
      assert.ok(!fresh.args.includes('--resume'));
      const resumed = buildProviderCommand(kind, mode, { prompt: 'p', session: { ...session, resume: true } });
      assert.equal(flagValue(resumed.args, '--resume'), session.id, `${kind} ${mode} resume`);
      assert.ok(!resumed.args.includes('--session-id'));
    }
    assert.ok(!buildProviderCommand(kind, 'status', { session }).args.includes('--session-id'), `${kind} status`);
    assert.ok(!buildProviderCommand(kind, 'ask', { prompt: 'p' }).args.includes('--session-id'), `${kind} no session`);
  }
  const codex = buildProviderCommand('codex', 'ask', { prompt: 'p', session });
  assert.ok(!codex.args.includes('--session-id') && !codex.args.includes('--resume'));

  // The session flags must not be swallowed by Claude's variadic --disallowedTools list
  const both = buildProviderCommand('claude', 'ask', { prompt: 'p', session, noSubagents: true });
  assert.ok(both.args.indexOf('--session-id') < both.args.indexOf('--disallowedTools'));
});

test('sessions: ask starts a session, ask/delegate --resume continue it with the same provider and folder', () => {
  const cfgDir = tmpDir('ai-team-sess-cfg-');
  const binDir = tmpDir('ai-team-sess-bin-');
  const proj = tmpDir('ai-team-sess-proj-');
  const other = tmpDir('ai-team-sess-other-');
  try {
    const fake = makeFakeWorker(binDir);
    writeConfig(
      cfgDir,
      { reviewer: { kind: 'claude', command: fake }, second: { kind: 'copilot', command: fake } },
      'second'
    );
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', AI_TEAM_HOST: '' };

    // 1. A new run gets a fresh session id, reported in JSON and remembered.
    const first = runCli(['ask', '--cwd', proj, '--provider', 'reviewer', '--prompt', 'first question', '--json'], env);
    assert.equal(first.status, 0, first.stderr);
    const out1 = JSON.parse(first.stdout);
    assert.match(out1.sessionId, UUID);
    assert.equal(out1.resumed, false);
    assert.equal(flagValue(readCalls(binDir)[0], '--session-id'), out1.sessionId);

    // 2. `--resume last` from inside the folder picks that session and its provider (not the default "second").
    const second = runCli(['ask', '--resume', 'last', '--prompt', 'follow up', '--json'], env, proj);
    assert.equal(second.status, 0, second.stderr);
    const out2 = JSON.parse(second.stdout);
    assert.equal(out2.provider, 'reviewer');
    assert.equal(out2.sessionId, out1.sessionId);
    assert.equal(out2.resumed, true);
    const call2 = readCalls(binDir)[1];
    assert.equal(flagValue(call2, '--resume'), out1.sessionId);
    assert.equal(flagValue(call2, '--permission-mode'), 'plan', 'a resumed ask stays read-only');

    // 3. A resumed delegate writes, by id prefix, and text mode prints the [SESSION] line.
    const third = runCli(['delegate', '--cwd', proj, '--resume', out1.sessionId.slice(0, 8), '--prompt', 'apply fix 1'], env);
    assert.equal(third.status, 0, third.stderr);
    assert.match(third.stdout, /FAKE_ANSWER/);
    assert.match(third.stderr, new RegExp(`\\[SESSION\\] ${out1.sessionId}`));
    const call3 = readCalls(binDir)[2];
    assert.equal(flagValue(call3, '--resume'), out1.sessionId);
    assert.equal(flagValue(call3, '--permission-mode'), 'acceptEdits');

    // 4. `sessions` lists it once (resuming does not add duplicates).
    const list = spawnSync(process.execPath, [CLI_BIN, 'sessions', '--json'], { env, encoding: 'utf8' });
    const sessions = JSON.parse(list.stdout).sessions;
    assert.equal(sessions.filter((s) => s.id === out1.sessionId).length, 1);
    assert.equal(sessions.at(-1).provider, 'reviewer');
    assert.equal(sessions.at(-1).mode, 'ask', 'resuming keeps the mode the session was started with');
    assert.ok(sessions.at(-1).lastUsed >= sessions.at(-1).ts);
    const table = spawnSync(process.execPath, [CLI_BIN, 'sessions'], { env, encoding: 'utf8' }).stdout;
    assert.match(table.split('\n')[0], /last used\s+session\s+provider\s+started by/);

    // 5. Refusals, all exit 2 without starting the worker.
    const callsBefore = readCalls(binDir).length;
    const wrongProvider = runCli(['ask', '--cwd', proj, '--resume', 'last', '--provider', 'second', '--prompt', 'x'], env);
    assert.equal(wrongProvider.status, 2);
    assert.match(wrongProvider.stderr, /belongs to provider "reviewer"/);
    const wrongCwd = runCli(['ask', '--cwd', other, '--resume', out1.sessionId, '--prompt', 'x'], env);
    assert.equal(wrongCwd.status, 2);
    assert.match(wrongCwd.stderr, /resume it with --cwd/);
    const noneHere = runCli(['ask', '--cwd', other, '--resume', 'last', '--prompt', 'x'], env);
    assert.equal(noneHere.status, 2);
    assert.match(noneHere.stderr, /No resumable worker session/);
    const review = runCli(['review', '--cwd', proj, '--resume', 'last'], env);
    assert.equal(review.status, 2);
    assert.match(review.stderr, /only supported in ask and delegate/);
    const unknown = runCli(['ask', '--cwd', proj, '--resume', 'deadbeefcafe', '--prompt', 'x'], env);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /Unknown session/);
    const tooShort = runCli(['ask', '--cwd', proj, '--resume', 'abc', '--prompt', 'x'], env);
    assert.equal(tooShort.status, 2);
    assert.match(tooShort.stderr, /too short/);
    assert.equal(readCalls(binDir).length, callsBefore, 'refused runs must not start the worker');
  } finally {
    for (const d of [cfgDir, binDir, proj, other]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('sessions: codex workers get no session and cannot be resumed; policy still blocks resumed runs', () => {
  const cfgDir = tmpDir('ai-team-sess-cx-cfg-');
  const binDir = tmpDir('ai-team-sess-cx-bin-');
  const proj = tmpDir('ai-team-sess-cx-proj-');
  try {
    const fake = makeFakeWorker(binDir);
    writeConfig(cfgDir, { cx: { kind: 'codex', command: fake }, cl: { kind: 'claude', command: fake } }, 'cx');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', AI_TEAM_HOST: '' };

    const plain = runCli(['ask', '--cwd', proj, '--prompt', 'q', '--json'], env);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(JSON.parse(plain.stdout).sessionId, undefined);
    const none = spawnSync(process.execPath, [CLI_BIN, 'sessions', '--json'], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(none.stdout).sessions.length, 0, 'codex runs are not recorded');

    // A session recorded for a provider that is codex now (e.g. the config changed) is refused.
    fs.writeFileSync(
      path.join(cfgDir, 'sessions.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), id: '0123456789ab-old', provider: 'cx', kind: 'codex', mode: 'ask', cwd: proj }) + '\n'
    );
    const cx = runCli(['ask', '--cwd', proj, '--resume', 'last', '--prompt', 'q'], env);
    assert.equal(cx.status, 2);
    assert.match(cx.stderr, /not supported for "codex"/);

    // Policies are checked on every resumed run.
    const ok = runCli(['ask', '--cwd', proj, '--provider', 'cl', '--prompt', 'q', '--json'], env);
    assert.equal(ok.status, 0, ok.stderr);
    fs.writeFileSync(path.join(proj, '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    const blocked = runCli(['ask', '--cwd', proj, '--resume', 'last', '--prompt', 'q'], env);
    assert.equal(blocked.status, 43);
  } finally {
    for (const d of [cfgDir, binDir, proj]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('sessions: the store keeps only the newest 200 sessions', () => {
  const cfgDir = tmpDir('ai-team-sess-keep-');
  const prev = process.env.AI_TEAM_CONFIG_DIR;
  process.env.AI_TEAM_CONFIG_DIR = cfgDir;
  try {
    const { recordSession, listSessions } = require('../lib/sessions.cjs');
    for (let i = 0; i < 205; i++) {
      recordSession({ id: `id-${String(i).padStart(4, '0')}-xxxx`, provider: 'p', kind: 'claude', mode: 'ask', cwd: cfgDir });
    }
    const all = listSessions(0);
    assert.equal(all.length, 200);
    assert.equal(all[0].id, 'id-0005-xxxx');
    assert.equal(all.at(-1).id, 'id-0204-xxxx');
  } finally {
    if (prev === undefined) delete process.env.AI_TEAM_CONFIG_DIR;
    else process.env.AI_TEAM_CONFIG_DIR = prev;
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('sessions: a folder reached through a symlink or junction counts as the same folder', () => {
  const { samePath } = require('../lib/sessions.cjs');
  const real = tmpDir('ai-team-sess-real-');
  const linkParent = tmpDir('ai-team-sess-link-');
  const link = path.join(linkParent, 'via-link');
  try {
    try {
      fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      return; // links not allowed here; nothing to check
    }
    assert.equal(samePath(real, link), true);
    assert.equal(samePath(link, path.join(real, '.')), true);
    assert.equal(samePath(real, linkParent), false);
  } finally {
    fs.rmSync(linkParent, { recursive: true, force: true });
    fs.rmSync(real, { recursive: true, force: true });
  }
});

test('sessions: a worker run that fails records and prints no session', () => {
  const cfgDir = tmpDir('ai-team-sess-fail-cfg-');
  const binDir = tmpDir('ai-team-sess-fail-bin-');
  const proj = tmpDir('ai-team-sess-fail-proj-');
  try {
    const fake = makeFakeWorker(binDir);
    writeConfig(cfgDir, { w: { kind: 'copilot', command: fake, defaultModel: 'gone' } }, 'w');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', AI_TEAM_HOST: '' };
    const r = runCli(['ask', '--cwd', proj, '--prompt', 'FAIL_NOW'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\[MODEL_UNAVAILABLE\] Model "gone"/);
    assert.doesNotMatch(r.stderr, /\[SESSION\]/);
    const list = spawnSync(process.execPath, [CLI_BIN, 'sessions', '--json'], { env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(list.stdout).sessions || JSON.parse(list.stdout), []);
  } finally {
    for (const d of [cfgDir, binDir, proj]) fs.rmSync(d, { recursive: true, force: true });
  }
});
