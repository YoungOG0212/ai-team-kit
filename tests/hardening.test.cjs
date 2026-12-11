'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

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

test('api: an HTTP 200 without a usable answer fails instead of writing an empty or partial file', async () => {
  const cases = [
    // [label, body, expected exit code, expected error]
    ['null', null, 1, /Unexpected response body/],
    ['array', [], 1, /Unexpected response body/],
    ['string', 'ok', 1, /Unexpected response body/],
    ['number', 5, 1, /Unexpected response body/],
    ['empty object', {}, 1, /no choices/],
    ['no choices', { choices: [] }, 1, /no choices/],
    ['error in a 200 (rate limit)', { error: { message: 'Rate limit exceeded' } }, 42, /QUOTA/],
    ['error in a 200 (numeric code 429)', { error: { code: 429, message: 'Provider returned error' } }, 42, /QUOTA/],
    ['error in a 200 (numeric code 402)', { error: { code: 402, message: 'More credits required' } }, 42, /QUOTA/],
    ['error in a 200 (string code "429")', { error: { code: '429', message: 'Busy' } }, 42, /QUOTA/],
    ['error in a 200 (word code + numeric status 429)', { error: { code: 'rate_limit_exceeded', status: 429, message: 'Busy' } }, 42, /QUOTA/],
    ['error in a 200 (other)', { error: { message: 'upstream exploded' } }, 1, /API reported an error: upstream exploded/],
    ['non-text content', { choices: [{ message: { content: 7 }, finish_reason: 'stop' }] }, 1, /Unexpected message content type \(number\)/],
    ['only thinking parts', { choices: [{ message: { content: [{ type: 'thinking', text: 'internal' }] }, finish_reason: 'stop' }] }, 1, /empty content/],
    ['refusal-only part', { choices: [{ message: { content: [{ type: 'refusal', text: 'cannot comply' }] }, finish_reason: 'stop' }] }, 1, /Model refused.*cannot comply/],
    ['empty content', OK_BODY(''), 1, /empty content/],
    ['cut off (finish_reason=length)', { choices: [{ message: { content: 'half an ans' }, finish_reason: 'length' }] }, 1, /finish_reason=length.*--max-tokens/],
  ];
  for (const [label, body, expected, errorRe] of cases) {
    await withMockApi(
      (req, res) => reply(res, 200, body, { 'Retry-After': '0' }),
      async ({ proj }) => {
        const out = path.join(proj, 'answer.md');
        fs.writeFileSync(out, 'EARLIER GOOD ANSWER');
        const printed = [];
        const origLog = console.log;
        console.log = (line) => printed.push(String(line));
        let code;
        try {
          code = await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out, '--json']);
        } finally {
          console.log = origLog;
        }
        assert.equal(code, expected, label);
        assert.match(JSON.parse(printed.at(-1)).error, errorRe, label);
        assert.equal(fs.readFileSync(out, 'utf8'), 'EARLIER GOOD ANSWER', `${label}: --out must be left alone`);
      }
    );
  }
});

test('api: non-HTTP error codes keep HTTP status, wrapped 429 retries, and error:null falls back to body text', async () => {
  // HTTP 429 with a non-HTTP vendor code (1302) and non-English message must still exit 42 after retries
  await withMockApi(
    (req, res) => reply(res, 429, { error: { code: 1302, message: '账户已达到速率限制' } }, { 'Retry-After': '0' }),
    async ({ log, proj }) => {
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi']), 42);
      assert.equal(log.length, 3);
    }
  );
  // HTTP 503 wrapping an embedded 429 code must back off and retry
  await withMockApi(
    (req, res, entry, n) => {
      if (n === 1) return reply(res, 503, { error: { code: 429, message: 'Provider busy' } }, { 'Retry-After': '0' });
      return reply(res, 200, OK_BODY('recovered'));
    },
    async ({ log, proj }) => {
      const out = path.join(proj, 'recovered.txt');
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out]), 0);
      assert.equal(log.length, 2);
      assert.equal(fs.readFileSync(out, 'utf8'), 'recovered');
    }
  );
  // HTTP 200 wrapping an embedded 429 must also retry instead of aborting on attempt 1
  await withMockApi(
    (req, res, entry, n) => {
      if (n === 1) return reply(res, 200, { error: { code: 'rate_limit_exceeded', status: 429, message: 'Busy' } }, { 'Retry-After': '0' });
      return reply(res, 200, OK_BODY('recovered-200'));
    },
    async ({ log, proj }) => {
      const out = path.join(proj, 'recovered-200.txt');
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out]), 0);
      assert.equal(log.length, 2);
      assert.equal(fs.readFileSync(out, 'utf8'), 'recovered-200');
    }
  );
  // HTTP 429 with an embedded 402 (hard quota) must stop retrying immediately after 1 request
  await withMockApi(
    (req, res) => reply(res, 429, { error: { code: 402, message: 'More credits required' } }, { 'Retry-After': '0' }),
    async ({ log, proj }) => {
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi']), 42);
      assert.equal(log.length, 1);
    }
  );
  // Non-200 with { error: null, detail: ... } must surface the body text instead of "null"
  await withMockApi(
    (req, res) => reply(res, 400, { error: null, detail: 'gateway rejected request' }),
    async ({ proj }) => {
      const printed = [];
      const origLog = console.log;
      console.log = (line) => printed.push(String(line));
      let code;
      try {
        code = await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--json']);
      } finally {
        console.log = origLog;
      }
      assert.equal(code, 1);
      assert.match(JSON.parse(printed.at(-1)).error, /gateway rejected request/);
    }
  );
});

test('api: message content given as text parts joins text, output_text, and untyped text parts', async () => {
  await withMockApi(
    (req, res) =>
      reply(res, 200, {
        choices: [
          {
            message: {
              content: [
                { type: 'thinking', text: 'do not leak' },
                { type: 'text', text: 'he' },
                { text: 'l' },
                { type: 'refusal', text: 'ignored' },
                { type: 'output_text', text: 'lo' },
              ],
            },
            finish_reason: 'stop',
          },
        ],
      }),
    async ({ proj }) => {
      const out = path.join(proj, 'parts.md');
      assert.equal(await runApiMain(['chat', '--cwd', proj, '--prompt', 'hi', '--out', out]), 0);
      assert.equal(fs.readFileSync(out, 'utf8'), 'hello');
    }
  );
});

test('run-cli: failed or scope-violating runs keep an earlier --out file; killed workers say why', () => {
  const { classifyWorkerResult, finishResult, describeStatusProbeFailure } = require('../lib/run-cli.cjs');
  const dir = tmpDir('ai-team-out-');
  const origLog = console.log;
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const origOutWrite = process.stdout.write.bind(process.stdout);
  try {
    const out = path.join(dir, 'review.md');
    fs.writeFileSync(out, 'EARLIER GOOD REVIEW');
    const captured = [];
    console.log = (line) => captured.push(String(line));
    process.stderr.write = () => true;
    process.stdout.write = () => true;

    for (const [res, meta] of [
      [{ status: 1, stdout: 'usage limit reached', stderr: '' }, {}],
      [{ status: 1, stdout: 'some error text', stderr: '' }, {}],
      [{ status: 0, stdout: 'CANNOT_READ_DIFF', stderr: '' }, {}],
      [{ status: null, signal: 'SIGKILL', stdout: 'partial', stderr: '' }, {}],
      [{ status: 0, stdout: 'OUT OF SCOPE ANSWER', stderr: '' }, { outOfScope: ['outside.txt'] }],
    ]) {
      const code = finishResult(res, dir, out, 'w', { json: true, meta });
      assert.notEqual(code, 0);
      assert.equal(JSON.parse(captured.at(-1)).outFile, null);
      assert.equal(fs.readFileSync(out, 'utf8'), 'EARLIER GOOD REVIEW');
    }

    const killed = classifyWorkerResult({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, 'w');
    assert.equal(killed.exitCode, 1);
    assert.match(killed.errorMsg, /"w" was stopped by SIGTERM/);
    assert.match(
      describeStatusProbeFailure({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, 'w'),
      /"w" was stopped by SIGTERM/
    );
    assert.match(
      describeStatusProbeFailure(
        { error: { code: 'ETIMEDOUT', message: 'spawnSync ETIMEDOUT' }, status: null, signal: 'SIGTERM', stdout: '', stderr: '' },
        'w'
      ),
      /ETIMEDOUT/
    );

    // A fully successful run still writes --out
    const okCode = finishResult({ status: 0, stdout: 'NEW REVIEW', stderr: '' }, dir, out, 'w', { json: true });
    assert.equal(okCode, 0);
    assert.equal(JSON.parse(captured.at(-1)).outFile, out);
    assert.equal(fs.readFileSync(out, 'utf8'), 'NEW REVIEW');
  } finally {
    console.log = origLog;
    process.stderr.write = origErrWrite;
    process.stdout.write = origOutWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  const installed = () => true;
  const pick = (profile, opts) => selectCliProvider(profile, { mode: 'review', isInstalled: installed, ...opts });

  // Host = Claude Code -> default reviewer "claude" is swapped for codex
  const sel = pick(personal, { explicitProvider: '', model: '', hostVendor: 'anthropic' });
  assert.equal(sel.name, 'codex');
  assert.equal(sel.switchedFrom, 'claude');
  assert.equal(sel.error, '');

  // ...but only when codex is installed: otherwise the next installed cross-vendor reviewer (Antigravity on Gemini)
  const noCodex = pick(personal, { hostVendor: 'anthropic', isInstalled: (c, n) => n !== 'codex' });
  assert.equal(noCodex.name, 'agy');
  assert.equal(noCodex.switchedFrom, 'claude');
  assert.equal(noCodex.error, '');
  // ...and with no cross-vendor reviewer installed at all, refuse (never "not found in PATH", never silent self-review)
  const onlyClaude = (c, n) => n === 'claude';
  const none = pick(personal, { hostVendor: 'anthropic', isInstalled: onlyClaude });
  assert.equal(none.switchedFrom, '');
  assert.match(none.error, /SELF_REVIEW_BLOCKED/);
  assert.match(none.error, /configured but not installed: codex, agy/);
  // --allow-self-review turns the refusal into a warning and keeps the default reviewer
  const allowed = pick(personal, { hostVendor: 'anthropic', isInstalled: onlyClaude, allowSelfReview: true });
  assert.equal(allowed.name, 'claude');
  assert.equal(allowed.error, '');
  assert.match(allowed.warning, /SELF_REVIEW_WARNING.*--allow-self-review/);

  // Host = Codex -> claude is fine
  assert.equal(pick(personal, { hostVendor: 'openai' }).name, 'claude');

  // No host at all (run by hand) -> unchanged; non-review modes -> unchanged
  assert.deepEqual(pick(personal, { hostVendor: '' }), { name: 'claude', warning: '', switchedFrom: '', error: '' });
  assert.equal(selectCliProvider(personal, { mode: 'ask', hostVendor: 'anthropic', multiModelHost: true }).error, '');

  // Explicit same-vendor provider is refused unless allowed
  assert.match(pick(personal, { explicitProvider: 'claude', hostVendor: 'anthropic' }).error, /SELF_REVIEW_BLOCKED/);
  assert.equal(pick(personal, { explicitProvider: 'claude', hostVendor: 'anthropic', allowSelfReview: true }).name, 'claude');

  // Work profile has only claude -> refused
  assert.match(pick(cfg.profiles.work, { hostVendor: 'anthropic' }).error, /SELF_REVIEW_BLOCKED/);

  // Multi-model host (Copilot) without --host-model or --provider -> refused; with --provider -> allowed
  const work = cfg.profiles['work-copilot'];
  assert.match(pick(work, { hostVendor: '', multiModelHost: true }).error, /--host-model/);
  assert.equal(pick(work, { hostVendor: '', multiModelHost: true, explicitProvider: 'copilot-reviewer' }).error, '');
  // A host model whose vendor cannot be told (e.g. "auto") -> refused
  assert.match(pick(work, { hostVendor: '', hostModel: 'auto', multiModelHost: true }).error, /Cannot tell the vendor of host model "auto"/);

  // A reviewer whose vendor is unknown (Copilot on "auto") might be the host's own vendor -> refused
  const autoProfile = { defaultCliProvider: 'cop', cliProviders: { cop: { kind: 'copilot', command: 'copilot' } } };
  assert.match(pick(autoProfile, { hostVendor: 'google' }).error, /Cannot tell which vendor reviewer "cop"/);
  assert.equal(pick(autoProfile, { hostVendor: 'google', model: 'gpt-5.4' }).error, '');

  // Copilot running a Claude model (vendor from --host-model) -> the GPT reviewer is picked
  const cop = pick(work, { hostVendor: 'anthropic', hostModel: 'claude-sonnet-4.5', multiModelHost: true });
  assert.equal(cop.name, 'copilot-reviewer');
  assert.equal(getProviderVendor({ kind: 'copilot' }, 'claude-sonnet-4.5'), 'anthropic');
  assert.equal(inferVendorFromModel('gpt-5'), 'openai');
  assert.equal(inferVendorFromModel('gemini-2.5-pro'), 'google');
});

test('host: --host-model / AI_TEAM_HOST_MODEL decide the host vendor; Copilot and friends are multi-model', () => {
  const { describeHost } = require('../lib/config.cjs');
  assert.deepEqual(describeHost({ hostId: 'claude', hostModel: '' }), { id: 'claude', model: '', vendor: 'anthropic', multiModel: false });
  assert.equal(describeHost({ hostId: 'copilot', hostModel: '' }).vendor, '');
  assert.equal(describeHost({ hostId: 'copilot', hostModel: '' }).multiModel, true);
  assert.equal(describeHost({ hostId: 'copilot', hostModel: 'gpt-5.4' }).vendor, 'openai');
  assert.equal(describeHost({ hostId: 'cursor', hostModel: 'claude-opus-4' }).vendor, 'anthropic');
  withEnv({ AI_TEAM_HOST: 'copilot', AI_TEAM_HOST_MODEL: 'gemini-3-pro' }, () => {
    assert.deepEqual(describeHost(), { id: 'copilot', model: 'gemini-3-pro', vendor: 'google', multiModel: true });
  });
});

test('host: Antigravity runs Gemini and Claude models, so it is multi-model; Fable models are Claude', () => {
  const { describeHost, inferVendorFromModel } = require('../lib/config.cjs');
  assert.deepEqual(describeHost({ hostId: 'antigravity', hostModel: '' }), { id: 'antigravity', model: '', vendor: '', multiModel: true });
  assert.equal(describeHost({ hostId: 'antigravity', hostModel: 'gemini-4-neon-high' }).vendor, 'google');
  assert.equal(describeHost({ hostId: 'antigravity', hostModel: 'claude-sonnet-5.5' }).vendor, 'anthropic');
  assert.equal(describeHost({ hostId: 'gemini', hostModel: '' }).vendor, 'google');
  assert.equal(inferVendorFromModel('claude-fable-5-2'), 'anthropic');
  assert.equal(inferVendorFromModel('Fable 5.2'), 'anthropic');
  assert.equal(describeHost({ hostId: 'agy', hostModel: '' }).multiModel, true);
  assert.equal(inferVendorFromModel('openai/gpt-5.4'), 'openai');
  assert.equal(inferVendorFromModel('OpenAI GPT-OSS 120B'), 'openai');
  assert.equal(inferVendorFromModel('o3-mini'), 'openai');
  assert.equal(inferVendorFromModel('gemini-2.5-pro2'), 'google');
  assert.equal(inferVendorFromModel('deepseek-flash'), 'deepseek');
  assert.equal(inferVendorFromModel('us.openai.gpt-oss-120b-1:0'), 'openai');
  assert.equal(inferVendorFromModel('openai/qwen-3-coder'), 'alibaba');
  // An unrecognized host model does not erase a single-vendor host's vendor
  assert.equal(describeHost({ hostId: 'claude', hostModel: 'auto' }).vendor, 'anthropic');
  assert.equal(describeHost({ hostId: 'antigravity', hostModel: 'auto' }).vendor, '');
});

test('review selection: --model is applied to the alternative reviewer; --provider overrides an unknown host model', () => {
  const { selectCliProvider } = require('../lib/run-cli.cjs');
  const profile = {
    defaultCliProvider: 'claude',
    cliProviders: {
      claude: { kind: 'claude', vendor: 'anthropic' },
      agy: { kind: 'agy', defaultModel: 'gemini-4-neon-high' },
    },
  };
  const pick = (o) => selectCliProvider(profile, { mode: 'review', isInstalled: () => true, ...o });
  // Without --model the Gemini-pinned agy is a real second vendor
  assert.equal(pick({ hostVendor: 'anthropic' }).name, 'agy');
  // With --model claude-*, agy would run Claude: that is a self-review, so it is refused instead of switched
  const sameModel = pick({ hostVendor: 'anthropic', model: 'claude-sonnet-5.5' });
  assert.equal(sameModel.switchedFrom, '');
  assert.match(sameModel.error, /SELF_REVIEW_BLOCKED/);
  // An unrecognized host model plus an explicit --provider follows the error message's own advice
  assert.match(pick({ hostVendor: '', hostModel: 'mystery-1', multiModelHost: true }).error, /pass --provider/);
  assert.equal(pick({ hostVendor: '', hostModel: 'mystery-1', multiModelHost: true, explicitProvider: 'agy' }).error, '');
  // A configured vendor on a multi-model CLI does not hide what --model makes it run
  const pinned = {
    defaultCliProvider: 'claude',
    cliProviders: { claude: { kind: 'claude', vendor: 'anthropic' }, agy: { kind: 'agy', vendor: 'google', defaultModel: 'gemini-4-neon-high' } },
  };
  const viaVendor = selectCliProvider(pinned, { mode: 'review', hostVendor: 'anthropic', model: 'claude-sonnet-5.5', isInstalled: () => true });
  assert.match(viaVendor.error, /SELF_REVIEW_BLOCKED/);
  assert.equal(selectCliProvider(pinned, { mode: 'review', hostVendor: 'anthropic', isInstalled: () => true }).name, 'agy');
  // ...also when `kind` is left out and comes from the provider's name, as it does at run time
  const noKind = { defaultCliProvider: 'claude', cliProviders: { claude: { vendor: 'anthropic' }, agy: { vendor: 'google', defaultModel: 'gemini-4-neon-high' } } };
  assert.match(selectCliProvider(noKind, { mode: 'review', hostVendor: 'anthropic', model: 'claude-sonnet-5.5', isInstalled: () => true }).error, /SELF_REVIEW_BLOCKED/);
  assert.match(selectCliProvider(noKind, { mode: 'review', hostVendor: 'anthropic', model: 'claude-sonnet-5.5', explicitProvider: 'agy', isInstalled: () => true }).error, /SELF_REVIEW_BLOCKED/);
});

test('run-cli review: an Antigravity host must say its model; on Claude it never gets a Claude reviewer', () => {
  const cfgDir = tmpDir('ai-team-agyhost-cfg-');
  const dir = tmpDir('ai-team-agyhost-');
  try {
    writeCliConfig(cfgDir, { fake: { kind: 'claude', command: process.execPath } }, 'fake');
    const cli = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1' };
    delete env.AI_TEAM_HOST_MODEL;
    delete env.AI_TEAM_PROFILE;
    const run = (...args) => spawnSync(process.execPath, [cli, '--host', 'antigravity', 'run-cli', 'review', '--cwd', dir, ...args], { env, encoding: 'utf8' });
    const blind = run();
    assert.equal(blind.status, 2);
    assert.match(blind.stderr, /\[SELF_REVIEW_BLOCKED\].*--host-model/);
    const onClaude = run('--host-model', 'claude-sonnet-5.5');
    assert.equal(onClaude.status, 2);
    assert.match(onClaude.stderr, /\[SELF_REVIEW_BLOCKED\] No reviewer from a vendor other than anthropic/);
    // On Gemini the Claude reviewer is fine: selection passes (and the run fails later only because dir is not a git repo)
    const onGemini = run('--host-model', 'gemini-4-neon-high');
    assert.doesNotMatch(onGemini.stderr, /SELF_REVIEW/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run-cli review: a Copilot host without --host-model is refused before the reviewer starts', () => {
  const cfgDir = tmpDir('ai-team-hostmodel-cfg-');
  const dir = tmpDir('ai-team-hostmodel-');
  try {
    writeCliConfig(cfgDir, { fake: { kind: 'claude', command: process.execPath } }, 'fake');
    const cli = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1' };
    delete env.AI_TEAM_HOST_MODEL;
    delete env.AI_TEAM_PROFILE;
    const run = (...args) => spawnSync(process.execPath, [cli, '--host', 'copilot', 'run-cli', 'review', '--cwd', dir, ...args], { env, encoding: 'utf8' });
    const blind = run();
    assert.equal(blind.status, 2);
    assert.match(blind.stderr, /\[SELF_REVIEW_BLOCKED\].*--host-model/);
    // Once the model is known, Claude reviewing Claude is refused too (the only reviewer is a Claude CLI)
    const same = run('--host-model', 'claude-sonnet-4.5');
    assert.equal(same.status, 2);
    assert.match(same.stderr, /\[SELF_REVIEW_BLOCKED\] No reviewer from a vendor other than anthropic/);
    // A GPT host may use the Claude reviewer: it gets past selection (and fails later only because dir is not a git repo)
    const gpt = run('--host-model', 'gpt-5.4');
    assert.doesNotMatch(gpt.stderr, /SELF_REVIEW/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
    assert.doesNotMatch(agentsSkill, /cli\.cjs" --host /);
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

test('review diff: staged + unstaged edits show as one net diff; works before the first commit', { skip: !hasGit() }, () => {
  const { readGitDiff } = require('../lib/run-cli.cjs');
  const repo = tmpDir('ai-team-netdiff-');
  try {
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...a], { cwd: repo, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'a.js'), 'first\n');
    git('add', 'a.js');
    // Unborn HEAD: the staged file is still reviewed
    assert.match(readGitDiff(repo, '', []), /\+first/);
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(repo, 'a.js'), 'intermediate\n');
    git('add', 'a.js');
    fs.writeFileSync(path.join(repo, 'a.js'), 'final\n');
    fs.writeFileSync(path.join(repo, 'new.js'), 'brand new\n');
    const diff = readGitDiff(repo, '', []);
    assert.match(diff, /-first/);
    assert.match(diff, /\+final/);
    assert.doesNotMatch(diff, /intermediate/);
    assert.match(diff, /\+brand new/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('config: Windows registry variables are found without spawning reg.exe per name', { skip: process.platform !== 'win32' }, () => {
  const { resolveEnvVar } = require('../lib/config.cjs');
  const saved = process.env.ComSpec;
  delete process.env.ComSpec;
  try {
    // ComSpec lives in the machine hive; lookups are case-insensitive like Windows itself
    assert.match(resolveEnvVar('ComSpec'), /cmd\.exe/i);
    assert.equal(resolveEnvVar('comspec'), resolveEnvVar('ComSpec'));
    assert.equal(resolveEnvVar('AI_TEAM_NO_SUCH_VARIABLE_XYZ'), '');
    assert.equal(resolveEnvVar('bad-name'), '');
  } finally {
    process.env.ComSpec = saved;
  }
});

test('run-cli delegate --scope outside a git repository is refused before the worker runs', () => {
  const cfgDir = tmpDir('ai-team-nogit-cfg-');
  const dir = tmpDir('ai-team-nogit-');
  try {
    writeCliConfig(cfgDir, { fake: { kind: 'claude', command: process.execPath } }, 'fake');
    const cli = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
    const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1', GIT_CEILING_DIRECTORIES: path.dirname(dir) };
    const r = spawnSync(process.execPath, [cli, 'run-cli', 'delegate', '--cwd', dir, '--scope', 'src', '--prompt', 'x'], { env, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--scope requires a git repository/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor: reminds about Copilot providers whose pinned model is not verified on this account', () => {
  const cfgDir = tmpDir('ai-team-doctor-copilot-');
  try {
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'p',
        profiles: {
          p: { defaultCliProvider: 'here', cliProviders: { here: { kind: 'claude', command: process.execPath } }, apiProviders: {} },
          work: {
            defaultCliProvider: 'pinned',
            cliProviders: {
              pinned: { kind: 'copilot', command: process.execPath, defaultModel: 'gpt-5' },
              checked: { kind: 'copilot', command: process.execPath, defaultModel: 'gpt-4.1', modelVerified: true },
              auto: { kind: 'copilot', command: process.execPath },
            },
            apiProviders: {},
          },
        },
      })
    );
    const { runDoctor } = require('../lib/doctor.cjs');
    const report = withEnv({ AI_TEAM_CONFIG_DIR: cfgDir }, () => runDoctor({ cwd: cfgDir }));
    const reminders = report.warnings.filter((w) => /pins model/.test(w));
    assert.equal(reminders.length, 1);
    assert.match(reminders[0], /"pinned" \(profile "work"\) pins model "gpt-5"/);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('run-cli: a model the account does not offer is reported as [MODEL_UNAVAILABLE]', () => {
  const { classifyWorkerResult } = require('../lib/run-cli.cjs');
  const r = classifyWorkerResult({ status: 1, stdout: '', stderr: 'Execution failed: Model "gpt-5" is not available.' }, 'copilot-reviewer');
  assert.equal(r.exitCode, 1);
  assert.match(r.errorMsg, /\[MODEL_UNAVAILABLE\] Model "gpt-5".*"copilot-reviewer"/);
  // a successful run that merely mentions the phrase is untouched
  assert.equal(classifyWorkerResult({ status: 0, stdout: 'Model "x" is not available here', stderr: '' }, 'p').errorMsg, null);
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
