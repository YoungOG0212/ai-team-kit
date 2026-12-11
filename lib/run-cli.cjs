'use strict';

// `run-cli`: run another vendor's coding CLI (Claude Code, Codex, Copilot) as a worker.
// This file loads the config and runs the checks every mode shares; each mode lives in lib/cli/.

const path = require('path');
const { findCommand, loadConfig, getActiveProfile } = require('./config.cjs');
const { checkProviderPolicy, findNestedPolicyFiles } = require('./policy.cjs');
const { note } = require('./runlog.cjs');
const { parseCliArgs, validateCliFlags } = require('./cli/args.cjs');
const { buildProviderCommand } = require('./cli/commands.cjs');
const { EXCLUDE_DIFF_SPECS, readGitDiff } = require('./cli/diff.cjs');
const { applyResume, resolveWorkerSession } = require('./cli/resume.cjs');
const { selectCliProvider, resolveCliProvider } = require('./cli/select.cjs');
const { stageTempFile } = require('./cli/staging.cjs');
const { isQuotaError, buildCliEnv, classifyWorkerResult, finishResult } = require('./cli/worker.cjs');
const { describeStatusProbeFailure, runStatusMode } = require('./cli/status.cjs');
const { DEFAULT_MAX_DIFF_BYTES, runReviewMode } = require('./cli/review.cjs');
const { runTaskMode } = require('./cli/task.cjs');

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
  note({ profile: profileName, provider: providerName, providerType: 'cli', model, project: path.basename(opts.cwd) });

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
  const handler = Object.hasOwn(CLI_MODES, mode) ? CLI_MODES[mode] : null;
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
