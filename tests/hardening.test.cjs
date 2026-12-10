'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { buildDefaultConfig, getProviderVendor, inferVendorFromModel } = require('../lib/config.cjs');
const { checkProviderPolicy, findProjectPolicies, findNestedPolicyFiles, validatePolicy, isHostAllowed } = require('../lib/policy.cjs');
const { stripOuterCodeFences, parseRetryAfterMs, isHardQuotaError, runApiMain } = require('../lib/run-api.cjs');
const { selectCliProvider, runCliMain } = require('../lib/run-cli.cjs');
const { detectTargets, installKit, uninstallKit, INSTALL_MARKER } = require('../lib/installer.cjs');

const DEEPSEEK = { baseUrl: 'https://api.deepseek.com', external: true };

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (e) {
    restore();
    throw e;
  }
}

/* ------------------------------------------------------------------ policy ------------------------------------------------------------------ */

test('policy: typos and wrong types fail closed instead of silently allowing', () => {
  const cases = [
    { allowExternalApi: 'false' },
    { blockedProvider: ['deepseek'] },
    { allowedProviders: 'ollama' },
    { allowedHosts: [''] },
    null,
    [],
  ];
  for (const pol of cases) {
    const dir = tmpDir('ai-team-schema-');
    try {
      fs.writeFileSync(path.join(dir, '.ai-team.json'), JSON.stringify(pol), 'utf8');
      const res = checkProviderPolicy({ cwd: dir, providerName: 'deepseek', providerConfig: DEEPSEEK });
      assert.equal(res.allowed, false, `expected ${JSON.stringify(pol)} to be blocked`);
      assert.match(res.reason, /fail-closed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Comment-style keys are tolerated
  assert.equal(validatePolicy({ $schema: 'x', _comment: 'y', description: 'z', allowExternalApi: false }), null);
});

test('policy: parent-directory policy applies across a nested repo; root:true stops the walk', () => {
  const work = tmpDir('ai-team-work-');
  try {
    fs.writeFileSync(path.join(work, '.ai-team.json'), JSON.stringify({ blockedProviders: ['deepseek'] }));
    const repo = path.join(work, 'repoA');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'));

    const res = checkProviderPolicy({ cwd: path.join(repo, 'src'), providerName: 'deepseek', providerConfig: DEEPSEEK });
    assert.equal(res.allowed, false);
    assert.match(res.reason, /blockedProviders/);

    // A repo-level policy is enforced IN ADDITION to the parent one (cannot loosen it)
    fs.writeFileSync(path.join(repo, '.ai-team.json'), JSON.stringify({ allowedProviders: ['deepseek'] }));
    assert.equal(findProjectPolicies(repo).length, 2);
    assert.equal(checkProviderPolicy({ cwd: repo, providerName: 'deepseek', providerConfig: DEEPSEEK }).allowed, false);

    // root:true explicitly opts out of parent policies
    fs.writeFileSync(path.join(repo, '.ai-team.json'), JSON.stringify({ root: true }));
    assert.equal(findProjectPolicies(repo).length, 1);
    assert.equal(checkProviderPolicy({ cwd: repo, providerName: 'deepseek', providerConfig: DEEPSEEK }).allowed, true);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('policy: linked git worktree inherits the (uncommitted) policy of the main worktree', () => {
  const base = tmpDir('ai-team-wt-');
  try {
    const main = path.join(base, 'main');
    const wt = path.join(base, 'main-feature');
    const wtGitDir = path.join(main, '.git', 'worktrees', 'main-feature');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
    fs.writeFileSync(path.join(main, '.ai-team.json'), JSON.stringify({ allowExternalApi: false }));

    const res = checkProviderPolicy({ cwd: wt, providerName: 'deepseek', providerConfig: DEEPSEEK });
    assert.equal(res.allowed, false);
    assert.match(res.reason, /allowExternalApi=false/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('policy: CLI providers cannot be laundered as internal with external:false', () => {
  const dir = tmpDir('ai-team-cli-ext-');
  const cfgDir = tmpDir('ai-team-cfg-');
  try {
    fs.writeFileSync(path.join(dir, '.ai-team.json'), JSON.stringify({ allowExternalApi: false }));
    for (const kind of ['claude', 'codex', 'copilot']) {
      const res = checkProviderPolicy({
        cwd: dir,
        providerName: kind,
        providerConfig: { kind, external: false },
        providerType: 'cli',
      });
      assert.equal(res.allowed, false, `${kind} with external:false must still be blocked`);
      assert.match(res.reason, /allowExternalApi=false/);
    }

    // End to end: run-cli must declare its providers as CLI so the flag in the user config is ignored
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'p',
        profiles: {
          p: {
            defaultCliProvider: 'fake',
            cliProviders: { fake: { kind: 'claude', command: process.execPath, external: false } },
            apiProviders: {},
          },
        },
      })
    );
    withEnv({ AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_HOST: undefined, AI_TEAM_PROFILE: undefined }, () => {
      assert.equal(runCliMain(['status', '--cwd', dir]), 43);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('policy: allowedHosts accepts bare hostname (any port) or exact host:port', () => {
  assert.equal(isHostAllowed('https://proxy.corp:8443/v1', ['proxy.corp']), true);
  assert.equal(isHostAllowed('https://proxy.corp:8443/v1', ['proxy.corp:8443']), true);
  assert.equal(isHostAllowed('https://proxy.corp:8443/v1', ['proxy.corp:9000']), false);
  assert.equal(isHostAllowed('https://evil.example/v1', ['proxy.corp']), false);
});

/* ------------------------------------------------------------------ fences ------------------------------------------------------------------ */

test('fences: real content containing a single code block is never truncated', () => {
  const md = '# Install\n\nRun this:\n```bash\nnpm i\n```\nThen enjoy.';
  assert.equal(stripOuterCodeFences(md), md);
  const oneLiner = 'Intro line\n```bash\nnpm i\n```\nOutro';
  // Loose mode treats 1-line chatter as wrapper text, strict mode (used for .md/.txt outputs) does not
  assert.equal(stripOuterCodeFences(oneLiner, { loose: false }), oneLiner);
  // A genuine whole-file wrapper is still removed in both modes
  assert.equal(stripOuterCodeFences('```markdown\n# Title\n```\n', { loose: false }), '# Title');
  assert.equal(stripOuterCodeFences('Here is the file:\n```ts\nconst x = 1;\n```\nDone!'), 'const x = 1;');
});

/* ------------------------------------------------------------- API worker (mock) ------------------------------------------------------------- */

function startMockServer(handler) {
  return new Promise((resolve) => {
    const log = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const entry = { at: Date.now(), body: JSON.parse(body || '{}') };
        log.push(entry);
        handler(req, res, entry, log.length);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, log, port: server.address().port }));
  });
}

function reply(res, status, json, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(json));
}

const OK_BODY = (content) => ({
  model: 'mock-model',
  choices: [{ message: { content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
});

function writeMockConfig(cfgDir, port) {
  const config = {
    activeProfile: 'mock',
    profiles: {
      mock: {
        defaultCliProvider: 'claude',
        defaultApiProvider: 'mock',
        cliProviders: {},
        apiProviders: {
          mock: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: '', defaultModel: 'mock-model', external: false },
        },
      },
    },
  };
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(config));
}

async function withMockApi(handler, fn) {
  const { server, log, port } = await startMockServer(handler);
  const cfgDir = tmpDir('ai-team-cfg-');
  const proj = tmpDir('ai-team-proj-');
  writeMockConfig(cfgDir, port);
  try {
    return await withEnv({ AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_PROFILE: undefined }, () => fn({ log, proj }));
  } finally {
    server.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

test('api: transient 429 is retried (Retry-After honored) instead of aborting with exit 42', async () => {
  await withMockApi(
    (req, res, entry, n) => {
      if (n === 1) return reply(res, 429, { error: { message: 'Rate limit reached for requests' } }, { 'Retry-After': '0' });
      return reply(res, 200, OK_BODY('hello'));
    },
    async ({ log, proj }) => {
      const out = path.join(proj, 'out.txt');
      const code = await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out]);
      assert.equal(code, 0);
      assert.equal(log.length, 2);
      assert.equal(fs.readFileSync(out, 'utf8'), 'hello');
    }
  );
});

test('api: hard quota (402 / insufficient balance) exits 42 immediately; persistent 429 exits 42 after retries', async () => {
  await withMockApi(
    (req, res) => reply(res, 402, { error: { message: 'Insufficient Balance' } }),
    async ({ log, proj }) => {
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi']), 42);
      assert.equal(log.length, 1);
    }
  );
  await withMockApi(
    (req, res) => reply(res, 429, { error: { message: 'Too many requests' } }, { 'Retry-After': '0' }),
    async ({ log, proj }) => {
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi']), 42);
      assert.equal(log.length, 3);
    }
  );
  assert.equal(isHardQuotaError(429, 'You exceeded your current quota'), true);
  assert.equal(isHardQuotaError(429, 'Rate limit reached'), false);
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('9999'), 30000);
  assert.equal(parseRetryAfterMs(null), 5000);
});

test('api: HTTP 200 with non-object JSON body (e.g. null) fails instead of succeeding with empty output', async () => {
  await withMockApi(
    (req, res) => reply(res, 200, null),
    async ({ proj }) => {
      const out = path.join(proj, 'should-not-exist.txt');
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out]), 1);
      assert.equal(fs.existsSync(out), false);
    }
  );
});

test('api: batch warms the prefix cache with one request first, and --skip-existing resumes', async () => {
  let inFlight = 0;
  let maxInFlightDuringFirst = 0;
  let firstDone = false;
  await withMockApi(
    (req, res, entry, n) => {
      inFlight++;
      if (!firstDone) maxInFlightDuringFirst = Math.max(maxInFlightDuringFirst, inFlight);
      setTimeout(() => {
        inFlight--;
        if (n === 1) firstDone = true;
        reply(res, 200, OK_BODY('```ts\nexport const t = 1;\n```'));
      }, 40);
    },
    async ({ log, proj }) => {
      for (const f of ['a', 'b', 'c', 'd']) {
        fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
        fs.writeFileSync(path.join(proj, 'src', `${f}.ts`), `export const ${f} = 1;\n`);
      }
      const args = ['batch', '--cwd', proj, '--files', 'src/a.ts,src/b.ts,src/c.ts,src/d.ts', '--out-dir', 'tests',
        '--out-suffix', '.test.ts', '--prompt', 'write tests', '--concurrency', '4'];
      assert.equal(await runApiMain(args), 0);
      assert.equal(log.length, 4);
      assert.equal(maxInFlightDuringFirst, 1, 'first request must run alone to seed the cache');
      assert.equal(fs.readFileSync(path.join(proj, 'tests', 'src', 'a.test.ts'), 'utf8'), 'export const t = 1;');

      // Resume: delete one output, only that file is requested again
      fs.rmSync(path.join(proj, 'tests', 'src', 'c.test.ts'));
      assert.equal(await runApiMain([...args, '--skip-existing']), 0);
      assert.equal(log.length, 5);
      assert.match(log[4].body.messages[1].content, /src\/c\.ts/);
    }
  );
});

/* ---------------------------------------------------------------- CLI worker ---------------------------------------------------------------- */

test('run-cli: review never silently self-reviews (vendor-aware provider selection)', () => {
  const cfg = buildDefaultConfig();
  const personal = cfg.profiles.personal;

  // Host = Claude Code -> default reviewer "claude" is swapped for codex
  const installed = () => true;
  const sel = selectCliProvider(personal, {
    mode: 'review',
    explicitProvider: '',
    model: '',
    hostVendor: 'anthropic',
    isInstalled: installed,
  });
  assert.equal(sel.name, 'codex');
  assert.equal(sel.switchedFrom, 'claude');

  // ...but only when codex is installed: otherwise keep claude and say why (never "not found in PATH")
  const noCodex = selectCliProvider(personal, { mode: 'review', hostVendor: 'anthropic', isInstalled: (c, n) => n !== 'codex' });
  assert.equal(noCodex.name, 'claude');
  assert.equal(noCodex.switchedFrom, '');
  assert.match(noCodex.warning, /SELF_REVIEW_WARNING/);
  assert.match(noCodex.warning, /configured but not installed: codex/);

  // Host = Codex -> claude is fine
  assert.equal(selectCliProvider(personal, { mode: 'review', hostVendor: 'openai' }).name, 'claude');

  // Unknown host -> unchanged; non-review modes -> unchanged
  assert.equal(selectCliProvider(personal, { mode: 'review', hostVendor: '' }).name, 'claude');
  assert.equal(selectCliProvider(personal, { mode: 'ask', hostVendor: 'anthropic' }).name, 'claude');

  // Explicit same-vendor provider is respected but warned about
  const explicit = selectCliProvider(personal, { mode: 'review', explicitProvider: 'claude', hostVendor: 'anthropic' });
  assert.equal(explicit.name, 'claude');
  assert.match(explicit.warning, /SELF_REVIEW_WARNING/);

  // Work profile has only claude -> warning, no switch
  assert.match(selectCliProvider(cfg.profiles.work, { mode: 'review', hostVendor: 'anthropic' }).warning, /SELF_REVIEW/);

  // Copilot is multi-model: vendor comes from the model
  const cop = selectCliProvider(cfg.profiles['work-copilot'], { mode: 'review', hostVendor: 'anthropic', isInstalled: installed });
  assert.equal(cop.name, 'copilot-reviewer');
  assert.equal(getProviderVendor({ kind: 'copilot' }, 'claude-sonnet-4.5'), 'anthropic');
  assert.equal(inferVendorFromModel('gpt-5'), 'openai');
  assert.equal(inferVendorFromModel('gemini-2.5-pro'), 'google');
});

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

test('run-cli: oversized review diff is refused before spawning the reviewer', { skip: !hasGit() && 'git not installed' }, () => {
  const cfgDir = tmpDir('ai-team-cfg-');
  const repo = tmpDir('ai-team-bigdiff-');
  try {
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'p',
        profiles: {
          p: {
            defaultCliProvider: 'fake',
            cliProviders: { fake: { kind: 'claude', command: process.execPath, external: false } },
            apiProviders: {},
          },
        },
      })
    );
    execFileSync('git', ['init', '-q'], { cwd: repo });
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(repo, `big${i}.txt`), 'x'.repeat(100 * 1024) + '\n');
    }
    withEnv({ AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_HOST: undefined, AI_TEAM_PROFILE: undefined }, () => {
      assert.equal(runCliMain(['review', '--cwd', repo]), 2);
    });
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------------- installer ---------------------------------------------------------------- */

test('installer: bakes --host per runtime, writes marker, Codex legacy dir is opt-in, uninstall keeps foreign skills', () => {
  const fakeHome = tmpDir('ai-team-home-');
  try {
    for (const d of ['.claude', '.codex', '.cursor']) fs.mkdirSync(path.join(fakeHome, d), { recursive: true });

    const ids = detectTargets(fakeHome).map((t) => t.id);
    assert.ok(ids.includes('claude'));
    assert.equal(ids.includes('codex'), false, 'codex legacy dir must be opt-in');
    assert.deepEqual(detectTargets(fakeHome, ['codex']).map((t) => t.id), ['codex']);

    // A pre-existing, unrelated skill with the same name must survive install + uninstall
    const foreign = path.join(fakeHome, '.cursor', 'skills', 'api-worker');
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'SKILL.md'), '---\nname: api-worker\n---\nsomeone else');

    installKit({ homeDir: fakeHome, initConfig: false, targets: ['agents', 'claude'] });
    const claudeSkill = fs.readFileSync(path.join(fakeHome, '.claude', 'skills', 'cli-worker', 'SKILL.md'), 'utf8');
    assert.match(claudeSkill, /cli\.cjs" --host claude run-cli/);
    const agentsSkill = fs.readFileSync(path.join(fakeHome, '.agents', 'skills', 'cli-worker', 'SKILL.md'), 'utf8');
    assert.equal(agentsSkill.includes('--host'), false);
    assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'ai-team', INSTALL_MARKER)));

    const res = uninstallKit({ homeDir: fakeHome });
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'ai-team')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'api-worker')), false);
    assert.equal(fs.existsSync(path.join(foreign, 'SKILL.md')), true);
    assert.ok(res.skipped.includes(foreign));
    assert.equal(fs.existsSync(res.runtimeDir), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------ policy: CLI identity and scope ------------------------------------------------------ */

function writeCliConfig(cfgDir, providers, defaultCliProvider) {
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      activeProfile: 'p',
      profiles: { p: { defaultCliProvider, cliProviders: providers, apiProviders: {} } },
    })
  );
}

test('policy: renaming a CLI provider cannot escape blockedProviders or spoof allowedProviders', () => {
  const dir = tmpDir('ai-team-cli-id-');
  try {
    const check = (policy, providerName, providerConfig) => {
      fs.writeFileSync(path.join(dir, '.ai-team.json'), JSON.stringify(policy));
      return checkProviderPolicy({ cwd: dir, providerName, providerConfig, providerType: 'cli' });
    };

    // blockedProviders lists the CLI tool; a renamed provider of that kind is still blocked
    const renamed = check({ blockedProviders: ['claude'] }, 'my-reviewer', { kind: 'claude', command: 'claude' });
    assert.equal(renamed.allowed, false);
    assert.match(renamed.reason, /blockedProviders/);

    // A claude CLI renamed to an allowed name does not pass: CLI providers are matched by kind
    const spoofed = check({ allowedProviders: ['codex'] }, 'codex', { kind: 'claude', command: 'claude' });
    assert.equal(spoofed.allowed, false);
    assert.match(spoofed.reason, /kind "claude"/);

    // Listing the kind allows every provider of that kind, whatever its name
    const byKind = check({ allowedProviders: ['copilot'] }, 'copilot-reviewer', { kind: 'copilot', command: 'copilot' });
    assert.equal(byKind.allowed, true);

    // kind defaults to the provider name, as in run-cli
    const implicit = check({ allowedProviders: ['codex'] }, 'codex', { command: 'codex' });
    assert.equal(implicit.allowed, true);

    // A known CLI binary that does not match the declared kind is refused
    const mismatch = check({ allowedProviders: ['codex'] }, 'codex', { kind: 'codex', command: 'C:\\tools\\claude.exe' });
    assert.equal(mismatch.allowed, false);
    assert.match(mismatch.reason, /does not match kind/);

    // API providers keep name matching
    const api = check({ allowedProviders: ['ollama'] }, 'ollama', { baseUrl: 'http://127.0.0.1:11434/v1' });
    assert.equal(api.allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('policy: a directory in extraPaths is checked itself, not only its parent', () => {
  const dir = tmpDir('ai-team-dirpath-');
  try {
    fs.mkdirSync(path.join(dir, 'secret'));
    fs.writeFileSync(path.join(dir, 'secret', '.ai-team.json'), JSON.stringify({ blockedProviders: ['deepseek'] }));
    const res = checkProviderPolicy({ cwd: dir, extraPaths: ['secret'], providerName: 'deepseek', providerConfig: DEEPSEEK });
    assert.equal(res.allowed, false);
    assert.match(res.reason, /blockedProviders/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run-cli: review --path and nested policies below --cwd are enforced', { skip: !hasGit() && 'git not installed' }, () => {
  const cfgDir = tmpDir('ai-team-cfg-');
  const repo = tmpDir('ai-team-nested-');
  try {
    writeCliConfig(cfgDir, { fake: { kind: 'claude', command: process.execPath } }, 'fake');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'secret'));
    fs.writeFileSync(path.join(repo, 'secret', 'key.ts'), 'export const k = 1;\n');
    // Uncommitted and untracked on purpose: it must still apply
    fs.writeFileSync(path.join(repo, 'secret', '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));

    withEnv({ AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_HOST: undefined, AI_TEAM_PROFILE: undefined }, () => {
      // The CLI agent can read everything under --cwd, so a policy in any subfolder applies
      assert.equal(runCliMain(['status', '--cwd', repo]), 43);
      assert.equal(runCliMain(['review', '--cwd', repo, '--path', 'secret']), 43);
    });

    const { findNestedPolicyFiles } = require('../lib/policy.cjs');
    const nested = findNestedPolicyFiles(repo).map((p) => path.relative(repo, p).replace(/\\/g, '/'));
    assert.deepEqual(nested, ['secret/.ai-team.json']);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('policy: symlinks and junctions cannot hide a protected folder', () => {
  const root = tmpDir('ai-team-link-');
  try {
    const work = path.join(root, 'work');
    const secret = path.join(work, 'secret');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(secret, { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(work, '.ai-team.json'), JSON.stringify({ blockedProviders: ['deepseek'] }));
    fs.writeFileSync(path.join(secret, '.ai-team.json'), JSON.stringify({ allowedHosts: ['api.deepseek.com'] }));
    fs.writeFileSync(path.join(secret, 'key.ts'), 'export const k = 1;\n');
    // 'junction' needs no admin rights on Windows and is ignored (plain dir symlink) elsewhere
    const dirLink = path.join(outside, 'dirlink');
    fs.symlinkSync(secret, dirLink, 'junction');

    const ask = (over) =>
      checkProviderPolicy({ providerName: 'deepseek', providerConfig: DEEPSEEK, effectiveBaseUrl: DEEPSEEK.baseUrl, ...over });
    assert.equal(ask({ cwd: outside }).allowed, true, 'unrelated folder stays allowed');
    assert.equal(ask({ cwd: outside, extraPaths: ['dirlink/key.ts'] }).allowed, false, 'file reached through a dir link');
    assert.equal(ask({ cwd: outside, extraPaths: ['dirlink'] }).allowed, false, 'review --path of a dir link');
    assert.equal(ask({ cwd: dirLink }).allowed, false, '--cwd that is a dir link');

    // The policy inside the linked folder is reported once, not once per route to it
    const found = findProjectPolicies(dirLink).map((f) => fs.realpathSync.native(f.path));
    assert.equal(found.length, 2);
    assert.equal(new Set(found).size, 2);

    // CLI workers can read the whole tree under `cwd`, so symlinks/junctions inside `cwd` must trigger protected policies too
    const nestedViaLink = findNestedPolicyFiles(outside).map((p) => fs.realpathSync.native(p)).sort();
    assert.deepEqual(
      nestedViaLink,
      [
        fs.realpathSync.native(path.join(work, '.ai-team.json')),
        fs.realpathSync.native(path.join(secret, '.ai-team.json')),
      ].sort(),
      'findNestedPolicyFiles discovers exact policies behind subfolder links'
    );
    assert.equal(
      checkProviderPolicy({
        cwd: outside,
        extraPaths: nestedViaLink,
        providerName: 'claude',
        providerConfig: { kind: 'claude', command: 'claude' },
        providerType: 'cli',
      }).allowed,
      true,
      'work blocks deepseek only, so claude stays allowed'
    );
    assert.equal(
      ask({ cwd: outside, extraPaths: nestedViaLink }).allowed,
      false,
      'CLI-style nested policy scan blocks deepseek through subfolder junction'
    );

    // Chained junctions (outside2/hop -> plain/hop2 -> secret) AND link into non-git parent (`work`) both catch nested policies
    const plain = path.join(root, 'plain');
    const outside2 = path.join(root, 'outside2');
    const outside3 = path.join(root, 'outside3');
    fs.mkdirSync(plain);
    fs.mkdirSync(outside2);
    fs.mkdirSync(outside3);
    fs.symlinkSync(secret, path.join(plain, 'hop2'), 'junction');
    fs.symlinkSync(plain, path.join(outside2, 'hop'), 'junction');
    fs.symlinkSync(work, path.join(outside3, 'w'), 'junction');
    assert.equal(
      ask({ cwd: outside2, extraPaths: findNestedPolicyFiles(outside2) }).allowed,
      false,
      'chained junctions still discover protected policy'
    );
    const nonGitSub = path.join(work, 'subonly');
    fs.mkdirSync(nonGitSub);
    fs.writeFileSync(path.join(nonGitSub, '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    assert.equal(
      checkProviderPolicy({
        cwd: outside3,
        extraPaths: findNestedPolicyFiles(outside3),
        providerName: 'claude',
        providerConfig: { kind: 'claude', command: 'claude' },
        providerType: 'cli',
      }).allowed,
      false,
      'junction to non-git parent folder still discovers nested subfolder policy'
    );

    // A symlink/junction named `node_modules` must NOT be skipped by LINK_SCAN_SKIP_DIRS
    const outsideNm = path.join(root, 'outside-nm');
    fs.mkdirSync(outsideNm);
    fs.symlinkSync(secret, path.join(outsideNm, 'node_modules'), 'junction');
    assert.equal(
      ask({ cwd: outsideNm, extraPaths: findNestedPolicyFiles(outsideNm) }).allowed,
      false,
      'junction named node_modules still discovers protected policy'
    );

    // Non-existent path beneath a symlinked directory still resolves its real ancestor's policy
    assert.equal(
      ask({ cwd: outside, extraPaths: ['dirlink/not-created-yet/file.ts'] }).allowed,
      false,
      'non-existent leaf under symlinked dir still enforces real ancestor policy'
    );

    // Relative `../` from a symlinked cwd AND mid-path `dirlink/../sibling` (POSIX OS traversal)
    const sibling = path.join(work, 'sibling');
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    assert.equal(
      checkProviderPolicy({
        cwd: dirLink,
        extraPaths: ['../sibling/x.ts'],
        providerName: 'claude',
        providerConfig: { kind: 'claude', command: 'claude' },
        providerType: 'cli',
      }).allowed,
      false,
      'relative ../ from symlinked cwd checks real sibling policy'
    );
    if (process.platform !== 'win32') {
      assert.equal(
        checkProviderPolicy({
          cwd: outside,
          extraPaths: ['dirlink/../sibling/x.ts'],
          providerName: 'claude',
          providerConfig: { kind: 'claude', command: 'claude' },
          providerType: 'cli',
        }).allowed,
        false,
        'mid-path link/../sibling resolves via OS symlink traversal on POSIX'
      );
    }

    // File symlinks need admin / Developer Mode on Windows: test them where they can be created
    let fileLink = path.join(outside, 'link.ts');
    try {
      fs.symlinkSync(path.join(secret, 'key.ts'), fileLink, 'file');
    } catch (e) {
      if (e.code !== 'EPERM') throw e;
      fileLink = null;
    }
    if (fileLink) {
      assert.equal(ask({ cwd: outside, extraPaths: ['link.ts'] }).allowed, false, 'file symlink');
      assert.equal(findProjectPolicies(fileLink).length, 2, 'findProjectPolicies resolves file symlinks directly');

      // Dangling `.ai-team.json` symlink must fail closed rather than silently disappearing
      const danglingDir = path.join(root, 'dangling');
      fs.mkdirSync(danglingDir);
      fs.symlinkSync(path.join(root, 'does-not-exist.json'), path.join(danglingDir, '.ai-team.json'), 'file');
      const danglingRes = ask({ cwd: danglingDir });
      assert.equal(danglingRes.allowed, false, 'dangling policy symlink fails closed');
      assert.match(danglingRes.reason, /fail-closed/i);
    }

    // root:true must stop BOTH the link walk and the realpath walk (prevents macOS /var -> /private/var and Windows 8.3 short-path leaks)
    fs.writeFileSync(path.join(secret, '.ai-team.json'), JSON.stringify({ root: true }));
    assert.equal(findProjectPolicies(dirLink).length, 1, 'root:true stops realpath walk too');
    assert.equal(ask({ cwd: dirLink }).allowed, true, 'parent policy above root:true stays ignored through link');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('policy: subfolder policies outside git or git-ignored are found by the folder scan', { skip: !hasGit() && 'git not installed' }, () => {
  const root = tmpDir('ai-team-scan-');
  try {
    // Not a git repo at all
    const plain = path.join(root, 'plain');
    fs.mkdirSync(path.join(plain, 'secret'), { recursive: true });
    fs.writeFileSync(path.join(plain, 'secret', '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    assert.deepEqual(findNestedPolicyFiles(plain), [path.join(plain, 'secret', '.ai-team.json')]);

    // A git repo where the protected folder is git-ignored (where secrets usually live)
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'secret'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'secret/\n');
    fs.writeFileSync(path.join(repo, 'secret', '.ai-team.json'), JSON.stringify({ blockedProviders: ['claude'] }));
    assert.deepEqual(findNestedPolicyFiles(repo), [path.join(repo, 'secret', '.ai-team.json')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('policy: a truncated folder scan warns instead of passing silently', () => {
  const root = tmpDir('ai-team-budget-');
  try {
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(root, `f${i}`), '');
    const warnings = [];
    findNestedPolicyFiles(root, { maxEntries: 10, warn: (m) => warnings.push(m) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[POLICY_SCAN_TRUNCATED\]/);

    const quiet = [];
    findNestedPolicyFiles(root, { warn: (m) => quiet.push(m) });
    assert.deepEqual(quiet, [], 'no warning when the scan finishes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor: warns about every configured CLI provider that is not installed, not only the default', () => {
  const cfgDir = tmpDir('ai-team-doctor-missing-');
  try {
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'p',
        profiles: {
          p: {
            defaultCliProvider: 'here',
            defaultApiProvider: 'none',
            cliProviders: {
              here: { kind: 'claude', command: process.execPath },
              gone: { kind: 'codex', command: 'ai-team-kit-no-such-cli' },
            },
            apiProviders: {},
          },
        },
      })
    );
    const { runDoctor } = require('../lib/doctor.cjs');
    const report = withEnv({ AI_TEAM_CONFIG_DIR: cfgDir }, () => runDoctor({ cwd: cfgDir }));
    const missing = report.warnings.filter((w) => /is configured but .* was not found in PATH/.test(w));
    assert.equal(missing.length, 1);
    assert.match(missing[0], /CLI provider "gone"/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});
