'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  findCommand,
  resolveSpawnTarget,
  loadConfig,
  getActiveProfile,
  getHostId,
  getHostVendor,
  getProviderVendor,
} = require('./config.cjs');
const { checkProviderPolicy, findNestedPolicyFiles } = require('./policy.cjs');

const EXCLUDE_DIFF_SPECS = [
  ':(exclude)*package-lock.json',
  ':(exclude)*pnpm-lock.yaml',
  ':(exclude)*yarn.lock',
  ':(exclude)*.lock',
  ':(exclude)*.min.js',
  ':(exclude)*.min.css',
  ':(exclude)*.map',
  ':(exclude).ai/*',
  ':(exclude).ai',
];

const LARGE_PROMPT_THRESHOLD = 8192;
// ~60k tokens. Larger diffs blow the reviewer's context (and the bill); narrow with --path or --ref.
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const DEFAULT_TIMEOUTS_MS = { review: 300000, ask: 300000, delegate: 600000 };

function isQuotaError(text) {
  return /\b(429\b[^\n]*(too many|rate[_ -]?limit)|rate[_ -]?limit|usage[_ -]?limit|quota[_ -]?exceeded|insufficient[_ ]?balance|hit your limit|out of extra usage)\b/i.test(
    text || ''
  );
}

function buildCliEnv(kind) {
  const env = { ...process.env };
  if (kind === 'claude' && process.platform === 'win32' && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'D:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        env.CLAUDE_CODE_GIT_BASH_PATH = c;
        break;
      }
    }
  }
  return env;
}

function parseCliArgs(argv) {
  const mode = argv[0] || 'status';
  const opts = {
    provider: '',
    profile: '',
    cwd: process.cwd(),
    ref: '',
    focus: '',
    prompt: '',
    promptFile: '',
    out: '',
    model: '',
    maxTurns: '',
    paths: [],
    timeoutMs: 0,
    maxDiffBytes: null,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (arg === '--focus' && argv[i + 1]) opts.focus = argv[++i];
    else if (arg === '--prompt' && argv[i + 1] !== undefined) opts.prompt = argv[++i];
    else if (arg === '--prompt-file' && argv[i + 1]) opts.promptFile = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--max-turns' && argv[i + 1]) opts.maxTurns = argv[++i];
    else if (arg === '--path' && argv[i + 1]) opts.paths.push(argv[++i]);
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = parseInt(argv[++i], 10) || 0;
    else if (arg === '--max-diff-bytes' && argv[i + 1]) {
      const n = parseInt(argv[++i], 10);
      opts.maxDiffBytes = Number.isFinite(n) && n >= 0 ? n : null;
    }
  }

  const resolvedCwd = path.resolve(opts.cwd);
  opts.cwd = resolvedCwd;
  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(path.resolve(resolvedCwd, opts.promptFile), 'utf8');
  }
  return { mode, opts };
}

function spawnWorker(bin, args, { cwd, input, env, timeoutMs = 300000 }) {
  const target = resolveSpawnTarget(bin, args);
  return spawnSync(target.file, target.args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function finishResult(res, cwd, outPath, providerName) {
  if (res.error) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.error.code === 'ETIMEDOUT') {
      process.stderr.write(
        `[TIMEOUT] CLI provider "${providerName}" timed out. Raise it with --timeout-ms <ms> ` +
          'or `timeoutMs` in the provider config, or split the task.\n'
      );
      return 124;
    }
    process.stderr.write(`ERROR: Failed to execute "${providerName}": ${res.error.message}\n`);
    return 1;
  }

  if (outPath && res.stdout) {
    const abs = path.resolve(cwd, outPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, res.stdout, 'utf8');
    console.log(`Wrote output to ${abs}`);
  } else if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) process.stderr.write(res.stderr);

  if (res.status === 0 && /^\s*CANNOT_READ_(?:DIFF|TASK)\b/m.test(res.stdout || '')) {
    process.stderr.write(`\nERROR: CLI provider "${providerName}" reported it could not read the staged file.\n`);
    return 1;
  }

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0 && isQuotaError(combined)) {
    process.stderr.write(`\n[QUOTA_EXCEEDED] CLI provider "${providerName}" hit a rate/usage limit.\n`);
    return 42;
  }
  return res.status ?? 1;
}

function ensureGitExclude(cwd, entry) {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!gitDir) return;
    const excludePath = path.resolve(cwd, gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(entry)) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}${entry}\n`, 'utf8');
    }
  } catch (_) {}
}

/**
 * Safely stage a temporary file under `cwd/.ai/` using `lstatSync` (no symlink traversal),
 * exclusive create (`wx`), `0o600` permissions, and `.git/info/exclude` protection.
 */
function stageTempFile(cwd, prefix, ext, content) {
  const aiDir = path.join(cwd, '.ai');
  const st = fs.lstatSync(aiDir, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || st.isSymbolicLink())) {
    throw new Error(`${aiDir} exists and is not a regular directory`);
  }
  if (!st) {
    fs.mkdirSync(aiDir, { mode: 0o700 });
  }
  ensureGitExclude(cwd, '.ai/');
  const fileName = `${prefix}-${process.pid}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const fullPath = path.join(aiDir, fileName);
  fs.writeFileSync(fullPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  const relPath = path.relative(cwd, fullPath).replace(/\\/g, '/');

  const cleanup = () => {
    try {
      fs.rmSync(fullPath, { force: true });
    } catch (_) {}
  };
  return { fullPath, relPath, cleanup };
}

function buildUntrackedDiff(cwd, paths) {
  const pathArgs = ['--', ...(paths.length ? paths : ['.']), ...EXCLUDE_DIFF_SPECS];
  let files = [];
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', ...pathArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (_) {
    return '';
  }

  const chunks = [];
  for (const rel of files) {
    const abs = path.join(cwd, rel);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue; // skip binary files
      const lines = buf.toString('utf8').split(/\r?\n/);
      chunks.push(
        `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` +
          lines.map((l) => `+${l}`).join('\n')
      );
    } catch (_) {}
  }
  return chunks.join('\n');
}

function readGitDiff(cwd, ref, paths) {
  const pathArgs = ['--', ...(paths.length ? paths : ['.']), ...EXCLUDE_DIFF_SPECS];
  if (ref) {
    return execFileSync('git', ['diff', ref, ...pathArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  const unstaged = execFileSync('git', ['diff', ...pathArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const staged = execFileSync('git', ['diff', '--cached', ...pathArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const untracked = buildUntrackedDiff(cwd, paths);
  return [staged, unstaged, untracked].filter(Boolean).join('\n');
}

function buildProviderCommand(kind, mode, { prompt, model, maxTurns, providerCfg = {} }) {
  // For `status`, only pass `--model` when explicitly requested (avoid burning premium requests on health checks)
  const effectiveModel = mode === 'status' ? (model || '') : (model || providerCfg.defaultModel || '');

  if (kind === 'claude') {
    if (mode === 'status') {
      const args = ['-p', 'Reply with exactly one word: READY', '--output-format', 'text'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'review') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'plan',
        '--max-turns', String(maxTurns || providerCfg.defaultReviewMaxTurns || 6),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'ask') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'plan',
        '--max-turns', String(maxTurns || providerCfg.defaultAskMaxTurns || 6),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'delegate') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'acceptEdits',
        '--max-turns', String(maxTurns || providerCfg.defaultDelegateMaxTurns || 15),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
  }

  if (kind === 'codex') {
    if (mode === 'status') {
      const args = ['exec', '-s', 'read-only'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: 'Reply with exactly one word: READY\n' };
    }
    if (mode === 'review' || mode === 'ask') {
      const args = ['exec', '-s', 'read-only'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: prompt };
    }
    if (mode === 'delegate') {
      const args = ['exec', '-s', 'workspace-write'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: prompt };
    }
  }

  if (kind === 'copilot') {
    if (mode === 'status') {
      const args = ['-p', 'Reply with exactly one word: READY'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'review' || mode === 'ask') {
      const args = ['-p', prompt, '--deny-tool', 'write', '--deny-tool', 'shell'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'delegate') {
      // Non-interactive `copilot -p` denies writes by default unless explicitly allowed
      const args = ['-p', prompt, '--allow-tool', 'write', '--deny-tool', 'shell'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
  }

  throw new Error(`Unsupported CLI kind "${kind}" or mode "${mode}". Supported kinds: claude, codex, copilot.`);
}

/**
 * Pick the CLI provider for a mode. For `review`, enforce "never self-review": when the host's vendor is
 * known (installed skills pass `--host <id>`, or AI_TEAM_HOST is set) and the default reviewer is the same
 * vendor, switch to the first configured provider from a different vendor. An explicit `--provider` is
 * respected but produces a warning.
 */
function selectCliProvider(profile, { mode, explicitProvider, model, hostVendor }) {
  const providers = profile.cliProviders || {};
  const defaultName = profile.defaultCliProvider || 'claude';
  const name = explicitProvider || defaultName;
  const result = { name, warning: '', switchedFrom: '' };
  if (mode !== 'review' || !hostVendor || !providers[name]) return result;

  const vendor = getProviderVendor(providers[name], model);
  if (vendor !== hostVendor) return result;

  if (!explicitProvider) {
    const alt = Object.keys(providers).find((n) => {
      const v = getProviderVendor(providers[n]);
      return n !== name && v && v !== hostVendor;
    });
    if (alt) {
      result.name = alt;
      result.switchedFrom = name;
      return result;
    }
  }
  result.warning =
    `[SELF_REVIEW_WARNING] Reviewer "${name}" is the same vendor (${vendor}) as the host agent. ` +
    'Configure a cliProvider from another vendor (e.g. codex / copilot with a non-' +
    `${vendor} model) for a real second opinion.`;
  return result;
}

function runCliMain(argv) {
  const { mode, opts } = parseCliArgs(argv);
  const { config } = loadConfig();
  const { name: profileName, profile } = getActiveProfile(config, opts.profile);
  const hostVendor = getHostVendor(getHostId());
  const selection = selectCliProvider(profile, {
    mode,
    explicitProvider: opts.provider,
    model: opts.model,
    hostVendor,
  });
  const providerName = selection.name;
  const providerCfg = profile.cliProviders?.[providerName];
  if (selection.switchedFrom) {
    process.stderr.write(
      `[CROSS_VENDOR] Host is ${hostVendor}; using reviewer "${providerName}" instead of "${selection.switchedFrom}" (never self-review).\n`
    );
  }
  if (selection.warning) process.stderr.write(`${selection.warning}\n`);

  if (!providerCfg) {
    console.error(
      `ERROR: CLI provider "${providerName}" is not configured in profile "${profileName}". ` +
        `Available: ${Object.keys(profile.cliProviders || {}).join(', ') || '(none)'}`
    );
    return 2;
  }

  const cwd = opts.cwd;

  // Enforce project-level compliance policy BEFORE any CLI spawn (including status).
  // The CLI agent can read the whole tree under `cwd`, so policies in its subfolders apply too,
  // as do policies around every `--path` passed to `review`.
  const check = checkProviderPolicy({
    cwd,
    extraPaths: [
      ...(opts.promptFile ? [opts.promptFile] : []),
      ...opts.paths,
      ...findNestedPolicyFiles(cwd, { warn: (m) => process.stderr.write(`${m}\n`) }),
    ],
    providerName,
    providerConfig: providerCfg,
    providerType: 'cli',
  });
  if (!check.allowed) {
    console.error(`[POLICY_BLOCKED] ${check.reason}`);
    return 43;
  }

  const bin = findCommand(providerCfg.command || providerName);
  if (!bin) {
    console.error(`ERROR: CLI executable "${providerCfg.command || providerName}" not found in PATH.`);
    return 2;
  }

  const kind = providerCfg.kind || providerName;
  const env = buildCliEnv(kind);

  if (mode === 'status') {
    const ver = spawnWorker(bin, ['--version'], { cwd, env, timeoutMs: 15000 });
    console.log('Profile:', profileName);
    console.log('CLI Provider:', providerName, `(${kind})`);
    console.log('Binary:', bin);
    console.log('Version:', (ver.stdout || ver.stderr || '').trim());
    const cmdSpec = buildProviderCommand(kind, 'status', { providerCfg });
    const probe = spawnWorker(bin, cmdSpec.args, { cwd, env, input: cmdSpec.stdin, timeoutMs: 45000 });
    if (!probe.error && probe.status === 0 && /READY/i.test(probe.stdout || '')) {
      console.log('Auth status: OK (authenticated and ready)');
      return 0;
    }
    console.log(`Auth status: NOT READY (exit ${probe.status ?? 'error'})`);
    if (probe.error) console.log('ERROR:', probe.error.message);
    if (probe.stdout) console.log('STDOUT:', probe.stdout.trim());
    if (probe.stderr) console.log('STDERR:', probe.stderr.trim());
    return isQuotaError(`${probe.stdout}\n${probe.stderr}`) ? 42 : 1;
  }

  if (mode === 'review') {
    let diff = '';
    try {
      diff = readGitDiff(cwd, opts.ref, opts.paths);
    } catch (e) {
      console.error(`ERROR: Failed to read git diff in ${cwd}: ${e.message}`);
      return 1;
    }
    if (!diff.trim()) {
      console.log('No git diff changes found to review in ' + cwd);
      return 0;
    }
    const maxDiffBytes = opts.maxDiffBytes ?? providerCfg.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
    const diffBytes = Buffer.byteLength(diff, 'utf8');
    if (maxDiffBytes > 0 && diffBytes > maxDiffBytes) {
      console.error(
        `ERROR: Diff is ${Math.round(diffBytes / 1024)} KB, above the ${Math.round(maxDiffBytes / 1024)} KB limit. ` +
          'Narrow it with --path <dir> (repeatable) or --ref, or raise the limit with --max-diff-bytes <n> (0 = unlimited).'
      );
      return 2;
    }
    const reviewPrompt = [
      'You are performing a strict second-opinion code review for a peer coding agent.',
      'Focus ONLY on real bugs, logic errors, edge cases, race conditions, security vulnerabilities, or regressions.',
      'Skip trivial style nits. For each finding, cite the file/line, explain the concrete failure scenario, and suggest a minimal fix.',
      opts.focus ? `Additional focus: ${opts.focus}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    let staged = null;
    try {
      let promptForKind = reviewPrompt;
      if (kind === 'codex') {
        promptForKind = `${reviewPrompt}\n\n--- GIT DIFF ---\n${diff}`;
      } else if (kind === 'copilot') {
        staged = stageTempFile(cwd, 'review-diff', '.patch', diff);
        process.once('SIGINT', staged.cleanup);
        promptForKind =
          `${reviewPrompt}\n\nRead the git diff from "${staged.relPath}" and review it thoroughly. ` +
          'Do not modify any files. If you cannot read that file, reply with CANNOT_READ_DIFF on the first line.';
      }

      const cmdSpec = buildProviderCommand(kind, 'review', {
        prompt: promptForKind,
        model: opts.model,
        maxTurns: opts.maxTurns,
        providerCfg,
      });
      const res = spawnWorker(bin, cmdSpec.args, {
        cwd,
        env,
        input: kind === 'claude' ? diff : cmdSpec.stdin,
        timeoutMs: opts.timeoutMs || providerCfg.timeoutMs || DEFAULT_TIMEOUTS_MS.review,
      });
      return finishResult(res, cwd, opts.out, providerName);
    } catch (e) {
      console.error(`ERROR: Review failed for "${providerName}": ${e.message}`);
      return 1;
    } finally {
      if (staged) {
        process.removeListener('SIGINT', staged.cleanup);
        staged.cleanup();
      }
    }
  }

  if (mode === 'ask' || mode === 'delegate') {
    if (!opts.prompt) {
      console.error(`ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
      return 2;
    }
    let staged = null;
    try {
      let effectivePrompt = opts.prompt;
      // Avoid Windows 32K argv limit for large prompts on argv-based CLIs (claude / copilot)
      if (kind !== 'codex' && effectivePrompt.length > LARGE_PROMPT_THRESHOLD) {
        staged = stageTempFile(cwd, 'task-prompt', '.txt', effectivePrompt);
        process.once('SIGINT', staged.cleanup);
        effectivePrompt =
          `Read the full task instructions from "${staged.relPath}" and follow them strictly. ` +
          'If you cannot read that file, reply with CANNOT_READ_TASK on the first line.';
      }

      const cmdSpec = buildProviderCommand(kind, mode, {
        prompt: effectivePrompt,
        model: opts.model,
        maxTurns: opts.maxTurns,
        providerCfg,
      });
      const res = spawnWorker(bin, cmdSpec.args, {
        cwd,
        env,
        input: cmdSpec.stdin,
        timeoutMs: opts.timeoutMs || providerCfg.timeoutMs || DEFAULT_TIMEOUTS_MS[mode],
      });
      return finishResult(res, cwd, opts.out, providerName);
    } catch (e) {
      console.error(`ERROR: ${mode} failed for "${providerName}": ${e.message}`);
      return 1;
    } finally {
      if (staged) {
        process.removeListener('SIGINT', staged.cleanup);
        staged.cleanup();
      }
    }
  }

  console.error(`Unknown mode: ${mode}. Expected: status | review | ask | delegate`);
  return 2;
}

module.exports = {
  EXCLUDE_DIFF_SPECS,
  DEFAULT_MAX_DIFF_BYTES,
  selectCliProvider,
  isQuotaError,
  buildProviderCommand,
  stageTempFile,
  parseCliArgs,
  runCliMain,
};
