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
  describeHost,
  getProviderVendor,
} = require('./config.cjs');
const { checkProviderPolicy, findNestedPolicyFiles } = require('./policy.cjs');
const { note } = require('./runlog.cjs');
const { canResume, newSessionId, recordSession, findSession, samePath } = require('./sessions.cjs');
const {
  locateGit,
  snapshotGitChanges,
  normalizeScopes,
  auditDelegation,
} = require('./scope.cjs');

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
    scopes: [],
    revertOutOfScope: false,
    json: false,
    timeoutMs: 0,
    maxDiffBytes: null,
    resume: '',
    cwdGiven: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
      opts.cwdGiven = true;
    } else if (arg === '--resume' && argv[i + 1]) opts.resume = argv[++i];
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (arg === '--focus' && argv[i + 1]) opts.focus = argv[++i];
    else if (arg === '--prompt' && argv[i + 1] !== undefined) opts.prompt = argv[++i];
    else if (arg === '--prompt-file' && argv[i + 1]) opts.promptFile = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--max-turns' && argv[i + 1]) opts.maxTurns = argv[++i];
    else if (arg === '--path' && argv[i + 1]) opts.paths.push(argv[++i]);
    else if (arg === '--scope' && argv[i + 1]) opts.scopes.push(argv[++i]);
    else if (arg === '--revert-out-of-scope') opts.revertOutOfScope = true;
    else if (arg === '--no-subagents') opts.noSubagents = true;
    else if (arg === '--allow-self-review') opts.allowSelfReview = true;
    else if (arg === '--host-model' && argv[i + 1]) opts.hostModel = argv[++i];
    else if (arg === '--json') opts.json = true;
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

function classifyWorkerResult(res, providerName) {
  let exitCode = res.status ?? 1;
  let errorMsg = null;

  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      exitCode = 124;
      errorMsg = `[TIMEOUT] CLI provider "${providerName}" timed out. Raise it with --timeout-ms <ms> or \`timeoutMs\` in the provider config, or split the task.`;
    } else {
      exitCode = 1;
      errorMsg = `Failed to execute "${providerName}": ${res.error.message}`;
    }
    return { exitCode, errorMsg };
  }

  if (res.status === null) {
    // Killed by a signal (OOM killer, SIGTERM, ...): spawnSync sets no error, so say what happened.
    exitCode = 1;
    errorMsg = `CLI provider "${providerName}" was stopped by ${res.signal || 'a signal'} before it finished.`;
  } else if (res.status === 0 && /^\s*CANNOT_READ_(?:DIFF|TASK)\b/m.test(res.stdout || '')) {
    exitCode = 1;
    errorMsg = `CLI provider "${providerName}" reported it could not read the staged file.`;
  } else {
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const unavailable = res.status !== 0 && combined.match(/Model "([^"]+)" is not available/i);
    if (res.status !== 0 && isQuotaError(combined)) {
      exitCode = 42;
      errorMsg = `[QUOTA_EXCEEDED] CLI provider "${providerName}" hit a rate/usage limit.`;
    } else if (unavailable) {
      errorMsg =
        `[MODEL_UNAVAILABLE] Model "${unavailable[1]}" is not offered to this account by CLI provider "${providerName}". ` +
        'Change its `defaultModel` in config.json (or pass --model).';
    }
  }
  return { exitCode, errorMsg };
}

function applyScopeResult(exitCode, errorMsg, meta) {
  // A scope problem is always reported. It sets exit 44 only when the worker itself succeeded;
  // otherwise the worker's own exit code (1/42/124) is kept and the scope lines are printed alongside it.
  let scopeMsg = null;
  if (meta.scopeAuditError) {
    scopeMsg = `[SCOPE_VIOLATION] Post-run scope audit failed (fail-closed): ${meta.scopeAuditError}`;
  } else if (meta.outOfScope && meta.outOfScope.length > 0) {
    scopeMsg = `[SCOPE_VIOLATION] Out-of-scope file modifications: ${meta.outOfScope.join(', ')}`;
  }
  if (meta.outOfScope) note({ outOfScope: meta.outOfScope.length });
  if (scopeMsg && exitCode === 0) {
    return { exitCode: 44, errorMsg: scopeMsg, scopeMsg: null };
  }
  return { exitCode, errorMsg, scopeMsg };
}

function writeScopeReport(scopeMsg, meta) {
  if (scopeMsg) process.stderr.write(`${scopeMsg}\n`);
  if (meta.reverted && meta.reverted.length) {
    process.stderr.write(`[SCOPE_REVERTED] Reverted out-of-scope files: ${meta.reverted.join(', ')}\n`);
  }
  for (const s of meta.revertSkipped || []) {
    process.stderr.write(`[SCOPE_WARN] Could not revert ${s.path}: ${s.reason}\n`);
  }
}

function finishResult(res, cwd, outPath, providerName, { json = false, meta = {} } = {}) {
  const base = classifyWorkerResult(res, providerName);
  const { exitCode, errorMsg, scopeMsg } = applyScopeResult(base.exitCode, base.errorMsg, meta);
  // Only a fully successful run (including scope audit) writes --out: a failed run keeps any earlier good file.
  let writtenPath = null;
  if (!res.error && outPath && res.stdout && exitCode === 0 && !errorMsg) {
    writtenPath = path.resolve(cwd, outPath);
    fs.mkdirSync(path.dirname(writtenPath), { recursive: true });
    fs.writeFileSync(writtenPath, res.stdout, 'utf8');
  }

  if (json) {
    console.log(
      JSON.stringify({
        ok: exitCode === 0,
        exitCode,
        mode: meta.mode || null,
        provider: providerName,
        kind: meta.kind || null,
        model: meta.model || null,
        durationMs: meta.durationMs ?? null,
        outFile: writtenPath,
        output: res.stdout || '',
        stderr: res.stderr || '',
        ...(meta.touchedFiles !== undefined ? { touchedFiles: meta.touchedFiles } : {}),
        ...(meta.outOfScope !== undefined ? { outOfScope: meta.outOfScope } : {}),
        ...(meta.reverted !== undefined ? { reverted: meta.reverted } : {}),
        ...(meta.revertSkipped !== undefined ? { revertSkipped: meta.revertSkipped } : {}),
        ...(scopeMsg ? { scopeError: scopeMsg } : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId, resumed: Boolean(meta.resumed) } : {}),
        error: errorMsg,
      })
    );
    return exitCode;
  }

  if (res.error) {
    if (res.stdout) process.stdout.write(res.stdout);
    process.stderr.write(`${errorMsg}\n`);
    writeScopeReport(scopeMsg, meta);
    return exitCode;
  }

  if (writtenPath) {
    console.log(`Wrote output to ${writtenPath}`);
  } else if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) process.stderr.write(res.stderr);
  writeScopeReport(scopeMsg, meta);
  if (meta.sessionId) {
    process.stderr.write(
      `[SESSION] ${meta.sessionId} (follow up with: run-cli ask --resume ${meta.sessionId} --prompt "...")\n`
    );
  }
  if (errorMsg) {
    process.stderr.write(`\n${errorMsg}\n`);
  }
  return exitCode;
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
  const gitDiff = (args) =>
    execFileSync('git', ['diff', ...args, ...pathArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  // Staged + unstaged as one net diff against HEAD: a file staged and then edited again shows only its
  // current state, not an intermediate version the reviewer would otherwise also read.
  let tracked;
  try {
    tracked = gitDiff(['HEAD']);
  } catch (_) {
    // No commit yet (git's message may be localized, so do not parse it): everything tracked is staged.
    // Any other git failure fails here again and is reported.
    tracked = gitDiff(['--cached']);
  }
  const untracked = buildUntrackedDiff(cwd, paths);
  return [tracked, untracked].filter(Boolean).join('\n');
}

function buildProviderCommand(kind, mode, { prompt, model, maxTurns, providerCfg = {}, noSubagents = false, session = null }) {
  // For `status`, only pass `--model` when explicitly requested (avoid burning premium requests on health checks)
  const effectiveModel = mode === 'status' ? (model || '') : (model || providerCfg.defaultModel || '');
  const spec = buildProviderCommandInner(kind, mode, { prompt, maxTurns, providerCfg, effectiveModel });
  // Claude Code and Copilot both take `--session-id <uuid>` for a new session and `--resume <id>` to
  // continue one (verified with Claude Code 2.1.341 and Copilot CLI 1.0.107).
  if (session && mode !== 'status' && canResume(kind)) {
    spec.args.push(session.resume ? '--resume' : '--session-id', session.id);
  }
  // Claude Code calls its subagent tool `Task` (older) or `Agent` (newer); deny both so the worker
  // cannot start helpers of its own. Other CLIs have no equivalent flag; runCliMain warns instead.
  const subagentsOff = noSubagents || providerCfg.allowSubagents === false;
  if (kind === 'claude' && mode !== 'status' && subagentsOff) {
    spec.args.push('--disallowedTools', 'Agent', 'Task');
  }
  return spec;
}

function buildProviderCommandInner(kind, mode, { prompt, maxTurns, providerCfg, effectiveModel }) {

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
    const baseFlags = ['-s', '--no-ask-user', '--no-color'];
    if (providerCfg.trustFolder === true) baseFlags.push('--trust-folder');
    if (mode === 'status') {
      const args = [...baseFlags, '-p', 'Reply with exactly one word: READY'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'review' || mode === 'ask') {
      const args = [...baseFlags, '-p', prompt, '--deny-tool', 'write', '--deny-tool', 'shell'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'delegate') {
      // Non-interactive `copilot -p` denies writes by default unless explicitly allowed
      const args = [...baseFlags, '-p', prompt, '--allow-tool', 'write', '--deny-tool', 'shell'];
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
function isCliInstalled(providerCfg, name) {
  return Boolean(findCommand(providerCfg?.command || name));
}

/**
 * Pick the CLI provider for a mode. For `review`, never let code be reviewed by the vendor that wrote it:
 * - host vendor known (Claude Code, Codex, Antigravity, or any host with `--host-model`): a same-vendor
 *   default is swapped for the first *installed* reviewer from another vendor; an explicit same-vendor
 *   `--provider`, or no installed alternative, is refused.
 * - multi-model host (Copilot, Cursor, ...) without `--host-model` and without `--provider`: refused,
 *   because nobody can tell which vendor wrote the code.
 * `allowSelfReview` turns every refusal into a warning. Returns `{ name, switchedFrom, warning, error }`.
 */
function selectCliProvider(
  profile,
  { mode, explicitProvider, model, hostVendor, multiModelHost = false, hostModel = '', allowSelfReview = false, isInstalled = isCliInstalled }
) {
  const providers = profile.cliProviders || {};
  const defaultName = profile.defaultCliProvider || 'claude';
  const name = explicitProvider || defaultName;
  const result = { name, warning: '', switchedFrom: '', error: '' };
  if (mode !== 'review' || !providers[name]) return result;

  const refuse = (reason) => {
    if (allowSelfReview) {
      result.warning = `[SELF_REVIEW_WARNING] ${reason} Continuing because --allow-self-review was given.`;
    } else {
      result.error =
        `[SELF_REVIEW_BLOCKED] ${reason} ` +
        'Ask the user before re-running with --allow-self-review.';
    }
    return result;
  };

  if (!hostVendor) {
    if (hostModel) {
      return refuse(`Cannot tell the vendor of host model "${hostModel}"; pass --provider with a reviewer from another vendor.`);
    }
    if (multiModelHost && !explicitProvider) {
      return refuse(
        'This host can run models from several vendors, so the reviewer cannot be chosen safely. ' +
          'Pass --host-model <the model you are running on> (or --provider <a reviewer from another vendor>).'
      );
    }
    return result;
  }

  const vendor = getProviderVendor(providers[name], model);
  if (!vendor) {
    // e.g. a Copilot reviewer on model "auto": it may pick a model from the host's own vendor
    return refuse(
      `Cannot tell which vendor reviewer "${name}" runs on; give it a defaultModel (or "vendor") in config.json, or pass --model.`
    );
  }
  if (vendor !== hostVendor) return result;

  if (explicitProvider) {
    return refuse(`Reviewer "${name}" is the same vendor (${vendor}) as the host agent.`);
  }
  // Only switch to a reviewer whose CLI is actually installed: a configured but missing CLI
  // (e.g. codex in the default profile) would otherwise turn every review into "not found in PATH".
  const others = Object.keys(providers).filter((n) => {
    const v = getProviderVendor(providers[n]);
    return n !== name && v && v !== hostVendor;
  });
  const alt = others.find((n) => isInstalled(providers[n], n));
  if (alt) {
    result.name = alt;
    result.switchedFrom = name;
    return result;
  }
  return refuse(
    `No reviewer from a vendor other than ${hostVendor} is installed` +
      (others.length ? ` (configured but not installed: ${others.join(', ')}).` : ' or configured.') +
      ' Install or configure one for a real second opinion.'
  );
}

function validateCliFlags(mode, opts) {
  if (opts.revertOutOfScope && !opts.scopes.length) {
    return 'ERROR: --revert-out-of-scope requires at least one --scope <path>.';
  }
  if (opts.scopes.length > 0 && mode !== 'delegate') {
    return `ERROR: --scope is only supported in delegate mode (not "${mode}").`;
  }
  if (opts.resume && mode !== 'ask' && mode !== 'delegate') {
    return (
      `ERROR: --resume is only supported in ask and delegate mode (not "${mode}"). ` +
      'A review always starts a fresh session; follow up on it with `ask --resume <id>`.'
    );
  }
  return null;
}

/**
 * For `--resume`: look the session up and continue it with the same provider and in the same folder
 * (Claude Code keeps sessions per project folder). Sets `opts.resumeSession`; returns an error or null.
 */
function applyResume(opts) {
  if (!opts.resume) return null;
  const found = findSession(opts.resume, { cwd: opts.cwdGiven ? opts.cwd : process.cwd() });
  if (found.error) return `ERROR: ${found.error}`;
  const session = found.session;
  if (opts.provider && opts.provider !== session.provider) {
    return (
      `ERROR: Session ${session.id} belongs to provider "${session.provider}", not "${opts.provider}". ` +
      'Drop --provider, or start a new session.'
    );
  }
  if (!samePath(session.cwd, opts.cwd)) {
    if (opts.cwdGiven) {
      return `ERROR: Session ${session.id} was started in ${session.cwd}; resume it with --cwd "${session.cwd}".`;
    }
    opts.cwd = session.cwd;
  }
  opts.provider = session.provider;
  opts.resumeSession = session;
  return null;
}

/**
 * Pick the session for this run: the one being resumed, or a new id for CLIs that can resume later.
 * Returns `{ session }` (null when the CLI cannot resume) or `{ error }`.
 */
function resolveWorkerSession(mode, opts, kind) {
  if (opts.resumeSession) {
    if (!canResume(kind)) {
      return { error: `ERROR: --resume is not supported for "${kind}" workers yet (only claude and copilot).` };
    }
    if (opts.resumeSession.kind && opts.resumeSession.kind !== kind) {
      return {
        error: `ERROR: Session ${opts.resumeSession.id} was started with a "${opts.resumeSession.kind}" worker, but provider "${opts.provider}" is now "${kind}".`,
      };
    }
    return { session: { id: opts.resumeSession.id, resume: true } };
  }
  if (mode === 'status' || !canResume(kind)) return { session: null };
  return { session: { id: newSessionId(), resume: false } };
}

/** After the worker ran: remember its session so it can be resumed, and report the id. */
function attachSession(ctx, res, meta) {
  const { session } = ctx;
  // Only a run that succeeded is known to have a session to come back to (a worker that failed at
  // start-up, e.g. on an unavailable model, never created one).
  if (!session || res.error || res.status !== 0) return;
  meta.sessionId = session.id;
  meta.resumed = session.resume;
  note({ session: session.id, resumed: session.resume || undefined });
  recordSession({ id: session.id, provider: ctx.providerName, kind: ctx.kind, mode: ctx.mode, cwd: ctx.cwd });
}

function createCliErrorEmitter(opts, mode, fields = {}) {
  return (exitCode, message) => {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, exitCode, mode, ...fields, error: message }));
    } else {
      console.error(message);
    }
    return exitCode;
  };
}

function resolveCliProvider(profile, mode, opts) {
  const host = describeHost(opts.hostModel ? { hostModel: opts.hostModel } : undefined);
  const hostVendor = host.vendor;
  const selection = selectCliProvider(profile, {
    mode,
    explicitProvider: opts.provider,
    model: opts.model,
    hostVendor,
    hostModel: host.model,
    multiModelHost: host.multiModel,
    allowSelfReview: opts.allowSelfReview,
  });
  const providerName = selection.name;
  const providerCfg = profile.cliProviders?.[providerName];
  const model = opts.model || providerCfg?.defaultModel || null;
  if (selection.switchedFrom) {
    process.stderr.write(
      `[CROSS_VENDOR] Host is ${hostVendor}; using reviewer "${providerName}" instead of "${selection.switchedFrom}" (never self-review).\n`
    );
  }
  if (selection.warning) process.stderr.write(`${selection.warning}\n`);
  return { providerName, providerCfg, model, selectionError: selection.error };
}

function enforceCliPolicy(cwd, opts, providerName, providerCfg) {
  // Enforce project-level compliance policy BEFORE any CLI spawn (including status).
  // The CLI agent can read the whole tree under `cwd`, so policies in its subfolders apply too,
  // as do policies around every `--path` passed to `review`.
  return checkProviderPolicy({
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
}

function resolveSubagentsSetting(mode, opts, providerName, providerCfg, kind) {
  const noSubagents = opts.noSubagents || providerCfg.allowSubagents === false;
  if (noSubagents && mode !== 'status') {
    note({ subagents: false });
    if (kind !== 'claude') {
      process.stderr.write(
        `[SUBAGENT_WARN] Turning off subagents is only supported for Claude Code; "${providerName}" (${kind}) runs unchanged.\n`
      );
    }
  }
  return noSubagents;
}

/**
 * Load config, pick the provider and run every check that applies to all modes (policy, executable).
 * Returns `{ exitCode }` when the run must stop here, otherwise `{ ctx }` for the mode handlers.
 */
function prepareCliRun(mode, opts) {
  const emitEarlyError = createCliErrorEmitter(opts, mode);
  const flagError = validateCliFlags(mode, opts) || applyResume(opts);
  if (flagError) return { exitCode: emitEarlyError(2, flagError) };

  let profileName, profile;
  try {
    const { config } = loadConfig();
    ({ name: profileName, profile } = getActiveProfile(config, opts.profile));
  } catch (e) {
    return { exitCode: emitEarlyError(2, `ERROR: ${e.message}`) };
  }

  const { providerName, providerCfg, model, selectionError } = resolveCliProvider(profile, mode, opts);
  note({
    profile: profileName,
    provider: providerName,
    providerType: 'cli',
    model,
    project: path.basename(opts.cwd),
  });

  const emitCliError = createCliErrorEmitter(opts, mode, {
    provider: providerName,
    kind: providerCfg?.kind || providerName,
    model,
  });

  if (!providerCfg) {
    return {
      exitCode: emitCliError(
        2,
        `ERROR: CLI provider "${providerName}" is not configured in profile "${profileName}". ` +
          `Available: ${Object.keys(profile.cliProviders || {}).join(', ') || '(none)'}`
      ),
    };
  }

  if (selectionError) return { exitCode: emitCliError(2, selectionError) };

  const cwd = opts.cwd;
  const check = enforceCliPolicy(cwd, opts, providerName, providerCfg);
  if (!check.allowed) {
    return { exitCode: emitCliError(43, `[POLICY_BLOCKED] ${check.reason}`) };
  }

  const bin = findCommand(providerCfg.command || providerName);
  if (!bin) {
    return {
      exitCode: emitCliError(2, `ERROR: CLI executable "${providerCfg.command || providerName}" not found in PATH.`),
    };
  }

  const kind = providerCfg.kind || providerName;
  note({ kind });
  const noSubagents = resolveSubagentsSetting(mode, opts, providerName, providerCfg, kind);
  const workerSession = resolveWorkerSession(mode, opts, kind);
  if (workerSession.error) return { exitCode: emitCliError(2, workerSession.error) };

  return {
    ctx: {
      mode,
      opts,
      cwd,
      profileName,
      providerName,
      providerCfg,
      model,
      bin,
      kind,
      env: buildCliEnv(kind),
      noSubagents,
      session: workerSession.session,
      emitCliError,
    },
  };
}

/** Run `fn(staged)` and always remove the staged temp file afterwards (also on Ctrl+C). */
function withStagedCleanup(fn) {
  const holder = { staged: null };
  const stage = (cwd, prefix, ext, content) => {
    holder.staged = stageTempFile(cwd, prefix, ext, content);
    process.once('SIGINT', holder.staged.cleanup);
    return holder.staged;
  };
  try {
    return fn(stage);
  } finally {
    if (holder.staged) {
      process.removeListener('SIGINT', holder.staged.cleanup);
      holder.staged.cleanup();
    }
  }
}

function describeStatusProbeFailure(probe, providerName) {
  if (probe.error) return probe.error.message;
  if (probe.status === null && probe.signal) {
    return `CLI provider "${providerName}" was stopped by ${probe.signal} before it finished.`;
  }
  return (probe.stderr || probe.stdout || '').trim() || `exit ${probe.status}`;
}

function runStatusMode(ctx) {
  const { mode, opts, cwd, env, bin, kind, profileName, providerName, providerCfg } = ctx;
  const started = Date.now();
  const ver = spawnWorker(bin, ['--version'], { cwd, env, timeoutMs: 15000 });
  const versionStr = (ver.stdout || ver.stderr || '').trim();
  const cmdSpec = buildProviderCommand(kind, 'status', { providerCfg });
  const probe = spawnWorker(bin, cmdSpec.args, { cwd, env, input: cmdSpec.stdin, timeoutMs: 45000 });
  const durationMs = Date.now() - started;
  const ready = !probe.error && probe.status === 0 && /READY/i.test(probe.stdout || '');
  const exitCode = ready ? 0 : isQuotaError(`${probe.stdout}\n${probe.stderr}`) ? 42 : 1;
  const probeError = ready ? null : describeStatusProbeFailure(probe, providerName);
  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: ready,
        exitCode,
        mode,
        profile: profileName,
        provider: providerName,
        kind,
        binary: bin,
        version: versionStr,
        durationMs,
        error: probeError,
      })
    );
    return exitCode;
  }
  console.log('Profile:', profileName);
  console.log('CLI Provider:', providerName, `(${kind})`);
  console.log('Binary:', bin);
  console.log('Version:', versionStr);
  if (ready) {
    console.log('Auth status: OK (authenticated and ready)');
    return 0;
  }
  const statusReason = probe.error
    ? probe.error.code === 'ETIMEDOUT'
      ? 'timed out'
      : 'error'
    : probe.status === null && probe.signal
      ? `stopped by ${probe.signal}`
      : `exit ${probe.status ?? 'error'}`;
  console.log(`Auth status: NOT READY (${statusReason})`);
  if (probe.error || (probe.status === null && probe.signal)) console.log('ERROR:', probeError);
  if (probe.stdout) console.log('STDOUT:', probe.stdout.trim());
  if (probe.stderr) console.log('STDERR:', probe.stderr.trim());
  return exitCode;
}

function buildReviewPrompt(focus) {
  return [
    'You are performing a strict second-opinion code review for a peer coding agent.',
    'Focus ONLY on real bugs, logic errors, edge cases, race conditions, security vulnerabilities, or regressions.',
    'Skip trivial style nits. For each finding, cite the file/line, explain the concrete failure scenario, and suggest a minimal fix.',
    focus ? `Additional focus: ${focus}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function runReviewMode(ctx) {
  const { mode, opts, cwd, env, bin, kind, providerName, providerCfg, model, noSubagents, emitCliError } = ctx;
  let diff = '';
  try {
    diff = readGitDiff(cwd, opts.ref, opts.paths);
  } catch (e) {
    return emitCliError(1, `ERROR: Failed to read git diff in ${cwd}: ${e.message}`);
  }
  if (!diff.trim()) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, exitCode: 0, mode, provider: providerName, kind, output: '', diffBytes: 0 }));
    } else {
      console.log('No git diff changes found to review in ' + cwd);
    }
    return 0;
  }
  const maxDiffBytes = opts.maxDiffBytes ?? providerCfg.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (maxDiffBytes > 0 && diffBytes > maxDiffBytes) {
    return emitCliError(
      2,
      `ERROR: Diff is ${Math.round(diffBytes / 1024)} KB, above the ${Math.round(maxDiffBytes / 1024)} KB limit. ` +
        'Narrow it with --path <dir> (repeatable) or --ref, or raise the limit with --max-diff-bytes <n> (0 = unlimited).'
    );
  }
  const reviewPrompt = buildReviewPrompt(opts.focus);

  const started = Date.now();
  try {
    return withStagedCleanup((stage) => {
      let promptForKind = reviewPrompt;
      if (kind === 'codex') {
        promptForKind = `${reviewPrompt}\n\n--- GIT DIFF ---\n${diff}`;
      } else if (kind === 'copilot') {
        const staged = stage(cwd, 'review-diff', '.patch', diff);
        promptForKind =
          `${reviewPrompt}\n\nRead the git diff from "${staged.relPath}" and review it thoroughly. ` +
          'Do not modify any files. If you cannot read that file, reply with CANNOT_READ_DIFF on the first line.';
      }

      const cmdSpec = buildProviderCommand(kind, 'review', {
        prompt: promptForKind,
        model: opts.model,
        maxTurns: opts.maxTurns,
        providerCfg,
        noSubagents,
        session: ctx.session,
      });
      const res = spawnWorker(bin, cmdSpec.args, {
        cwd,
        env,
        input: kind === 'claude' ? diff : cmdSpec.stdin,
        timeoutMs: opts.timeoutMs || providerCfg.timeoutMs || DEFAULT_TIMEOUTS_MS.review,
      });
      const meta = { mode, kind, model, durationMs: Date.now() - started };
      attachSession(ctx, res, meta);
      return finishResult(res, cwd, opts.out, providerName, { json: opts.json, meta });
    });
  } catch (e) {
    return emitCliError(1, `ERROR: Review failed for "${providerName}": ${e.message}`);
  }
}

/** Snapshot git state before a scoped delegate. Returns `{ exitCode }` on failure, else `{ scopes, before }`. */
function prepareScopeAudit(ctx) {
  const { opts, cwd, emitCliError } = ctx;
  let scopes;
  try {
    scopes = normalizeScopes(opts.scopes, cwd);
  } catch (e) {
    return { exitCode: emitCliError(2, `ERROR: ${e.message}`) };
  }
  let location;
  try {
    location = locateGit(cwd);
  } catch (_) {
    return { exitCode: emitCliError(2, `ERROR: --scope requires a git repository (not found in ${cwd}).`) };
  }
  try {
    return { scopes, before: snapshotGitChanges(cwd, location) };
  } catch (e) {
    return { exitCode: emitCliError(2, `ERROR: Failed to snapshot git state before delegation: ${e.message}`) };
  }
}

/** Compare git state after a scoped delegate and record the result in `meta`. */
function recordScopeAudit(meta, scopeState, cwd, revert) {
  try {
    const audit = auditDelegation(scopeState.before, cwd, scopeState.scopes, { revert });
    meta.touchedFiles = audit.touchedFiles;
    meta.outOfScope = audit.outOfScope;
    if (revert && audit.outOfScope.length > 0) {
      meta.reverted = audit.reverted;
      meta.revertSkipped = audit.revertSkipped;
    }
  } catch (auditErr) {
    meta.scopeAuditError = auditErr.message;
  }
}

function runTaskMode(ctx) {
  const { mode, opts, cwd, env, bin, kind, providerName, providerCfg, model, noSubagents, emitCliError } = ctx;
  if (!opts.prompt) {
    return emitCliError(2, `ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
  }
  let scopeState = null;
  if (mode === 'delegate' && opts.scopes.length > 0) {
    scopeState = prepareScopeAudit(ctx);
    if (scopeState.exitCode !== undefined) return scopeState.exitCode;
  }

  const started = Date.now();
  try {
    return withStagedCleanup((stage) => {
      let effectivePrompt = opts.prompt;
      // Avoid Windows 32K argv limit for large prompts on argv-based CLIs (claude / copilot)
      if (kind !== 'codex' && effectivePrompt.length > LARGE_PROMPT_THRESHOLD) {
        const staged = stage(cwd, 'task-prompt', '.txt', effectivePrompt);
        effectivePrompt =
          `Read the full task instructions from "${staged.relPath}" and follow them strictly. ` +
          'If you cannot read that file, reply with CANNOT_READ_TASK on the first line.';
      }

      const cmdSpec = buildProviderCommand(kind, mode, {
        prompt: effectivePrompt,
        model: opts.model,
        maxTurns: opts.maxTurns,
        providerCfg,
        noSubagents,
        session: ctx.session,
      });
      const res = spawnWorker(bin, cmdSpec.args, {
        cwd,
        env,
        input: cmdSpec.stdin,
        timeoutMs: opts.timeoutMs || providerCfg.timeoutMs || DEFAULT_TIMEOUTS_MS[mode],
      });

      const meta = { mode, kind, model, durationMs: Date.now() - started };
      attachSession(ctx, res, meta);
      if (scopeState) recordScopeAudit(meta, scopeState, cwd, opts.revertOutOfScope);
      return finishResult(res, cwd, opts.out, providerName, { json: opts.json, meta });
    });
  } catch (e) {
    return emitCliError(1, `ERROR: ${mode} failed for "${providerName}": ${e.message}`);
  }
}

const CLI_MODES = {
  status: runStatusMode,
  review: runReviewMode,
  ask: runTaskMode,
  delegate: runTaskMode,
};

function runCliMain(argv) {
  const { mode, opts } = parseCliArgs(argv);
  const prepared = prepareCliRun(mode, opts);
  if (!prepared.ctx) return prepared.exitCode;
  const handler = Object.prototype.hasOwnProperty.call(CLI_MODES, mode) ? CLI_MODES[mode] : null;
  if (!handler) {
    return prepared.ctx.emitCliError(2, `Unknown mode: ${mode}. Expected: status | review | ask | delegate`);
  }
  return handler(prepared.ctx);
}

module.exports = {
  finishResult,
  EXCLUDE_DIFF_SPECS,
  DEFAULT_MAX_DIFF_BYTES,
  selectCliProvider,
  isQuotaError,
  classifyWorkerResult,
  describeStatusProbeFailure,
  readGitDiff,
  buildProviderCommand,
  stageTempFile,
  parseCliArgs,
  runCliMain,
};
