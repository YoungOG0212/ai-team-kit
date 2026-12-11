'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveSpawnTarget } = require('../config.cjs');
const { note } = require('../runlog.cjs');
const { buildProviderCommand } = require('./commands.cjs');
const { attachSession } = require('./resume.cjs');
const { locateGit, snapshotGitChanges, auditDelegation } = require('../scope.cjs');

const DEFAULT_TIMEOUTS_MS = { review: 300000, ask: 300000, delegate: 600000 };

// CLIs with no hard read-only switch: their review/ask runs are audited with git afterwards, and any
// change they made is reverted and reported (exit 44).
const READ_ONLY_GUARD_KINDS = new Set(['agy']);
const READ_ONLY_MODES = new Set(['review', 'ask']);

/** Snapshot git state before a read-only run of a guarded CLI; null when not needed or not possible. */
function startReadOnlyGuard(kind, mode, cwd) {
  if (!READ_ONLY_GUARD_KINDS.has(kind) || !READ_ONLY_MODES.has(mode)) return null;
  try {
    return snapshotGitChanges(cwd, locateGit(cwd));
  } catch (e) {
    process.stderr.write(
      `[READ_ONLY_WARN] Cannot snapshot git state in ${cwd} (${e.message}); ` +
        `changes made by this "${kind}" ${mode} run will not be detected.\n`
    );
    return null;
  }
}

/** Compare git state after a guarded read-only run, revert any change, and record it in `meta`. */
function finishReadOnlyGuard(before, cwd, meta) {
  if (!before) return;
  meta.readOnly = true;
  try {
    const audit = auditDelegation(before, cwd, [], { revert: true, readOnly: true });
    meta.touchedFiles = audit.touchedFiles;
    meta.outOfScope = audit.outOfScope;
    if (audit.outOfScope.length > 0) {
      meta.reverted = audit.reverted;
      meta.revertSkipped = audit.revertSkipped;
    }
  } catch (e) {
    meta.scopeAuditError = e.message;
  }
}

function isQuotaError(text) {
  return /\b(429\b[^\n]*(too many|rate[_ -]?limit)|rate[_ -]?limit|usage[_ -]?limit|quota[_ -]?exceeded|insufficient[_ ]?balance|hit your limit|out of extra usage)\b/i.test(
    text || ''
  );
}

function buildCliEnv(kind) {
  const env = { ...process.env };
  if (kind === 'claude' && process.platform === 'win32' && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const found = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'D:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ].find((c) => fs.existsSync(c));
    if (found) env.CLAUDE_CODE_GIT_BASH_PATH = found;
  }
  return env;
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

// CLIs that exit 0 with an empty answer when headless mode denied a tool (agy 1.5.x does this): empty = failed.
const EMPTY_OUTPUT_IS_ERROR_KINDS = new Set(['agy']);

/** Exit code and error message for a finished worker process (pure: writes nothing). */
function classifyWorkerResult(res, providerName, kind = '') {
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      return {
        exitCode: 124,
        errorMsg: `[TIMEOUT] CLI provider "${providerName}" timed out. Raise it with --timeout-ms <ms> or \`timeoutMs\` in the provider config, or split the task.`,
      };
    }
    return { exitCode: 1, errorMsg: `Failed to execute "${providerName}": ${res.error.message}` };
  }
  if (res.status === null) {
    // Killed by a signal (OOM killer, SIGTERM, ...): spawnSync sets no error, so say what happened.
    return { exitCode: 1, errorMsg: `CLI provider "${providerName}" was stopped by ${res.signal || 'a signal'} before it finished.` };
  }
  if (res.status === 0 && /^\s*CANNOT_READ_(?:DIFF|TASK)\b/m.test(res.stdout || '')) {
    return { exitCode: 1, errorMsg: `CLI provider "${providerName}" reported it could not read the staged file.` };
  }
  if (res.status === 0 && EMPTY_OUTPUT_IS_ERROR_KINDS.has(kind) && !String(res.stdout || '').trim()) {
    if (isQuotaError(res.stderr)) {
      return { exitCode: 42, errorMsg: `[QUOTA_EXCEEDED] CLI provider "${providerName}" hit a rate/usage limit.` };
    }
    const reason = String(res.stderr || '').trim().split(/\r?\n/)[0];
    return {
      exitCode: 1,
      errorMsg: `[NO_OUTPUT] CLI provider "${providerName}" finished without an answer${reason ? `: ${reason}` : '.'}`,
    };
  }
  if (res.status !== 0) {
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (isQuotaError(combined)) {
      return { exitCode: 42, errorMsg: `[QUOTA_EXCEEDED] CLI provider "${providerName}" hit a rate/usage limit.` };
    }
    const unavailable = combined.match(/Model "([^"]+)" is not available/i);
    if (unavailable) {
      return {
        exitCode: res.status,
        errorMsg:
          `[MODEL_UNAVAILABLE] Model "${unavailable[1]}" is not offered to this account by CLI provider "${providerName}". ` +
          'Change its `defaultModel` in config.json (or pass --model).',
      };
    }
  }
  return { exitCode: res.status, errorMsg: null };
}

function applyScopeResult(exitCode, errorMsg, meta) {
  // A scope problem is always reported. It sets exit 44 only when the worker itself succeeded;
  // otherwise the worker's own exit code (1/42/124) is kept and the scope lines are printed alongside it.
  let scopeMsg = null;
  if (meta.scopeAuditError) {
    scopeMsg = `[SCOPE_VIOLATION] Post-run scope audit failed (fail-closed): ${meta.scopeAuditError}`;
  } else if (meta.readOnly && meta.outOfScope && meta.outOfScope.length > 0) {
    scopeMsg = `[SCOPE_VIOLATION] Read-only ${meta.mode || ''} run modified files: ${meta.outOfScope.join(', ')}`;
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

/** Report a finished worker run (text or `--json`), write `--out` on full success, and return the exit code. */
function finishResult(res, cwd, outPath, providerName, { json = false, meta = {} } = {}) {
  const base = classifyWorkerResult(res, providerName, meta.kind);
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

/**
 * Run the worker once for review / ask / delegate and report the result.
 * `input` replaces the command's own stdin; `afterRun(meta)` adds mode-specific facts before reporting.
 */
function runWorker(ctx, { prompt, input, afterRun }) {
  const { mode, opts, cwd, env, bin, kind, providerName, providerCfg, model, noSubagents } = ctx;
  const started = Date.now();
  const cmdSpec = buildProviderCommand(kind, mode, {
    prompt,
    model: opts.model,
    maxTurns: opts.maxTurns,
    providerCfg,
    noSubagents,
    session: ctx.session,
  });
  const guard = startReadOnlyGuard(kind, mode, cwd);
  const res = spawnWorker(bin, cmdSpec.args, {
    cwd,
    env,
    input: input === undefined ? cmdSpec.stdin : input,
    timeoutMs: opts.timeoutMs || providerCfg.timeoutMs || DEFAULT_TIMEOUTS_MS[mode],
  });
  const meta = { mode, kind, model, durationMs: Date.now() - started };
  finishReadOnlyGuard(guard, cwd, meta);
  attachSession(ctx, res, meta);
  if (afterRun) afterRun(meta);
  return finishResult(res, cwd, opts.out, providerName, { json: opts.json, meta });
}

module.exports = { isQuotaError, buildCliEnv, spawnWorker, classifyWorkerResult, finishResult, runWorker };
