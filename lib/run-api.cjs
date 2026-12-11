'use strict';

const fs = require('fs');
const path = require('path');
const { note } = require('./runlog.cjs');
const { execFileSync } = require('child_process');
const { resolveEnvVar, loadConfig, getActiveProfile } = require('./config.cjs');
const { checkProviderPolicy } = require('./policy.cjs');

function parseApiArgs(argv) {
  const mode = argv[0] || 'status';
  const opts = {
    provider: '',
    profile: '',
    cwd: process.cwd(),
    prompt: '',
    promptFile: '',
    system: '',
    model: '',
    files: [],
    contextFiles: [],
    out: '',
    outDir: '',
    outSuffix: '',
    inPlace: false,
    skipExisting: false,
    warmup: true,
    stripFences: false,
    showReasoning: false,
    json: false,
    concurrency: 4,
    maxTokens: 8192,
    temperature: 0.2,
    timeoutMs: 0,
    baseUrl: '',
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (arg === '--prompt' && argv[i + 1] !== undefined) opts.prompt = argv[++i];
    else if (arg === '--prompt-file' && argv[i + 1]) opts.promptFile = argv[++i];
    else if (arg === '--system' && argv[i + 1] !== undefined) opts.system = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--file' && argv[i + 1]) opts.files.push(argv[++i]);
    else if (arg === '--files' && argv[i + 1]) {
      const list = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      opts.files.push(...list);
    } else if (arg === '--context-file' && argv[i + 1]) opts.contextFiles.push(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--out-suffix' && argv[i + 1]) opts.outSuffix = argv[++i];
    else if (arg === '--in-place') opts.inPlace = true;
    else if (arg === '--skip-existing') opts.skipExisting = true;
    else if (arg === '--no-warmup') opts.warmup = false;
    else if (arg === '--strip-fences') opts.stripFences = true;
    else if (arg === '--show-reasoning') opts.showReasoning = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, parseInt(argv[++i], 10) || 4);
    else if (arg === '--max-tokens' && argv[i + 1]) opts.maxTokens = parseInt(argv[++i], 10) || 8192;
    else if (arg === '--temperature' && argv[i + 1]) opts.temperature = parseFloat(argv[++i]);
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = parseInt(argv[++i], 10) || 0;
    else if (arg === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
  }

  const resolvedCwd = path.resolve(opts.cwd);
  opts.cwd = resolvedCwd;
  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(path.resolve(resolvedCwd, opts.promptFile), 'utf8');
  }
  return { mode, opts };
}

const PROSE_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.rst', '.txt', '.adoc']);

function isProseFile(filePath) {
  return PROSE_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isShortChatterLine(lines) {
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length > 1) return false;
  // Markdown structure (headings, lists, quotes, tables) means it is real content, not model chatter
  return nonEmpty.every((l) => !/^(#|[-*+]\s|>|\||\d+\.\s)/.test(l));
}

/**
 * Remove the wrapper fence a model puts around a whole file.
 * - Exact wrapper (output is one fenced block): always stripped.
 * - `loose` mode: also unwrap a single block surrounded by at most one short chatter line on each side
 *   (e.g. "Here is the file:" / "Done!"). Anything else is returned untouched so real content that
 *   merely contains a code block (Markdown docs, template strings) is never truncated.
 */
function stripOuterCodeFences(text, { loose = true } = {}) {
  const trimmed = String(text || '').trim();
  const exact = trimmed.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/);
  if (exact) return exact[1];
  if (!loose) return text;
  const blocks = [...trimmed.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g)];
  if (blocks.length !== 1) return text;
  const block = blocks[0];
  const before = trimmed.slice(0, block.index).split(/\r?\n/);
  const after = trimmed.slice(block.index + block[0].length).split(/\r?\n/);
  if (isShortChatterLine(before) && isShortChatterLine(after)) return block[1];
  return text;
}

function readFilesBlock(cwd, filePaths) {
  if (!filePaths.length) return '';
  return filePaths
    .map((fp) => {
      const abs = path.resolve(cwd, fp);
      const content = fs.readFileSync(abs, 'utf8');
      return `=== FILE: ${fp} ===\n${content}\n=== END FILE: ${fp} ===`;
    })
    .join('\n\n');
}

function buildSystemWithContext(cwd, baseSystem, contextFiles) {
  const ctxBlock = readFilesBlock(cwd, contextFiles);
  if (!ctxBlock) return baseSystem;
  return `${baseSystem}\n\nUse the following shared project context/conventions as reference:\n\n${ctxBlock}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Hard quota/balance exhaustion: retrying will not help. */
function isHardQuotaError(status, msg) {
  return (
    status === 402 ||
    /\b(insufficient[_ ]?(balance|quota)|quota[_ -]?exceeded|exceeded your (current )?quota|billing|credit balance)\b/i.test(
      msg || ''
    )
  );
}

/** Any error that should end as exit 42 if it persists (hard quota, or rate limit that survived retries). */
function isApiQuotaError(status, msg) {
  return (
    isHardQuotaError(status, msg) ||
    status === 429 ||
    /\b(rate[_ -]?limit|too many requests)\b/i.test(msg || '')
  );
}

/** Parse Retry-After (seconds or HTTP date); default 5s, capped at 30s so a worker never hangs. */
function parseRetryAfterMs(headerValue, fallbackMs = 5000, capMs = 30000) {
  if (headerValue === null || headerValue === undefined || headerValue === '') return fallbackMs;
  const secs = Number(headerValue);
  let ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(headerValue) - Date.now();
  if (!Number.isFinite(ms) || ms < 0) ms = fallbackMs;
  return Math.min(ms, capMs);
}

function isOpenAIReasoningModel(model) {
  return /^o\d|^gpt-5/i.test(model || '');
}

function isReasoningModel(model) {
  return /reasoner|^o\d|^gpt-5/i.test(model || '');
}

const API_RETRY_LIMITS = { max5xxAttempts: 2, maxRateLimitAttempts: 3, serverBackoffMs: 1500 };

function buildOpenAIRequest({ apiKey, baseUrl, model, system, userContent, maxTokens, temperature, timeoutMs }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userContent });

  const body = { model, messages };
  if (isOpenAIReasoningModel(model)) {
    body.max_completion_tokens = maxTokens;
  } else {
    body.max_tokens = maxTokens;
  }
  if (!isReasoningModel(model) && Number.isFinite(temperature)) {
    body.temperature = temperature;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const reqTimeout = timeoutMs || (isReasoningModel(model) ? 300000 : 120000);
  return { url, headers, body, reqTimeout };
}

function createApiError(status, message, isQuota = false) {
  const err = new Error(`HTTP ${status}: ${message}`);
  err.status = status;
  if (isQuota) err.isQuota = true;
  return err;
}

function parseEmbeddedHttpStatus(errorObj) {
  for (const raw of [errorObj?.code, errorObj?.status]) {
    let num = null;
    if (typeof raw === 'number' && Number.isInteger(raw)) num = raw;
    else if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) num = Number(raw.trim());
    if (num !== null && num >= 400 && num <= 599) return num;
  }
  return null;
}

function extractApiError(status, json, fallbackText = '') {
  const errObj = json?.error;
  const errMsg =
    (typeof errObj?.message === 'string' && errObj.message) ||
    (typeof errObj === 'string' && errObj) ||
    (errObj != null ? JSON.stringify(errObj) : fallbackText);
  const errCode = errObj?.code ?? errObj?.type ?? '';
  const embeddedStatus = parseEmbeddedHttpStatus(errObj);
  const statuses = embeddedStatus !== null ? [status, embeddedStatus] : [status];
  const combined = `${errMsg} ${errCode}`;
  return {
    errMsg: String(errMsg).slice(0, 500),
    isRateLimit: status === 429 || embeddedStatus === 429,
    hardQuota: statuses.some((s) => isHardQuotaError(s, combined)),
    quota: statuses.some((s) => isApiQuotaError(s, combined)),
  };
}

/**
 * Classify a non-OK or unparseable HTTP response (`json === undefined` means JSON.parse failed).
 * Returns `{ retryMs }` when the caller should sleep and retry, otherwise throws an annotated Error.
 */
function handleApiHttpFailure(res, text, json, attempt) {
  const { max5xxAttempts, maxRateLimitAttempts, serverBackoffMs } = API_RETRY_LIMITS;
  if (json === undefined) {
    if (res.status >= 500 && attempt < max5xxAttempts) return { retryMs: serverBackoffMs };
    if (res.status === 429 && attempt < maxRateLimitAttempts) {
      return { retryMs: parseRetryAfterMs(res.headers.get('retry-after')) };
    }
    throw createApiError(res.status, text.slice(0, 500), isApiQuotaError(res.status, text));
  }

  const { errMsg, isRateLimit, hardQuota, quota } = extractApiError(res.status, json, text);
  // Transient rate limit (RPM/TPM): back off and retry instead of immediately abandoning the worker
  if (!hardQuota && isRateLimit && attempt < maxRateLimitAttempts) {
    return { retryMs: parseRetryAfterMs(res.headers.get('retry-after')) };
  }
  if (quota) {
    throw createApiError(res.status, errMsg, true);
  }
  if (res.status >= 500 && attempt < max5xxAttempts) return { retryMs: serverBackoffMs };
  throw createApiError(res.status, errMsg, false);
}

async function callOpenAICompatible(params) {
  const { url, headers, body, reqTimeout } = buildOpenAIRequest(params);
  // Retry HTTP 5xx once and transient 429 rate limits up to twice (honoring Retry-After).
  // Never retry network errors/timeouts: the POST may already have been processed (double billing).
  const maxAttempts = Math.max(API_RETRY_LIMITS.max5xxAttempts, API_RETRY_LIMITS.maxRateLimitAttempts);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    let text = '';
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(reqTimeout),
      });
      text = await res.text();
    } catch (netErr) {
      throw new Error(`Network/timeout error: ${netErr.message}`);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      const { retryMs } = handleApiHttpFailure(res, text, undefined, attempt);
      await sleep(retryMs);
      continue;
    }

    if (!res.ok) {
      const { retryMs } = handleApiHttpFailure(res, text, json, attempt);
      await sleep(retryMs);
      continue;
    }

    if (json && typeof json === 'object' && !Array.isArray(json) && json.error) {
      const { isRateLimit, hardQuota } = extractApiError(res.status, json);
      if (!hardQuota && isRateLimit && attempt < API_RETRY_LIMITS.maxRateLimitAttempts) {
        await sleep(parseRetryAfterMs(res.headers.get('retry-after')));
        continue;
      }
    }

    return parseCompletion(res.status, json, text, params.model);
  }
}

/** Text of a message `content`: a string, or (some gateways) an array of `{ type: 'text', text }` parts. */
function contentToText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          (part.type === undefined || part.type === 'text' || part.type === 'output_text') &&
          typeof part.text === 'string'
        ) {
          return part.text;
        }
        return '';
      })
      .join('');
  }
  return null;
}

function extractRefusal(msg) {
  if (typeof msg.refusal === 'string' && msg.refusal.trim()) return msg.refusal.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .filter((p) => p && typeof p === 'object' && p.type === 'refusal')
    .map((p) => (typeof p.refusal === 'string' ? p.refusal : typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join(' ')
    .trim();
}

/**
 * Turn an HTTP 200 body into `{ content, reasoning, finishReason, usage, model }`, or throw.
 * Some gateways answer 200 with `{ "error": ... }` or without `choices`: that is a failure, not an empty answer.
 */
function parseCompletion(status, json, text, requestedModel) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw createApiError(status, `Unexpected response body: ${text.slice(0, 200)}`);
  }
  if (json.error) {
    const { errMsg, quota } = extractApiError(status, json);
    throw createApiError(status, `API reported an error: ${errMsg}`, quota);
  }
  if (!Array.isArray(json.choices) || json.choices.length === 0) {
    throw createApiError(status, `Response has no choices: ${text.slice(0, 200)}`);
  }
  const firstChoice = json.choices[0] || {};
  const msg = firstChoice.message || {};
  const content = contentToText(msg.content);
  if (content === null) {
    throw createApiError(status, `Unexpected message content type (${typeof msg.content}): ${text.slice(0, 200)}`);
  }
  if (!content.trim()) {
    const refusal = extractRefusal(msg);
    if (refusal) {
      throw createApiError(status, `Model refused the request: ${refusal.slice(0, 300)}`);
    }
  }
  return {
    content,
    reasoning: msg.reasoning_content || '',
    finishReason: firstChoice.finish_reason || 'stop',
    usage: json.usage || null,
    model: json.model || requestedModel,
  };
}

/** Throws when an answer is empty or was cut off, so neither chat nor batch passes it on as complete. */
function assertCompleteAnswer(res) {
  if (!res.content || !res.content.trim()) {
    throw new Error('Model returned empty content; refusing to use it.');
  }
  if (res.finishReason && res.finishReason !== 'stop') {
    const hint = res.finishReason === 'length' ? ' Raise --max-tokens or split the input.' : '';
    throw new Error(`Truncated/incomplete response (finish_reason=${res.finishReason}); refusing to use it.${hint}`);
  }
}

function writeOutput(cwd, outPath, content, stripFences) {
  const finalContent = stripFences
    ? stripOuterCodeFences(content, { loose: !isProseFile(outPath) })
    : content;
  const abs = path.resolve(cwd, outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, finalContent, 'utf8');
  return abs;
}

function formatUsage(usage) {
  if (!usage) return '';
  const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
  const miss = usage.prompt_cache_miss_tokens ?? 0;
  const cachePart = hit || miss ? `, cache_hit=${hit}, cache_miss=${miss}` : '';
  return `prompt=${usage.prompt_tokens}, completion=${usage.completion_tokens}, total=${usage.total_tokens}${cachePart}`;
}

function isFileGitClean(cwd, absFile) {
  try {
    const out = execFileSync('git', ['--literal-pathspecs', 'status', '--porcelain', '--', absFile], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === '';
  } catch (_) {
    return false;
  }
}

function resolveBatchTargets(cwd, files, { inPlace, outDir, outSuffix }) {
  const targets = [];
  const seen = new Set();
  for (const fp of files) {
    const abs = path.resolve(cwd, fp);
    let targetPath;
    if (inPlace) {
      targetPath = abs;
    } else {
      const rel = path.relative(cwd, abs);
      const isOutside = rel.startsWith('..') || path.isAbsolute(rel);
      const parsed = path.parse(isOutside ? path.basename(abs) : rel);
      const outName = outSuffix ? `${parsed.name}${outSuffix}` : parsed.base;
      targetPath = path.join(path.resolve(cwd, outDir), parsed.dir, outName);
    }
    const key = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    if (seen.has(key)) {
      throw new Error(`Batch output collision detected for target path: ${targetPath}`);
    }
    seen.add(key);
    targets.push({ fp, abs, targetPath });
  }
  return targets;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runner() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

function quotaMessage(providerName, e) {
  return `[QUOTA_EXCEEDED] API provider "${providerName}" quota/balance/rate limit hit - ${e.message}`;
}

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
    model:
      opts.model ||
      (mode === 'reason' ? providerCfg?.reasonModel || providerCfg?.defaultModel : providerCfg?.defaultModel) ||
      null,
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

  const cwd = opts.cwd;
  const effectiveBaseUrl = opts.baseUrl || providerCfg.baseUrl;

  // Enforce project-level compliance policy BEFORE any HTTP call (including status & all input files)
  const extraPaths = [...opts.files, ...opts.contextFiles, ...(opts.promptFile ? [opts.promptFile] : [])];
  const check = checkProviderPolicy({
    cwd,
    extraPaths,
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
    const res = await callOpenAICompatible({
      apiKey,
      baseUrl: effectiveBaseUrl,
      model: opts.model || providerCfg.defaultModel,
      system: '',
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

const DEFAULT_CHAT_SYSTEM =
  'You are a precise coding assistant collaborating with other AI agents. ' +
  'Follow instructions strictly, preserve existing conventions, and avoid unnecessary filler.';

/** `chat` and `reason`: one prompt (plus optional files) in, one answer out. */
async function runApiChat(ctx) {
  const { mode, opts, cwd, providerName, providerCfg, effectiveBaseUrl, apiKey, emitApiError } = ctx;
  if (!opts.prompt) {
    return emitApiError(2, `ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
  }
  const started = Date.now();
  const model =
    opts.model || (mode === 'reason' ? providerCfg.reasonModel || providerCfg.defaultModel : providerCfg.defaultModel);
  const filesBlock = readFilesBlock(cwd, opts.files);
  const userContent = filesBlock ? `${opts.prompt}\n\n${filesBlock}` : opts.prompt;
  const system = buildSystemWithContext(cwd, opts.system || DEFAULT_CHAT_SYSTEM, opts.contextFiles);

  try {
    const res = await callOpenAICompatible({
      apiKey,
      baseUrl: effectiveBaseUrl,
      model,
      system,
      userContent,
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
      timeoutMs: opts.timeoutMs,
    });

    const durationMs = Date.now() - started;
    note({ model: res.model, usage: res.usage });
    assertCompleteAnswer(res);
    let writtenPath = null;
    const finalText = opts.stripFences ? stripOuterCodeFences(res.content, { loose: true }) : res.content;
    if (opts.out) {
      writtenPath = writeOutput(cwd, opts.out, res.content, opts.stripFences);
    }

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

/**
 * Check batch flags and work out which files to process.
 * Returns `{ exitCode }` when the batch must stop (an error, or nothing left to do), else `{ targets, skipped }`.
 */
function planBatch(ctx, started) {
  const { mode, opts, cwd, providerName, providerCfg, emitApiError } = ctx;
  if (!opts.prompt) {
    return { exitCode: emitApiError(2, 'ERROR: --prompt or --prompt-file is required for batch mode.') };
  }
  if (!opts.files.length) {
    return { exitCode: emitApiError(2, 'ERROR: Provide one or more input files via --file or --files.') };
  }
  if (!opts.inPlace && !opts.outDir) {
    return { exitCode: emitApiError(2, 'ERROR: batch mode requires either --out-dir <dir> or --in-place.') };
  }

  let targets;
  try {
    targets = resolveBatchTargets(cwd, opts.files, opts);
  } catch (e) {
    return { exitCode: emitApiError(2, `ERROR: ${e.message}`) };
  }

  if (opts.inPlace && opts.skipExisting) {
    return { exitCode: emitApiError(2, 'ERROR: --skip-existing cannot be combined with --in-place.') };
  }

  let skipped = 0;
  if (opts.skipExisting) {
    const before = targets.length;
    targets = targets.filter((t) => !fs.existsSync(t.targetPath));
    skipped = before - targets.length;
    if (skipped && !opts.json) console.log(`Skipping ${skipped} file(s) whose output already exists (--skip-existing).`);
    if (!targets.length) {
      if (opts.json) {
        console.log(
          JSON.stringify({
            ok: true,
            exitCode: 0,
            mode,
            provider: providerName,
            model: opts.model || providerCfg.defaultModel,
            durationMs: Date.now() - started,
            succeeded: 0,
            failed: 0,
            skipped,
            results: [],
            usage: { prompt: 0, cacheHit: 0, completion: 0 },
            error: null,
          })
        );
      } else {
        console.log('Batch complete: nothing to do (all outputs already exist).');
      }
      return { exitCode: 0 };
    }
  }

  if (opts.inPlace) {
    for (const item of targets) {
      if (!isFileGitClean(cwd, item.abs)) {
        return { exitCode: emitApiError(2, `ERROR: --in-place refused because file is not git-clean: ${item.fp}`) };
      }
    }
  }
  return { targets, skipped };
}

/** Send every target file to the model and write the answers. Stops starting new files after a quota error. */
async function processBatch(ctx, targets, model, system) {
  const { opts, cwd, effectiveBaseUrl, apiKey } = ctx;
  const state = {
    usage: { prompt: 0, cacheHit: 0, completion: 0 },
    failed: 0,
    quotaHit: false,
    done: new Set(),
    results: [],
  };

  const processItem = async ({ fp, abs, targetPath }) => {
    if (state.quotaHit) return;
    try {
      const content = fs.readFileSync(abs, 'utf8');
      const userContent = `=== FILE: ${fp} ===\n${content}\n=== END FILE: ${fp} ===`;
      const res = await callOpenAICompatible({
        apiKey,
        baseUrl: effectiveBaseUrl,
        model,
        system,
        userContent,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        timeoutMs: opts.timeoutMs,
      });

      assertCompleteAnswer(res);

      writeOutput(cwd, targetPath, res.content, true);
      if (res.usage) {
        state.usage.prompt += res.usage.prompt_tokens || 0;
        state.usage.completion += res.usage.completion_tokens || 0;
        state.usage.cacheHit += res.usage.prompt_cache_hit_tokens || res.usage.prompt_tokens_details?.cached_tokens || 0;
      }
      state.done.add(fp);
      state.results.push({ file: fp, outFile: targetPath, ok: true });
      if (!opts.json) console.log(`OK: ${fp} -> ${targetPath}`);
    } catch (e) {
      state.failed++;
      state.results.push({ file: fp, outFile: targetPath, ok: false, error: e.message });
      if (e.isQuota) {
        state.quotaHit = true;
        if (!opts.json) console.error(`[QUOTA_EXCEEDED] ${fp} -> ${e.message}`);
      } else if (!opts.json) {
        console.error(`FAIL: ${fp} -> ${e.message}`);
      }
    }
  };

  // Prefix-cache warm-up: run the first file alone so the shared `system` prefix is cached
  // before the remaining files fan out (otherwise the first N concurrent requests all miss).
  let rest = targets;
  if (opts.warmup && targets.length > 1 && opts.concurrency > 1) {
    await processItem(targets[0]);
    rest = targets.slice(1);
  }
  await runPool(rest, opts.concurrency, processItem);
  return state;
}

function reportBatch(ctx, { targets, skipped, model, durationMs, state }) {
  const { mode, opts, providerName, emitApiError } = ctx;
  const { usage, failed, done, results } = state;
  if (state.quotaHit) {
    const remaining = targets.filter((t) => !done.has(t.fp)).map((t) => t.fp);
    const message = `[QUOTA_EXCEEDED] Batch aborted early due to "${providerName}" quota/balance/rate limit.`;
    if (opts.json) {
      return emitApiError(42, message, {
        durationMs,
        succeeded: done.size,
        failed,
        skipped,
        remaining,
        results,
        usage,
      });
    }
    console.error(message);
    console.error(`Not completed (${remaining.length}): ${remaining.join(', ')}`);
    if (!opts.inPlace) console.error('Resume later with the same command plus --skip-existing.');
    return 42;
  }

  const exitCode = failed > 0 ? 1 : 0;
  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: exitCode === 0,
        exitCode,
        mode,
        provider: providerName,
        model,
        durationMs,
        succeeded: targets.length - failed,
        failed,
        skipped,
        results,
        usage,
        error: exitCode === 0 ? null : `${failed} file(s) failed`,
      })
    );
    return exitCode;
  }
  console.log(
    `Batch complete: ${targets.length - failed}/${targets.length} succeeded` +
      (skipped ? `, ${skipped} skipped` : '') +
      ` (tokens: prompt=${usage.prompt}, cache_hit=${usage.cacheHit}, completion=${usage.completion})`
  );
  return exitCode;
}

async function runApiBatch(ctx) {
  const { opts, cwd, providerCfg } = ctx;
  const started = Date.now();
  const plan = planBatch(ctx, started);
  if (plan.exitCode !== undefined) return plan.exitCode;
  const { targets, skipped } = plan;

  const model = opts.model || providerCfg.defaultModel;
  const baseSystem =
    opts.system ||
    'You are a precise code generator. Return ONLY the complete resulting file content with no extra prose.';
  const system = buildSystemWithContext(cwd, `${baseSystem}\n\nTask instruction:\n${opts.prompt}`, opts.contextFiles);

  const state = await processBatch(ctx, targets, model, system);
  note({ files: targets.length, failedFiles: state.failed, usage: state.usage });
  return reportBatch(ctx, { targets, skipped, model, durationMs: Date.now() - started, state });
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
  const handler = Object.prototype.hasOwnProperty.call(API_MODES, mode) ? API_MODES[mode] : null;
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
