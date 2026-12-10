'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const { buildProviderCommand } = require('../lib/run-cli.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Mock OpenAI-compatible server for runlog tests. */
async function startMockApi() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { model } = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model,
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_cache_hit_tokens: 8 },
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function writeConfig(cfgDir, port, extra = {}) {
  const api = (model) => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: '', defaultModel: model, external: false });
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      activeProfile: 'test',
      ...extra,
      profiles: {
        test: {
          defaultCliProvider: 'claude',
          defaultApiProvider: 'good',
          cliProviders: { claude: { kind: 'claude', command: 'claude' } },
          apiProviders: { good: api('good-model') },
        },
      },
    })
  );
}

function readLog(cfgDir) {
  const file = path.join(cfgDir, 'runs.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('runs.jsonl: every run-api call is logged without the prompt, and logging can be turned off', async () => {
  const { server, port } = await startMockApi();
  const cfgDir = tmpDir('ai-team-runlog-cfg-');
  const proj = tmpDir('ai-team-runlog-proj-');
  try {
    writeConfig(cfgDir, port);
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir };
    delete env.AI_TEAM_NO_LOG;
    await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'chat', '--cwd', proj, '--prompt', 'TOP-SECRET-PROMPT'], {
      env,
    });
    const rows = readLog(cfgDir);
    assert.equal(rows.length, 1);
    const r = rows[0];
    assert.equal(r.tool, 'run-api');
    assert.equal(r.mode, 'chat');
    assert.equal(r.provider, 'good');
    assert.equal(r.providerType, 'api');
    assert.equal(r.model, 'good-model');
    assert.equal(r.exitCode, 0);
    assert.equal(r.ok, true);
    assert.equal(r.project, path.basename(proj));
    assert.deepEqual(r.usage, { prompt: 12, completion: 5, cacheHit: 8 });
    assert.ok(Number.isFinite(r.durationMs));
    assert.ok(!fs.readFileSync(path.join(cfgDir, 'runs.jsonl'), 'utf8').includes('TOP-SECRET-PROMPT'));

    // doctor may exit 1 for unrelated reasons on a dev machine; only the runLog field matters here.
    const doc = spawnSync(process.execPath, [CLI_BIN, 'doctor', '--cwd', proj, '--json'], {
      env: { ...env, HOME: proj, USERPROFILE: proj },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(doc.stdout).runLog, { path: path.join(cfgDir, 'runs.jsonl'), enabled: true, runs: 1 });

    const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, 'runs', '--json'], { env });
    assert.equal(JSON.parse(stdout).runs.length, 1);
    const { stdout: table } = await execFileAsync(process.execPath, [CLI_BIN, 'runs'], { env });
    assert.match(table, /run-api chat\s+good\s+good-model\s+ok/);

    await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'chat', '--cwd', proj, '--prompt', 'x'], {
      env: { ...env, AI_TEAM_NO_LOG: '1' },
    });
    assert.equal(readLog(cfgDir).length, 1, 'AI_TEAM_NO_LOG=1 must not log');

    writeConfig(cfgDir, port, { logRuns: false });
    await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'chat', '--cwd', proj, '--prompt', 'x'], { env });
    assert.equal(readLog(cfgDir).length, 1, '"logRuns": false must not log');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('runs.jsonl: a run refused by policy is logged with exit 43', () => {
  const cfgDir = tmpDir('ai-team-runlog43-cfg-');
  const proj = tmpDir('ai-team-runlog43-proj-');
  try {
    writeConfig(cfgDir, 1);
    fs.writeFileSync(path.join(proj, '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir };
    delete env.AI_TEAM_NO_LOG;
    const res = spawnSync(process.execPath, [CLI_BIN, 'run-cli', 'ask', '--cwd', proj, '--prompt', 'x'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(res.status, 43);
    const rows = readLog(cfgDir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tool, 'run-cli');
    assert.equal(rows[0].provider, 'claude');
    assert.equal(rows[0].exitCode, 43);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('subagents: Claude workers can be stopped from starting their own subagents', () => {
  const has = (spec) => {
    const i = spec.args.indexOf('--disallowedTools');
    return i !== -1 && spec.args[i + 1] === 'Agent' && spec.args[i + 2] === 'Task';
  };
  for (const mode of ['review', 'ask', 'delegate']) {
    assert.equal(has(buildProviderCommand('claude', mode, { prompt: 'p' })), false, `${mode}: default unchanged`);
    assert.equal(has(buildProviderCommand('claude', mode, { prompt: 'p', noSubagents: true })), true, mode);
    assert.equal(
      has(buildProviderCommand('claude', mode, { prompt: 'p', providerCfg: { allowSubagents: false } })),
      true,
      `${mode} via config`
    );
  }
  assert.equal(has(buildProviderCommand('claude', 'status', { noSubagents: true })), false);
  // --model must still follow as its own flag (the deny list must not swallow it)
  const spec = buildProviderCommand('claude', 'ask', { prompt: 'p', model: 'm1', noSubagents: true });
  assert.equal(spec.args[spec.args.indexOf('--model') + 1], 'm1');
  assert.ok(!buildProviderCommand('codex', 'ask', { prompt: 'p', noSubagents: true }).args.includes('--disallowedTools'));
});

test('removed commands: `eval` explains it was removed instead of "Unknown command"', () => {
  const res = spawnSync(process.execPath, [CLI_BIN, 'eval', '--suite', 'x.json'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /`ai-team-kit eval` has been removed/);
  assert.doesNotMatch(res.stderr, /Unknown command/);
  const unknown = spawnSync(process.execPath, [CLI_BIN, 'no-such-command'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command: no-such-command/);
});

test('runs: --limit 0 lists every run, failed runs show their exit code, and no eval tag is recorded', () => {
  const cfgDir = tmpDir('ai-team-runs-all-cfg-');
  try {
    const rows = [
      { ts: '2026-12-11T00:00:00.000Z', tool: 'run-api', mode: 'chat', provider: 'a', model: 'm', exitCode: 0, ok: true, durationMs: 1000 },
      { ts: '2026-12-11T00:01:00.000Z', tool: 'run-cli', mode: 'ask', provider: 'b', model: 'n', exitCode: 43, ok: false, durationMs: 10 },
      ...Array.from({ length: 25 }, (_, i) => ({ ts: '2026-12-11T00:02:00.000Z', tool: 'run-api', mode: 'chat', exitCode: 0, ok: true, n: i })),
    ];
    fs.writeFileSync(path.join(cfgDir, 'runs.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_RUN_TAG: 'old-eval-tag' };

    const all = spawnSync(process.execPath, [CLI_BIN, 'runs', '--limit', '0', '--json'], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(all.stdout).runs.length, rows.length);
    const dflt = spawnSync(process.execPath, [CLI_BIN, 'runs', '--json'], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(dflt.stdout).runs.length, 20);

    const table = spawnSync(process.execPath, [CLI_BIN, 'runs', '--limit', '0'], { env, encoding: 'utf8' }).stdout;
    assert.match(table, /run-cli ask\s+b\s+n\s+exit 43/);
    assert.doesNotMatch(table.split('\n')[0], /\btag\b/);

    // A run with AI_TEAM_RUN_TAG set must not record a tag any more (it only existed for eval).
    spawnSync(process.execPath, [CLI_BIN, 'run-api', 'no-such-mode'], { env, encoding: 'utf8' });
    const last = readLog(cfgDir).at(-1);
    assert.equal(last.tool, 'run-api');
    assert.equal(last.tag, undefined);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('run-api / run-cli: an unknown mode still exits 2 with the list of modes after the per-mode split', () => {
  const cfgDir = tmpDir('ai-team-badmode-cfg-');
  const proj = tmpDir('ai-team-badmode-proj-');
  try {
    writeConfig(cfgDir, 1);
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1' };
    const api = spawnSync(process.execPath, [CLI_BIN, 'run-api', 'bogus', '--cwd', proj, '--json'], { env, encoding: 'utf8' });
    assert.equal(api.status, 2);
    const apiOut = JSON.parse(api.stdout);
    assert.equal(apiOut.ok, false);
    assert.equal(apiOut.provider, 'good');
    assert.match(apiOut.error, /Unknown mode: bogus\. Expected: status \| chat \| reason \| batch/);

    // `node` stands in for the CLI binary so the run gets past the executable check on every machine.
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'test',
        profiles: {
          test: {
            defaultCliProvider: 'fake',
            defaultApiProvider: 'good',
            cliProviders: { fake: { kind: 'claude', command: process.execPath } },
            apiProviders: {},
          },
        },
      })
    );
    const cli = spawnSync(process.execPath, [CLI_BIN, 'run-cli', 'bogus', '--cwd', proj], { env, encoding: 'utf8' });
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /Unknown mode: bogus\. Expected: status \| review \| ask \| delegate/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
