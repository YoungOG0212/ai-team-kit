'use strict';

// A delegate run must never destroy work it cannot attribute to the worker (e.g. the host agent writing in the
// same tree meanwhile), and a worker whose writes were all refused must be reported as blocked, not as success
// or a scope violation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { snapshotGitChanges, auditDelegation } = require('../lib/scope.cjs');
const { readClaudeActivity, findClaudeTranscript, makeAttributor } = require('../lib/cli/worker-log.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(dir) {
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'core.autocrlf', 'false']);
  return git;
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function rmAll(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

// One Claude Code session-log line per tool call, in the shape Claude Code 2.1.x writes.
function toolCallLines(calls, ts = new Date().toISOString(), idPrefix = 'toolu_') {
  const lines = [];
  calls.forEach((c, i) => {
    const id = `${idPrefix}${i}`;
    lines.push({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: c.name, input: c.input }] } });
    if (c.result !== undefined) {
      lines.push({
        type: 'user',
        timestamp: ts,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!c.error, content: c.result }] },
      });
    }
  });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

/**
 * A fake Claude Code worker: logs `calls` to its session log under CLAUDE_CONFIG_DIR (with `{{cwd}}` in a
 * path replaced by its working folder), then runs `body` (plain JS in the worker's working folder).
 */
function makeFakeClaude(binDir, calls, body = '') {
  const script = path.join(binDir, 'fake-claude.cjs');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const sid = args[args.indexOf('--session-id') + 1];
const calls = JSON.parse(${JSON.stringify(JSON.stringify(calls))}.split('{{cwd}}').join(JSON.stringify(process.cwd()).slice(1, -1)));
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'fake-project');
fs.mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString();
const lines = [];
calls.forEach((c, i) => {
  const id = 'toolu_' + i;
  lines.push({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: c.name, input: c.input }] } });
  lines.push({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!c.error, content: c.result }] } });
});
fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\\n') + '\\n');
${body}
console.log('done');
`
  );
  if (process.platform === 'win32') {
    const cmd = path.join(binDir, 'fake-claude.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"%dp0%\\fake-claude.cjs" %*\r\n`);
    return cmd;
  }
  fs.chmodSync(script, 0o755);
  return script;
}

function writeConfig(cfgDir, command) {
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      activeProfile: 'test',
      profiles: {
        test: {
          defaultCliProvider: 'fake',
          defaultApiProvider: 'none',
          cliProviders: { fake: { kind: 'claude', command } },
          apiProviders: {},
        },
      },
    })
  );
}

function runDelegate(cfgDir, claudeDir, args) {
  return spawnSync(process.execPath, [CLI_BIN, 'run-cli', 'delegate', ...args], {
    env: { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', CLAUDE_CONFIG_DIR: claudeDir },
    encoding: 'utf8',
  });
}

const DENIED = (p) => `Claude requested permissions to edit ${p} which is a sensitive file.`;

test('revert keeps a copy of everything it touches: new files are moved to .ai/scope-backup, never deleted', () => {
  const repo = tmpDir('ai-team-backup-');
  try {
    const git = initRepo(repo);
    write(repo, 'src/a.ts', 'orig\n');
    write(repo, 'lib/b.ts', 'orig\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const before = snapshotGitChanges(repo);

    write(repo, 'hooks/register.tsx', 'HOST WORK\n'); // someone else's new file, made during the run
    write(repo, 'lib/b.ts', 'changed during run\n'); // a tracked file changed during the run

    const audit = auditDelegation(before, repo, ['src'], { revert: true });
    assert.deepEqual(audit.outOfScope, ['hooks/register.tsx', 'lib/b.ts']);
    assert.deepEqual(audit.reverted.sort(), ['hooks/register.tsx', 'lib/b.ts']);
    assert.ok(audit.backupDir, 'a backup folder is reported');
    assert.ok(audit.backupDir.includes(path.join('.ai', 'scope-backup')));
    assert.equal(fs.existsSync(path.join(repo, 'hooks/register.tsx')), false);
    assert.equal(read(audit.backupDir, 'hooks/register.tsx'), 'HOST WORK\n', 'new file was deleted instead of moved');
    assert.equal(read(repo, 'lib/b.ts'), 'orig\n');
    assert.equal(read(audit.backupDir, 'lib/b.ts'), 'changed during run\n', 'tracked change was lost');
    assert.equal(git(['status', '--porcelain']).trim(), '', 'backups show up in git status');
  } finally {
    rmAll(repo);
  }
});

test('revert in a fresh repository with no commit moves new files away instead of deleting them', () => {
  const repo = tmpDir('ai-team-unborn-');
  try {
    initRepo(repo);
    write(repo, 'hooks/scene.ts', 'old\n');
    const before = snapshotGitChanges(repo);
    write(repo, 'hooks/register.tsx', 'HOST WORK\n');
    const audit = auditDelegation(before, repo, ['hooks/scene.ts'], { revert: true });
    assert.deepEqual(audit.reverted, ['hooks/register.tsx']);
    assert.equal(read(audit.backupDir, 'hooks/register.tsx'), 'HOST WORK\n');
    assert.equal(read(repo, 'hooks/scene.ts'), 'old\n');
  } finally {
    rmAll(repo);
  }
});

test('audit leaves alone (and does not count) changes the worker log shows it never made', () => {
  const repo = tmpDir('ai-team-attrib-');
  try {
    const git = initRepo(repo);
    write(repo, 'src/a.ts', 'orig\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const before = snapshotGitChanges(repo);
    write(repo, 'src/a.ts', 'worker\n');
    write(repo, 'hooks/register.tsx', 'HOST WORK\n');
    write(repo, 'docs/worker.md', 'worker stray\n');

    const activity = { writes: [path.join(repo, 'src/a.ts'), path.join(repo, 'docs/worker.md')], denied: [], otherToolRan: false };
    const audit = auditDelegation(before, repo, ['src'], { revert: true, attribute: makeAttributor(activity) });
    assert.deepEqual(audit.outOfScope, ['docs/worker.md']);
    assert.deepEqual(audit.foreignChanges, ['hooks/register.tsx']);
    assert.deepEqual(audit.reverted, ['docs/worker.md']);
    assert.equal(read(repo, 'hooks/register.tsx'), 'HOST WORK\n');

    // Once the worker ran a shell command, any change may be its own: nothing counts as someone else's.
    const shell = makeAttributor({ writes: [], denied: [], otherToolRan: true });
    assert.equal(shell({ abs: path.join(repo, 'hooks/register.tsx') }), 'unknown');
    assert.equal(makeAttributor(null), null);
  } finally {
    rmAll(repo);
  }
});

test('worker log: finds the session file, counts writes and refusals, and skips records from earlier runs', () => {
  const claudeDir = tmpDir('ai-team-claudecfg-');
  try {
    const sid = '11111111-2222-3333-4444-555555555555';
    const dir = path.join(claudeDir, 'projects', 'C--some-project');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sid}.jsonl`);
    const old = toolCallLines([{ name: 'Bash', input: { command: 'rm -rf x' }, result: '' }], '2020-01-01T00:00:00.000Z', 'old_');
    const now = toolCallLines([
      { name: 'Write', input: { file_path: '/p/hooks/scene.ts', content: 'x' }, error: true, result: DENIED('/p/hooks/scene.ts') },
      { name: 'Edit', input: { file_path: '/p/a.ts' }, result: 'ok' },
      { name: 'Read', input: { file_path: '/p/b.ts' }, result: 'text' },
      { name: 'Bash', input: { command: 'node x' }, error: true, result: 'This command requires approval' },
    ]);
    fs.writeFileSync(file, old + now);

    assert.equal(findClaudeTranscript(sid, { env: { CLAUDE_CONFIG_DIR: claudeDir } }), file);
    assert.equal(findClaudeTranscript('../../etc', { env: { CLAUDE_CONFIG_DIR: claudeDir } }), null);

    const recent = readClaudeActivity(file, { sinceMs: Date.parse('2024-01-01') });
    assert.deepEqual(recent.writes, ['/p/a.ts']);
    assert.equal(recent.denied.length, 1);
    assert.equal(recent.denied[0].path, '/p/hooks/scene.ts');
    assert.match(recent.denied[0].message, /sensitive file/);
    assert.equal(recent.otherToolRan, false, 'a refused shell command did not run');

    assert.equal(readClaudeActivity(file).otherToolRan, true, 'the older run used a shell');
  } finally {
    rmAll(claudeDir);
  }
});

test('reproduction: a blocked worker exits 45 and the host file written meanwhile survives', () => {
  const repo = tmpDir('ai-team-repro-');
  const cfgDir = tmpDir('ai-team-repro-cfg-');
  const binDir = tmpDir('ai-team-repro-bin-');
  const claudeDir = tmpDir('ai-team-repro-claude-');
  try {
    initRepo(repo); // fresh `git init`, every file untracked, no commit
    write(repo, 'hooks/hooks.json', '{}\n');
    const scene = '{{cwd}}/hooks/scene.ts';
    const cmd = makeFakeClaude(
      binDir,
      [
        { name: 'Write', input: { file_path: scene, content: 'x' }, error: true, result: DENIED(scene) },
        { name: 'Bash', input: { command: 'ls hooks' }, result: 'hooks.json' },
        { name: 'Write', input: { file_path: '/tmp/scratchpad/scene.ts', content: 'x' }, result: 'File created successfully' },
      ],
      // The host agent writes its own file in the same tree while the worker runs.
      `fs.writeFileSync('hooks/register.tsx', 'HOST WORK\\n');`
    );
    writeConfig(cfgDir, cmd);

    const res = runDelegate(cfgDir, claudeDir, [
      '--cwd', repo, '--prompt', 'write hooks/scene.ts', '--scope', 'hooks/scene.ts', '--revert-out-of-scope', '--json',
    ]);
    const out = JSON.parse(res.stdout);
    assert.equal(res.status, 45, res.stdout + res.stderr);
    assert.equal(out.exitCode, 45);
    assert.match(out.error, /\[WORKER_BLOCKED\].*hooks[\\/]scene\.ts.*sensitive file/);
    assert.equal(out.blockedWrites.length, 1);
    // The worker ran a shell command, so the new file may be its own: it is moved away, never deleted.
    const hostFile = path.join(repo, 'hooks', 'register.tsx');
    const kept = fs.existsSync(hostFile) ? hostFile : path.join(out.backupDir || '', 'hooks', 'register.tsx');
    assert.equal(fs.readFileSync(kept, 'utf8'), 'HOST WORK\n', 'host file was destroyed');
  } finally {
    rmAll(repo, cfgDir, binDir, claudeDir);
  }
});

test('delegate: a host file written during a run that used no shell is reported, not reverted (exit 0)', () => {
  const repo = tmpDir('ai-team-foreign-');
  const cfgDir = tmpDir('ai-team-foreign-cfg-');
  const binDir = tmpDir('ai-team-foreign-bin-');
  const claudeDir = tmpDir('ai-team-foreign-claude-');
  try {
    const git = initRepo(repo);
    write(repo, 'hooks/scene.ts', 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const cmd = makeFakeClaude(
      binDir,
      [{ name: 'Write', input: { file_path: '{{cwd}}/hooks/scene.ts', content: 'v2' }, result: 'File created successfully' }],
      `fs.writeFileSync('hooks/scene.ts', 'v2\\n');
fs.writeFileSync('hooks/register.tsx', 'HOST WORK\\n');`
    );
    writeConfig(cfgDir, cmd);

    const res = runDelegate(cfgDir, claudeDir, ['--cwd', repo, '--prompt', 'x', '--scope', 'hooks/scene.ts', '--revert-out-of-scope']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /\[SCOPE_WARN\] Changed during the run, but not by the worker.*hooks\/register\.tsx/);
    assert.doesNotMatch(res.stderr, /SCOPE_VIOLATION|SCOPE_REVERTED/);
    assert.equal(read(repo, 'hooks/register.tsx'), 'HOST WORK\n');
    assert.equal(read(repo, 'hooks/scene.ts'), 'v2\n');
  } finally {
    rmAll(repo, cfgDir, binDir, claudeDir);
  }
});

test('delegate: an out-of-scope write by the worker is still reverted (exit 44), with a backup', () => {
  const repo = tmpDir('ai-team-own-');
  const cfgDir = tmpDir('ai-team-own-cfg-');
  const binDir = tmpDir('ai-team-own-bin-');
  const claudeDir = tmpDir('ai-team-own-claude-');
  try {
    const git = initRepo(repo);
    write(repo, 'src/ui.ts', 'v1\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const cmd = makeFakeClaude(
      binDir,
      [
        { name: 'Write', input: { file_path: '{{cwd}}/src/ui.ts', content: 'v2' }, result: 'ok' },
        { name: 'Write', input: { file_path: '{{cwd}}/src/stray.ts', content: 'x' }, result: 'ok' },
      ],
      `fs.writeFileSync('src/ui.ts', 'v2\\n');
fs.writeFileSync('src/stray.ts', 'stray\\n');`
    );
    writeConfig(cfgDir, cmd);

    const res = runDelegate(cfgDir, claudeDir, ['--cwd', repo, '--prompt', 'x', '--scope', 'src/ui.ts', '--revert-out-of-scope', '--json']);
    const out = JSON.parse(res.stdout);
    assert.equal(res.status, 44, res.stdout);
    assert.deepEqual(out.outOfScope, ['src/stray.ts']);
    assert.deepEqual(out.reverted, ['src/stray.ts']);
    assert.equal(fs.existsSync(path.join(repo, 'src/stray.ts')), false);
    assert.equal(read(out.backupDir, 'src/stray.ts'), 'stray\n');
    assert.equal(read(repo, 'src/ui.ts'), 'v2\n');
  } finally {
    rmAll(repo, cfgDir, binDir, claudeDir);
  }
});

test("pre-flight: a Claude Code delegate inside Claude Code's own folder stops with exit 45 before running", () => {
  const claudeDir = tmpDir('ai-team-pf-claude-');
  const cfgDir = tmpDir('ai-team-pf-cfg-');
  const binDir = tmpDir('ai-team-pf-bin-');
  try {
    const project = path.join(claudeDir, 'dev-mods', 'mod');
    fs.mkdirSync(project, { recursive: true });
    initRepo(project);
    write(project, 'hooks/hooks.json', '{}\n');
    const cmd = makeFakeClaude(binDir, [], `fs.writeFileSync('RAN', '1');`);
    writeConfig(cfgDir, cmd);

    const blocked = runDelegate(cfgDir, claudeDir, ['--cwd', project, '--prompt', 'x', '--scope', 'hooks/scene.ts']);
    assert.equal(blocked.status, 45, blocked.stderr);
    assert.match(blocked.stderr, /\[WORKER_BLOCKED\].*inside Claude Code's own folder/);
    assert.equal(fs.existsSync(path.join(project, 'RAN')), false, 'the worker was started anyway');

    const json = runDelegate(cfgDir, claudeDir, ['--cwd', project, '--prompt', 'x', '--json']);
    assert.equal(json.status, 45);
    assert.equal(JSON.parse(json.stdout).exitCode, 45);

    const forced = runDelegate(cfgDir, claudeDir, ['--cwd', project, '--prompt', 'x', '--allow-protected-cwd']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stderr, /\[WORKER_WARN\]/);
    assert.equal(fs.existsSync(path.join(project, 'RAN')), true);
  } finally {
    rmAll(claudeDir, cfgDir, binDir);
  }
});

test('pre-flight: a --scope inside a project .claude folder only warns', () => {
  const repo = tmpDir('ai-team-pf2-');
  const cfgDir = tmpDir('ai-team-pf2-cfg-');
  const binDir = tmpDir('ai-team-pf2-bin-');
  const claudeDir = tmpDir('ai-team-pf2-claude-');
  try {
    const git = initRepo(repo);
    write(repo, 'README.md', 'x\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    writeConfig(cfgDir, makeFakeClaude(binDir, []));
    const res = runDelegate(cfgDir, claudeDir, ['--cwd', repo, '--prompt', 'x', '--scope', '.claude/commands']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /\[WORKER_WARN\] --scope \.claude\/commands is inside a \.claude folder/);
  } finally {
    rmAll(repo, cfgDir, binDir, claudeDir);
  }
});
