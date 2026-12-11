'use strict';

// `run-api`: send work to a cheap OpenAI-compatible API (DeepSeek, OpenRouter, Ollama, a company proxy).
// This file loads the config and runs the checks every mode shares; each mode lives in lib/api/.

const path = require('path');
const { resolveEnvVar, loadConfig, getActiveProfile } = require('./config.cjs');
const { checkProviderPolicy } = require('./policy.cjs');
const { note } = require('./runlog.cjs');
const { parseApiArgs, resolveApiModel } = require('./api/args.cjs');
const {
  isHardQuotaError,
  isApiQuotaError,
  parseRetryAfterMs,
  isOpenAIReasoningModel,
  requestBodyConfigError,
} = require('./api/client.cjs');
const { isProseFile, stripOuterCodeFences } = require('./api/text.cjs');
const { runApiStatus, runApiChat } = require('./api/chat.cjs');
const { resolveBatchTargets, runApiBatch } = require('./api/batch.cjs');

/**
 * Load config, pick the provider and run the checks every mode needs (policy, API key).
 * Returns `{ exitCode }` when the run must stop here, otherwise `{ ctx }` for the mode handlers.
 */
function prepareApiRun(mode, opts) {
  const { config } = loadConfig();
  const { name: profileName, profile } = getActiveProfile(config, opts.profile);
  const providerName = opts.provider || profile.defaultApiProvider || 'deepseek';
  const providerCfg = profile.apiProviders?.[providerName];
  note({
    profile: profileName,
    provider: providerName,
    providerType: 'api',
    model: resolveApiModel(mode, opts, providerCfg) || null,
    project: path.basename(opts.cwd),
  });

  const emitApiError = (exitCode, message, extra = {}) => {
    if (opts.json) {
      console.log(
        JSON.stringify({
          ok: false,
          exitCode,
          mode,
          provider: providerName,
          model: opts.model || providerCfg?.defaultModel || null,
          error: message,
          ...extra,
        })
      );
    } else {
      console.error(message);
    }
    return exitCode;
  };

  if (!providerCfg) {
    return {
      exitCode: emitApiError(
        2,
        `ERROR: API provider "${providerName}" is not configured in profile "${profileName}". ` +
          `Available: ${Object.keys(profile.apiProviders || {}).join(', ') || '(none)'}`
      ),
    };
  }

  const bodyError = requestBodyConfigError(providerName, providerCfg);
  if (bodyError) return { exitCode: emitApiError(2, bodyError) };

  const cwd = opts.cwd;
  const effectiveBaseUrl = opts.baseUrl || providerCfg.baseUrl;

  // Enforce project-level compliance policy BEFORE any HTTP call (including status & all input files)
  const check = checkProviderPolicy({
    cwd,
    extraPaths: [...opts.files, ...opts.contextFiles, ...(opts.promptFile ? [opts.promptFile] : [])],
    providerName,
    providerConfig: providerCfg,
    effectiveBaseUrl,
    baseUrlOverridden: Boolean(opts.baseUrl && opts.baseUrl !== providerCfg.baseUrl),
  });
  if (!check.allowed) {
    return { exitCode: emitApiError(43, `[POLICY_BLOCKED] ${check.reason}`) };
  }

  const apiKeyEnv = providerCfg.apiKeyEnv || '';
  const apiKey = apiKeyEnv ? resolveEnvVar(apiKeyEnv) : '';
  if (apiKeyEnv && !apiKey) {
    return {
      exitCode: emitApiError(2, `ERROR: Environment variable ${apiKeyEnv} is not set for provider "${providerName}".`),
    };
  }

  return {
    ctx: { mode, opts, cwd, profileName, providerName, providerCfg, effectiveBaseUrl, apiKeyEnv, apiKey, emitApiError },
  };
}

const API_MODES = {
  status: runApiStatus,
  chat: runApiChat,
  reason: runApiChat,
  batch: runApiBatch,
};

async function runApiMain(argv) {
  const { mode, opts } = parseApiArgs(argv);
  const prepared = prepareApiRun(mode, opts);
  if (!prepared.ctx) return prepared.exitCode;
  const handler = Object.hasOwn(API_MODES, mode) ? API_MODES[mode] : null;
  if (!handler) {
    return prepared.ctx.emitApiError(2, `Unknown mode: ${mode}. Expected: status | chat | reason | batch`);
  }
  return handler(prepared.ctx);
}

module.exports = {
  stripOuterCodeFences,
  isApiQuotaError,
  isHardQuotaError,
  parseRetryAfterMs,
  isProseFile,
  isOpenAIReasoningModel,
  resolveBatchTargets,
  parseApiArgs,
  runApiMain,
};
