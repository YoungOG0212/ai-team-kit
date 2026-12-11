'use strict';

// One OpenAI-compatible chat completion: request, retries, and turning the reply into an answer or an error.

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
  return isHardQuotaError(status, msg) || status === 429 || /\b(rate[_ -]?limit|too many requests)\b/i.test(msg || '');
}

/** Parse Retry-After (seconds or HTTP date); default 5s, capped at 30s so a worker never hangs. */
function parseRetryAfterMs(headerValue, fallbackMs = 5000, capMs = 30000) {
  if (headerValue === null || headerValue === undefined || headerValue === '') return fallbackMs;
  const secs = Number(headerValue);
  let ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(headerValue) - Date.now();
  if (!Number.isFinite(ms) || ms < 0) ms = fallbackMs;
  return Math.min(ms, capMs);
}

// GPT-5 and later (up to GPT-29), never Azure's `gpt-35-turbo` (GPT-3.5).
function isOpenAIReasoningModel(model) {
  return /^o\d|^gpt-(?:[5-9]|[12]\d)(?!\d)/i.test(model || '');
}

function isReasoningModel(model) {
  return /reasoner|^o\d|^gpt-(?:[5-9]|[12]\d)(?!\d)/i.test(model || '');
}

/**
 * Extra request fields a provider sets in its config: `reasonRequestBody` for `reason`, else `requestBody`.
 * DeepSeek uses them to turn thinking off for chat/batch/status and on for reason.
 */
function providerRequestBody(mode, providerCfg) {
  const extra = mode === 'reason' ? providerCfg?.reasonRequestBody : providerCfg?.requestBody;
  return extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : null;
}

/** A config error message when `requestBody` / `reasonRequestBody` is set but is not a JSON object, else ''. */
function requestBodyConfigError(providerName, providerCfg) {
  for (const key of ['requestBody', 'reasonRequestBody']) {
    const value = providerCfg?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) {
      return `ERROR: "${key}" of API provider "${providerName}" must be a JSON object.`;
    }
  }
  return '';
}

/** True when the extra fields ask for thinking (`thinking.type: "enabled"` or a `reasoning_effort`). */
function asksForThinking(extraBody) {
  return Boolean(extraBody && (extraBody.thinking?.type === 'enabled' || extraBody.reasoning_effort));
}

const API_RETRY_LIMITS = { max5xxAttempts: 2, maxRateLimitAttempts: 3, serverBackoffMs: 1500 };

function buildOpenAIRequest({ apiKey, baseUrl, model, system, userContent, maxTokens, temperature, timeoutMs, extraBody }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userContent });

  // Provider extras go first so they can never replace the model, messages or token limit chosen here.
  const body = { ...(extraBody || {}), model, messages };
  delete body.max_tokens;
  delete body.max_completion_tokens;
  delete body.temperature;
  if (isOpenAIReasoningModel(model)) {
    body.max_completion_tokens = maxTokens;
  } else {
    body.max_tokens = maxTokens;
  }
  const reasoning = isReasoningModel(model) || asksForThinking(extraBody);
  if (!reasoning && Number.isFinite(temperature)) {
    body.temperature = temperature;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const reqTimeout = timeoutMs || (reasoning ? 300000 : 120000);
  return { url, headers, body, reqTimeout };
}

function createApiError(status, message, isQuota = false) {
  const err = new Error(`HTTP ${status}: ${message}`);
  err.status = status;
  if (isQuota) err.isQuota = true;
  return err;
}

/** An HTTP status (4xx/5xx) a gateway put inside the error body as `code` or `status`. */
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

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return undefined; // JSON.parse never returns undefined, so this marks "not JSON"
  }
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

    const json = parseJson(text);
    if (json === undefined || !res.ok) {
      await sleep(handleApiHttpFailure(res, text, json, attempt).retryMs);
      continue;
    }

    // Some gateways report a rate limit as HTTP 200 with `{ "error": { "code": 429 } }`: retry it the same way.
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
  if (!Array.isArray(content)) return null;
  const isTextPart = (part) =>
    part &&
    typeof part === 'object' &&
    (part.type === undefined || part.type === 'text' || part.type === 'output_text') &&
    typeof part.text === 'string';
  return content.map((part) => (typeof part === 'string' ? part : isTextPart(part) ? part.text : '')).join('');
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

/** Call the run's provider (base URL and key from `ctx`); token, temperature and timeout flags apply unless overridden. */
function callProvider(ctx, request) {
  const { mode, opts, providerCfg, effectiveBaseUrl, apiKey } = ctx;
  return callOpenAICompatible({
    apiKey,
    baseUrl: effectiveBaseUrl,
    system: '',
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs,
    extraBody: providerRequestBody(mode, providerCfg),
    ...request,
  });
}

function quotaMessage(providerName, e) {
  return `[QUOTA_EXCEEDED] API provider "${providerName}" quota/balance/rate limit hit - ${e.message}`;
}

module.exports = {
  buildOpenAIRequest,
  providerRequestBody,
  requestBodyConfigError,
  isHardQuotaError,
  isApiQuotaError,
  parseRetryAfterMs,
  isOpenAIReasoningModel,
  assertCompleteAnswer,
  callProvider,
  quotaMessage,
};
