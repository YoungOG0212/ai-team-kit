'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildDefaultConfig, getActiveProfile } = require('../lib/config.cjs');
const { isLocalUrl, checkProviderPolicy } = require('../lib/policy.cjs');
const { isQuotaError, buildProviderCommand, stageTempFile, EXCLUDE_DIFF_SPECS } = require('../lib/run-cli.cjs');
const {
  stripOuterCodeFences,
  isApiQuotaError,
  isOpenAIReasoningModel,
  resolveBatchTargets,
  runApiMain,
} = require('../lib/run-api.cjs');
const { detectTargets, installKit } = require('../lib/installer.cjs');

test('policy: blocks blockedProviders, unlisted providers, --base-url override, and cross-dir --file bypass', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-policy-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-outside-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'));
    fs.mkdirSync(path.join(tmp, 'src', 'nested'), { recursive: true });
    // Include UTF-8 BOM to verify Windows PS 5.1 BOM handling
    fs.writeFileSync(
      path.join(tmp, '.ai-team.json'),
      '\uFEFF' +
        JSON.stringify({
          allowExternalApi: false,
          blockedProviders: ['deepseek'],
          allowedProviders: ['company-proxy', 'ollama'],
          allowedHosts: ['llm-proxy.internal.example', '127.0.0.1:11434'],
        }),
      'utf8'
    );

    const nested = path.join(tmp, 'src', 'nested');
    const secretFile = path.join(nested, 'secret.ts');
    fs.writeFileSync(secretFile, 'export const secret = 1;', 'utf8');

    // Direct block
    const blocked = checkProviderPolicy({
      cwd: nested,
      providerName: 'deepseek',
      providerConfig: { baseUrl: 'https://api.deepseek.com', external: true },
    });
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason, /blockedProviders/);

    // Bypass attempt #1: --base-url override while policy is active
    const baseUrlBypass = checkProviderPolicy({
      cwd: nested,
      providerName: 'company-proxy',
      providerConfig: { baseUrl: 'https://llm-proxy.internal.example/v1', external: false },
      effectiveBaseUrl: 'https://api.deepseek.com',
      baseUrlOverridden: true,
    });
    assert.equal(baseUrlBypass.allowed, false);
    assert.match(baseUrlBypass.reason, /--base-url/);

    // Bypass attempt #2: --cwd outside repo, --file inside company repo
    const crossDirBypass = checkProviderPolicy({
      cwd: outside,
      extraPaths: [secretFile],
      providerName: 'deepseek',
      providerConfig: { baseUrl: 'https://api.deepseek.com', external: true },
    });
    assert.equal(crossDirBypass.allowed, false);
    assert.match(crossDirBypass.reason, /blockedProviders/);

    // Allowed internal host in allowedHosts
    const allowedProxy = checkProviderPolicy({
      cwd: nested,
      providerName: 'company-proxy',
      providerConfig: { baseUrl: 'https://llm-proxy.internal.example/v1', external: false },
    });
    assert.equal(allowedProxy.allowed, true);

    // Non-local URL cannot be laundered with external:false if not in allowedHosts
    const laundered = checkProviderPolicy({
      cwd: nested,
      providerName: 'company-proxy',
      providerConfig: { baseUrl: 'https://evil.example/v1', external: false },
    });
    assert.equal(laundered.allowed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('policy: malformed .ai-team.json fails closed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-badjson-'));
  try {
    fs.writeFileSync(path.join(tmp, '.ai-team.json'), '{ invalid json', 'utf8');
    const res = checkProviderPolicy({
      cwd: tmp,
      providerName: 'deepseek',
      providerConfig: { baseUrl: 'https://api.deepseek.com', external: true },
    });
    assert.equal(res.allowed, false);
    assert.match(res.reason, /fail-closed/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy: run-api status is also blocked with exit 43 when policy denies provider', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-status-block-'));
  try {
    fs.writeFileSync(
      path.join(tmp, '.ai-team.json'),
      JSON.stringify({ blockedProviders: ['deepseek'] }),
      'utf8'
    );
    const code = await runApiMain(['status', '--cwd', tmp, '--provider', 'deepseek']);
    assert.equal(code, 43);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy: isLocalUrl handles IPv6 [::1] and 127.0.0.0/8, rejects .local mDNS', () => {
  assert.equal(isLocalUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalUrl('http://127.0.0.2:8000/v1'), true);
  assert.equal(isLocalUrl('http://localhost:8080/v1'), true);
  assert.equal(isLocalUrl('http://[::1]:11434/v1'), true);
  assert.equal(isLocalUrl('http://nas.local:11434/v1'), false);
  assert.equal(isLocalUrl('https://api.deepseek.com'), false);
});

test('config: getActiveProfile resolves default, work, work-copilot and throws on unknown profile', () => {
  const cfg = buildDefaultConfig();
  assert.equal(getActiveProfile(cfg).name, 'personal');
  assert.equal(getActiveProfile(cfg, 'work').name, 'work');
  const copilotProf = getActiveProfile(cfg, 'work-copilot');
  assert.equal(copilotProf.name, 'work-copilot');
  assert.equal(copilotProf.profile.cliProviders['copilot-reviewer'].kind, 'copilot');
  assert.throws(() => getActiveProfile(cfg, 'nonexistent'), /Unknown profile/);
});

function hasFlagPair(args, flag, value) {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

test('run-cli: buildProviderCommand supports copilot status/review/ask/delegate with strict flag pairs', () => {
  // status should NOT pass providerCfg.defaultModel (avoid burning premium requests)
  const st = buildProviderCommand('copilot', 'status', {
    providerCfg: { defaultModel: 'gpt-5' },
  });
  assert.equal(st.args.includes('--model'), false);

  // review & ask deny both write and shell
  const rev = buildProviderCommand('copilot', 'review', {
    prompt: 'Review patch',
    providerCfg: { defaultModel: 'gpt-5' },
  });
  assert.equal(hasFlagPair(rev.args, '--deny-tool', 'write'), true);
  assert.equal(hasFlagPair(rev.args, '--deny-tool', 'shell'), true);
  assert.equal(hasFlagPair(rev.args, '--model', 'gpt-5'), true);

  const ask = buildProviderCommand('copilot', 'ask', {
    prompt: 'Explain architecture',
    providerCfg: { defaultModel: 'gpt-4.1' },
  });
  assert.equal(hasFlagPair(ask.args, '--deny-tool', 'write'), true);
  assert.equal(hasFlagPair(ask.args, '--deny-tool', 'shell'), true);

  // delegate must explicitly allow write and deny shell
  const del = buildProviderCommand('copilot', 'delegate', {
    prompt: 'Implement button',
    model: 'claude-sonnet-4.5',
    providerCfg: { defaultModel: 'gpt-4.1' },
  });
  assert.equal(hasFlagPair(del.args, '--allow-tool', 'write'), true);
  assert.equal(hasFlagPair(del.args, '--deny-tool', 'shell'), true);
  assert.equal(hasFlagPair(del.args, '--model', 'claude-sonnet-4.5'), true);
});

test('run-cli: stageTempFile safely writes, rejects non-directory .ai, and cleans up', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-stage-'));
  try {
    const staged = stageTempFile(tmp, 'review-diff', '.patch', '+const a = 1;\n');
    assert.equal(fs.existsSync(staged.fullPath), true);
    assert.match(staged.relPath, /^\.ai\/review-diff-/);
    staged.cleanup();
    assert.equal(fs.existsSync(staged.fullPath), false);

    // Non-directory `.ai` file must throw instead of silently proceeding
    const tmpBad = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-stage-bad-'));
    try {
      fs.writeFileSync(path.join(tmpBad, '.ai'), 'not a dir', 'utf8');
      assert.throws(() => stageTempFile(tmpBad, 'review-diff', '.patch', 'x'), /not a regular directory/);
    } finally {
      fs.rmSync(tmpBad, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('helpers: quota detection, reasoning models, fence extraction, lockfile globs, batch paths', () => {
  assert.equal(isQuotaError('Error 429: rate limit exceeded'), true);
  assert.equal(isQuotaError('You have hit your limit for Claude'), true);
  assert.equal(isQuotaError('Error 529 overloaded'), false);
  assert.equal(isQuotaError('Line 429: SyntaxError'), false);

  assert.equal(isApiQuotaError(402, 'Insufficient Balance'), true);
  assert.equal(isApiQuotaError(429, 'Too many requests'), true);
  assert.equal(isApiQuotaError(500, 'Internal Server Error'), false);

  assert.equal(isOpenAIReasoningModel('o3-mini'), true);
  assert.equal(isOpenAIReasoningModel('o4-mini'), true);
  assert.equal(isOpenAIReasoningModel('gpt-5'), true);
  assert.equal(isOpenAIReasoningModel('gpt-5.6-sol'), true);
  assert.equal(isOpenAIReasoningModel('gpt-6-luna'), true);
  assert.equal(isOpenAIReasoningModel('gpt-6.2-sol'), true);
  assert.equal(isOpenAIReasoningModel('gpt-4o-mini'), false);
  assert.equal(isOpenAIReasoningModel('gpt-4.1'), false);
  assert.equal(isOpenAIReasoningModel('gpt-35-turbo'), false);
  assert.equal(isOpenAIReasoningModel('gpt-35-turbo-16k'), false);
  assert.equal(isOpenAIReasoningModel('gpt-10'), true);
  assert.equal(isOpenAIReasoningModel('deepseek-reasoner'), false);

  assert.equal(stripOuterCodeFences('```ts\nconst x = 1;\n```'), 'const x = 1;');
  assert.equal(stripOuterCodeFences('Here is the file:\n```ts\nconst x = 1;\n```\nDone!'), 'const x = 1;');
  assert.ok(EXCLUDE_DIFF_SPECS.includes(':(exclude)*package-lock.json'));

  // Batch output preserves relative directory structure so same basenames do not collide
  const cwd = path.resolve(os.tmpdir(), 'fake-proj');
  const targets = resolveBatchTargets(cwd, ['src/a/index.ts', 'src/b/index.ts'], {
    inPlace: false,
    outDir: 'tests',
    outSuffix: '.test.ts',
  });
  assert.notEqual(targets[0].targetPath, targets[1].targetPath);
  assert.match(targets[0].targetPath, /tests[/\\]src[/\\]a[/\\]index\.test\.ts$/);
  assert.match(targets[1].targetPath, /tests[/\\]src[/\\]b[/\\]index\.test\.ts$/);
});

test('installer: copies stable runtime dir, substitutes CLI path, and rejects unknown targets', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-home-'));
  try {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });

    const detected = detectTargets(fakeHome).map((t) => t.id);
    assert.ok(detected.includes('agents'));
    assert.ok(detected.includes('claude'));
    assert.ok(detected.includes('cursor'));
    assert.throws(() => detectTargets(fakeHome, ['nonexistent-agent']), /Unknown target/);

    const res = installKit({ homeDir: fakeHome, initConfig: false });
    assert.ok(fs.existsSync(path.join(res.runtimeDir, 'bin', 'cli.cjs')));
    assert.ok(fs.existsSync(path.join(res.runtimeDir, 'lib', 'policy.cjs')));

    const installedSkill = fs.readFileSync(
      path.join(fakeHome, '.claude', 'skills', 'ai-team', 'SKILL.md'),
      'utf8'
    );
    assert.equal(installedSkill.includes('{{AI_TEAM_CLI}}'), false);
    assert.match(installedSkill, /runtime\/bin\/cli\.cjs/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

// Self-guard: assumes tests/kit.test.cjs remains registered in package.json scripts.test.
test('meta: every tests/*.test.* file is registered in package.json scripts.test', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  const listed = new Set(String(pkg.scripts?.test || '').trim().split(/\s+/));
  const testFiles = fs
    .readdirSync(__dirname)
    .filter((name) => /\.test\.[cm]?js$/.test(name))
    .sort();
  assert.ok(testFiles.length > 0);
  for (const file of testFiles) {
    assert.ok(
      listed.has(`tests/${file}`),
      `tests/${file} is missing from package.json scripts.test — CI will skip it`
    );
  }
});
