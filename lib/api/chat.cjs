'use strict';

const { note } = require('../runlog.cjs');
const { resolveApiModel } = require('./args.cjs');
const { assertCompleteAnswer, callProvider, quotaMessage } = require('./client.cjs');
const { stripOuterCodeFences, readFilesBlock, buildSystemWithContext, writeOutput, formatUsage } = require('./text.cjs');

const DEFAULT_CHAT_SYSTEM =
  'You are a precise coding assistant collaborating with other AI agents. ' +
  'Follow instructions strictly, preserve existing conventions, and avoid unnecessary filler.';

/** `run-api status`: is the key set and does the model answer? */
async function runApiStatus(ctx) {
  const { mode, opts, profileName, providerName, providerCfg, effectiveBaseUrl, apiKeyEnv, apiKey, emitApiError } = ctx;
  const started = Date.now();
  if (!opts.json) {
    console.log('Profile:', profileName);
    console.log('API Provider:', providerName);
    console.log('Base URL:', effectiveBaseUrl);
    if (apiKeyEnv) {
      console.log(`${apiKeyEnv}:`, `(configured, len=${apiKey.length})`);
    } else {
      console.log('Auth:', '(no API key required)');
    }
  }
  try {
    const res = await callProvider(ctx, {
      model: opts.model || providerCfg.defaultModel,
      userContent: 'Reply with exactly one word: READY',
      maxTokens: 16,
      temperature: 0,
      timeoutMs: 30000,
    });
    const ms = Date.now() - started;
    const ok = /READY/i.test(res.content);
    note({ model: res.model, usage: res.usage });
    if (opts.json) {
      console.log(
        JSON.stringify({
          ok,
          exitCode: ok ? 0 : 1,
          mode,
          profile: profileName,
          provider: providerName,
          baseUrl: effectiveBaseUrl,
          model: res.model,
          durationMs: ms,
          usage: res.usage,
          error: ok ? null : `Unexpected status reply: ${res.content.trim()}`,
        })
      );
      return ok ? 0 : 1;
    }
    console.log('Model:', res.model);
    console.log('Latency:', `${ms}ms`);
    if (res.usage) console.log('Usage:', formatUsage(res.usage));
    console.log('Auth status:', ok ? 'OK (authenticated and ready)' : `UNEXPECTED (${res.content.trim()})`);
    return ok ? 0 : 1;
  } catch (e) {
    if (e.isQuota) return emitApiError(42, quotaMessage(providerName, e));
    return emitApiError(1, `Auth status: FAILED - ${e.message}`);
  }
}

/** `chat` and `reason`: one prompt (plus optional files) in, one answer out. */
async function runApiChat(ctx) {
  const { mode, opts, cwd, providerName, providerCfg, emitApiError } = ctx;
  if (!opts.prompt) {
    return emitApiError(2, `ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
  }
  const started = Date.now();
  const filesBlock = readFilesBlock(cwd, opts.files);
  const system = buildSystemWithContext(cwd, opts.system || DEFAULT_CHAT_SYSTEM, opts.contextFiles);

  try {
    const res = await callProvider(ctx, {
      model: resolveApiModel(mode, opts, providerCfg),
      system,
      userContent: filesBlock ? `${opts.prompt}\n\n${filesBlock}` : opts.prompt,
    });

    const durationMs = Date.now() - started;
    note({ model: res.model, usage: res.usage });
    assertCompleteAnswer(res);
    const finalText = opts.stripFences ? stripOuterCodeFences(res.content, { loose: true }) : res.content;
    const writtenPath = opts.out ? writeOutput(cwd, opts.out, res.content, opts.stripFences) : null;

    if (opts.json) {
      console.log(
        JSON.stringify({
          ok: true,
          exitCode: 0,
          mode,
          provider: providerName,
          model: res.model,
          durationMs,
          usage: res.usage,
          outFile: writtenPath,
          output: writtenPath ? null : finalText,
          ...(opts.showReasoning && res.reasoning ? { reasoning: res.reasoning } : {}),
          error: null,
        })
      );
      return 0;
    }

    if (opts.showReasoning && res.reasoning) {
      process.stderr.write(`--- Reasoning ---\n${res.reasoning}\n--- End Reasoning ---\n`);
    }
    if (writtenPath) {
      console.log(`Wrote output to ${writtenPath}`);
    } else {
      process.stdout.write(finalText);
      if (!finalText.endsWith('\n')) process.stdout.write('\n');
    }
    if (res.usage) {
      process.stderr.write(`[${providerName}:${res.model}] tokens: ${formatUsage(res.usage)}\n`);
    }
    return 0;
  } catch (e) {
    if (e.isQuota) return emitApiError(42, quotaMessage(providerName, e));
    return emitApiError(1, `ERROR: ${e.message}`);
  }
}

module.exports = { runApiStatus, runApiChat };
