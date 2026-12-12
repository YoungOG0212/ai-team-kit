'use strict';

const { locateGit, snapshotGitChanges, normalizeScopes, auditDelegation, canonicalPath, matchesScope } = require('../scope.cjs');
const { withStagedCleanup } = require('./staging.cjs');
const { runWorker } = require('./worker.cjs');
const {
  claudeConfigDir,
  findClaudeTranscript,
  readClaudeActivity,
  makeAttributor,
  writesInside,
  isInside,
} = require('./worker-log.cjs');

// Exit code for a worker that could not write where it was asked to (refused by its own permission rules).
const WORKER_BLOCKED_EXIT = 45;

// Prompts longer than this go through a staged file: Windows caps a command line at 32K characters.
const LARGE_PROMPT_THRESHOLD = 8192;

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
function recordScopeAudit(meta, scopeState, cwd, revert, activity = null) {
  try {
    const audit = auditDelegation(scopeState.before, cwd, scopeState.scopes, {
      revert,
      attribute: makeAttributor(activity),
    });
    meta.touchedFiles = audit.touchedFiles;
    meta.outOfScope = audit.outOfScope;
    if (audit.foreignChanges && audit.foreignChanges.length > 0) meta.foreignChanges = audit.foreignChanges;
    if (revert && audit.outOfScope.length > 0) {
      meta.reverted = audit.reverted;
      meta.revertSkipped = audit.revertSkipped;
      if (audit.backupDir) meta.backupDir = audit.backupDir;
    }
  } catch (auditErr) {
    meta.scopeAuditError = auditErr.message;
  }
}

/**
 * Before a Claude Code delegate: headless Claude Code refuses every write under its own config folder
 * (`~/.claude`, or `CLAUDE_CONFIG_DIR`) as a sensitive location and cannot ask for approval, so such a run
 * produces nothing. Returns an exit code to stop with, or null to go on (after warnings, if any).
 */
function checkWorkerCanWrite(ctx, scopes) {
  const { kind, mode, opts, cwd, emitCliError } = ctx;
  if (kind !== 'claude' || mode !== 'delegate') return null;
  const configDir = claudeConfigDir(ctx.env || process.env);
  if (isInside(canonicalPath(cwd), canonicalPath(configDir))) {
    if (opts.allowProtectedCwd) {
      process.stderr.write(
        `[WORKER_WARN] --cwd is inside ${configDir}; headless Claude Code usually refuses to write there.\n`
      );
      return null;
    }
    return emitCliError(
      WORKER_BLOCKED_EXIT,
      `[WORKER_BLOCKED] --cwd ${cwd} is inside Claude Code's own folder (${configDir}). A headless Claude Code ` +
        'worker treats every file there as sensitive and cannot ask for approval, so it would write nothing. ' +
        'Delegate in a copy outside that folder and copy the result back, write the file yourself, or pick a ' +
        'codex/copilot worker. Pass --allow-protected-cwd to run anyway.'
    );
  }
  const protectedScopes = (scopes || []).filter((sc) => /(^|\/)\.claude(\/|$)/i.test(sc));
  if (protectedScopes.length > 0) {
    process.stderr.write(
      `[WORKER_WARN] --scope ${protectedScopes.join(', ')} is inside a .claude folder; headless Claude Code may ` +
        'refuse to write there as a sensitive location.\n'
    );
  }
  return null;
}

/** The Claude Code worker's own log of this run (null for other CLIs, or when it cannot be found). */
function loadWorkerActivity(ctx, sinceMs) {
  if (ctx.kind !== 'claude' || !ctx.session) return null;
  const file = findClaudeTranscript(ctx.session.id, { env: ctx.env || process.env });
  return file ? readClaudeActivity(file, { sinceMs }) : null;
}

/**
 * Record writes the worker's permission rules refused. When every attempt to write in the project was
 * refused and nothing in --scope changed, the run is marked blocked (exit 45, not success or exit 44).
 */
function recordBlockedWrites(meta, activity, cwd, scopeState) {
  if (!activity || activity.denied.length === 0) return;
  meta.blockedWrites = activity.denied.map((d) => ({ path: d.path, reason: d.message }));
  const madeWrites = writesInside(activity, cwd).length > 0;
  let changedInScope;
  if (scopeState) {
    const outside = new Set([...(meta.outOfScope || []), ...(meta.foreignChanges || [])]);
    changedInScope = (meta.touchedFiles || []).some(
      (p) => !outside.has(p) && matchesScope(p, scopeState.scopes, cwd)
    );
  } else {
    changedInScope = activity.otherToolRan; // without a snapshot, a shell command may have written something
  }
  meta.workerBlocked = !madeWrites && !changedInScope;
}

/** `run-cli ask` (read-only question) and `run-cli delegate` (the worker edits files, optionally in --scope). */
function runTaskMode(ctx) {
  const { mode, opts, cwd, kind, providerName, emitCliError } = ctx;
  if (!opts.prompt) {
    return emitCliError(2, `ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
  }
  let scopeState = null;
  if (mode === 'delegate' && opts.scopes.length > 0) {
    scopeState = prepareScopeAudit(ctx);
    if (scopeState.exitCode !== undefined) return scopeState.exitCode;
  }
  const blockedExit = checkWorkerCanWrite(ctx, scopeState ? scopeState.scopes : []);
  if (blockedExit !== null) return blockedExit;

  try {
    return withStagedCleanup((stage) => {
      let prompt = opts.prompt;
      // Codex reads its prompt from stdin; Claude Code, Copilot and Antigravity take it as an argument.
      if (kind !== 'codex' && prompt.length > LARGE_PROMPT_THRESHOLD) {
        const staged = stage(cwd, 'task-prompt', '.txt', prompt);
        // Headless agy denies shell commands (and then answers nothing): it must read the file with its own tool.
        const readHint = kind === 'agy' ? ' Read it with your file-reading tool, not a shell command.' : '';
        prompt =
          `Read the full task instructions from "${staged.relPath}" and follow them strictly.${readHint} ` +
          'If you cannot read that file, reply with CANNOT_READ_TASK on the first line.';
      }
      // Log records are stamped by the worker on this machine; a second of slack covers clock rounding.
      const sinceMs = Date.now() - 1000;
      const afterRun =
        mode === 'delegate'
          ? (meta) => {
              const activity = loadWorkerActivity(ctx, sinceMs);
              if (scopeState) recordScopeAudit(meta, scopeState, cwd, opts.revertOutOfScope, activity);
              recordBlockedWrites(meta, activity, cwd, scopeState);
            }
          : null;
      return runWorker(ctx, { prompt, afterRun });
    });
  } catch (e) {
    return emitCliError(1, `ERROR: ${mode} failed for "${providerName}": ${e.message}`);
  }
}

module.exports = { runTaskMode, WORKER_BLOCKED_EXIT };
