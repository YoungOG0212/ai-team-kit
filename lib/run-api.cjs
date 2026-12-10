'use strict';

const fs = require('fs');
const path = require('path');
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
    stripFences: false,
    showReasoning: false,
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
    else if (arg === '--strip-fences') opts.stripFences = true;
    else if (arg === '--show-reasoning') opts.showReasoning = true;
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

function stripOuterCodeFences(text) {
  const trimmed = String(text || '').trim();
  const exact = trimmed.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/);
  if (exact) return exact[1];
  // Also extract a single fenced block when the model adds short prose around it
  const blocks = [...trimmed.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g)];
  if (blocks.length === 1) return blocks[0][1];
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

function isApiQuotaError(status, msg) {
  return (
    status === 402 ||
    status === 429 ||
    /\b(insufficient[_ ]?balance|quota[_ -]?exceeded|rate[_ -]?limit|too many requests)\b/i.test(msg || '')
  );
}

function isOpenAIReasoningModel(model) {
  return /^o\d|^gpt-5/i.test(model || '');
}

function isReasoningModel(model) {
  return /reasoner|^o\d|^gpt-5/i.test(model || '');
}

async function callOpenAICompatible({ apiKey, baseUrl, model, system, userContent, maxTokens, temperature, timeoutMs }) {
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

  // Retry only HTTP 5xx (avoid retrying POST timeouts that might double-bill)
  const maxAttempts = 2;
  const reqTimeout = timeoutMs || (isReasoningModel(model) ? 300000 : 120000);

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
      if (res.status >= 500 && attempt < maxAttempts) {
        await sleep(1500);
        continue;
      }
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
    }

    if (!res.ok) {
      const errMsg = json?.error?.message || text.slice(0, 500);
      if (isApiQuotaError(res.status, errMsg)) {
        const err = new Error(`HTTP ${res.status}: ${errMsg}`);
        err.status = res.status;
        err.isQuota = true;
        throw err;
      }
      if (res.status >= 500 && attempt < maxAttempts) {
        await sleep(1500);
        continue;
      }
      const err = new Error(`HTTP ${res.status}: ${errMsg}`);
      err.status = res.status;
      throw err;
    }

    const firstChoice = json.choices?.[0] || {};
    const msg = firstChoice.message || {};
    return {
      content: msg.content || '',
      reasoning: msg.reasoning_content || '',
      finishReason: firstChoice.finish_reason || 'stop',
      usage: json.usage || null,
      model: json.model || model,
    };
  }
}

function writeOutput(cwd, outPath, content, stripFences) {
  const finalContent = stripFences ? stripOuterCodeFences(content) : content;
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
    const out = execFileSync('git', ['status', '--porcelain', '--', absFile], {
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

async function runApiMain(argv) {
  const { mode, opts } = parseApiArgs(argv);
  const { config } = loadConfig();
  const { name: profileName, profile } = getActiveProfile(config, opts.profile);
  const providerName = opts.provider || profile.defaultApiProvider || 'deepseek';
  const providerCfg = profile.apiProviders?.[providerName];

  if (!providerCfg) {
    console.error(
      `ERROR: API provider "${providerName}" is not configured in profile "${profileName}". ` +
        `Available: ${Object.keys(profile.apiProviders || {}).join(', ') || '(none)'}`
    );
    return 2;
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
    console.error(`[POLICY_BLOCKED] ${check.reason}`);
    return 43;
  }

  const apiKeyEnv = providerCfg.apiKeyEnv || '';
  const apiKey = apiKeyEnv ? resolveEnvVar(apiKeyEnv) : '';

  if (apiKeyEnv && !apiKey) {
    console.error(`ERROR: Environment variable ${apiKeyEnv} is not set for provider "${providerName}".`);
    return 2;
  }

  if (mode === 'status') {
    const started = Date.now();
    console.log('Profile:', profileName);
    console.log('API Provider:', providerName);
    console.log('Base URL:', effectiveBaseUrl);
    if (apiKeyEnv) {
      console.log(`${apiKeyEnv}:`, `(configured, len=${apiKey.length})`);
    } else {
      console.log('Auth:', '(no API key required)');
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
      console.log('Model:', res.model);
      console.log('Latency:', `${ms}ms`);
      if (res.usage) console.log('Usage:', formatUsage(res.usage));
      console.log('Auth status:', ok ? 'OK (authenticated and ready)' : `UNEXPECTED (${res.content.trim()})`);
      return ok ? 0 : 1;
    } catch (e) {
      if (e.isQuota) {
        console.error(`[QUOTA_EXCEEDED] API provider "${providerName}" quota/balance/rate limit hit -`, e.message);
        return 42;
      }
      console.error('Auth status: FAILED -', e.message);
      return 1;
    }
  }

  if (mode === 'chat' || mode === 'reason') {
    if (!opts.prompt) {
      console.error(`ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
      return 2;
    }
    const model =
      opts.model || (mode === 'reason' ? providerCfg.reasonModel || providerCfg.defaultModel : providerCfg.defaultModel);
    const filesBlock = readFilesBlock(cwd, opts.files);
    const userContent = filesBlock ? `${opts.prompt}\n\n${filesBlock}` : opts.prompt;
    const defaultSystem =
      'You are a precise coding assistant collaborating with other AI agents. ' +
      'Follow instructions strictly, preserve existing conventions, and avoid unnecessary filler.';
    const system = buildSystemWithContext(cwd, opts.system || defaultSystem, opts.contextFiles);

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

      if (opts.showReasoning && res.reasoning) {
        process.stderr.write(`--- Reasoning ---\n${res.reasoning}\n--- End Reasoning ---\n`);
      }

      if (opts.out) {
        const written = writeOutput(cwd, opts.out, res.content, opts.stripFences);
        console.log(`Wrote output to ${written}`);
      } else {
        const finalText = opts.stripFences ? stripOuterCodeFences(res.content) : res.content;
        process.stdout.write(finalText);
        if (!finalText.endsWith('\n')) process.stdout.write('\n');
      }

      if (res.usage) {
        process.stderr.write(`[${providerName}:${res.model}] tokens: ${formatUsage(res.usage)}\n`);
      }
      return 0;
    } catch (e) {
      if (e.isQuota) {
        console.error(`[QUOTA_EXCEEDED] API provider "${providerName}" quota/balance/rate limit hit -`, e.message);
        return 42;
      }
      console.error('ERROR:', e.message);
      return 1;
    }
  }

  if (mode === 'batch') {
    if (!opts.prompt) {
      console.error('ERROR: --prompt or --prompt-file is required for batch mode.');
      return 2;
    }
    if (!opts.files.length) {
      console.error('ERROR: Provide one or more input files via --file or --files.');
      return 2;
    }
    if (!opts.inPlace && !opts.outDir) {
      console.error('ERROR: batch mode requires either --out-dir <dir> or --in-place.');
      return 2;
    }

    let targets;
    try {
      targets = resolveBatchTargets(cwd, opts.files, opts);
    } catch (e) {
      console.error('ERROR:', e.message);
      return 2;
    }

    if (opts.inPlace) {
      for (const item of targets) {
        if (!isFileGitClean(cwd, item.abs)) {
          console.error(`ERROR: --in-place refused because file is not git-clean: ${item.fp}`);
          return 2;
        }
      }
    }

    const model = opts.model || providerCfg.defaultModel;
    const baseSystem =
      opts.system ||
      'You are a precise code generator. Return ONLY the complete resulting file content with no extra prose.';
    const system = buildSystemWithContext(cwd, `${baseSystem}\n\nTask instruction:\n${opts.prompt}`, opts.contextFiles);

    let totalPrompt = 0;
    let totalCompletion = 0;
    let totalCacheHit = 0;
    let failed = 0;
    let quotaHit = false;

    await runPool(targets, opts.concurrency, async ({ fp, abs, targetPath }) => {
      if (quotaHit) return;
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

        if (!res.content || !res.content.trim()) {
          throw new Error('Model returned empty content; refusing to write output.');
        }
        if (res.finishReason && res.finishReason !== 'stop') {
          throw new Error(`Truncated/incomplete response (finish_reason=${res.finishReason}); refusing to write output.`);
        }

        writeOutput(cwd, targetPath, res.content, true);
        if (res.usage) {
          totalPrompt += res.usage.prompt_tokens || 0;
          totalCompletion += res.usage.completion_tokens || 0;
          totalCacheHit += res.usage.prompt_cache_hit_tokens || res.usage.prompt_tokens_details?.cached_tokens || 0;
        }
        console.log(`OK: ${fp} -> ${targetPath}`);
      } catch (e) {
        failed++;
        if (e.isQuota) {
          quotaHit = true;
          console.error(`[QUOTA_EXCEEDED] ${fp} -> ${e.message}`);
        } else {
          console.error(`FAIL: ${fp} -> ${e.message}`);
        }
      }
    });

    if (quotaHit) {
      console.error(`[QUOTA_EXCEEDED] Batch aborted early due to "${providerName}" quota/balance/rate limit.`);
      return 42;
    }
    console.log(
      `Batch complete: ${targets.length - failed}/${targets.length} succeeded ` +
        `(tokens: prompt=${totalPrompt}, cache_hit=${totalCacheHit}, completion=${totalCompletion})`
    );
    return failed > 0 ? 1 : 0;
  }

  console.error(`Unknown mode: ${mode}. Expected: status | chat | reason | batch`);
  return 2;
}

module.exports = {
  stripOuterCodeFences,
  isApiQuotaError,
  isOpenAIReasoningModel,
  resolveBatchTargets,
  parseApiArgs,
  runApiMain,
};
