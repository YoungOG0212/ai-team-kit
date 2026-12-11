'use strict';

const { locateGit, snapshotGitChanges, normalizeScopes, auditDelegation } = require('../scope.cjs');
const { withStagedCleanup } = require('./staging.cjs');
const { runWorker } = require('./worker.cjs');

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
      const afterRun = scopeState ? (meta) => recordScopeAudit(meta, scopeState, cwd, opts.revertOutOfScope) : null;
      return runWorker(ctx, { prompt, afterRun });
    });
  } catch (e) {
    return emitCliError(1, `ERROR: ${mode} failed for "${providerName}": ${e.message}`);
  }
}

module.exports = { runTaskMode };
