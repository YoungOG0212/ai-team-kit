'use strict';

// `run-api batch`: the same instruction applied to many files, with prefix-cache warm-up and quota stop.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { note } = require('../runlog.cjs');
const { assertCompleteAnswer, callProvider } = require('./client.cjs');
const { fileBlock, buildSystemWithContext, writeOutput, cacheHitTokens } = require('./text.cjs');

const DEFAULT_BATCH_SYSTEM =
  'You are a precise code generator. Return ONLY the complete resulting file content with no extra prose.';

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
  let nextIdx = 0;
  const runner = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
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
    const dirty = targets.find((item) => !isFileGitClean(cwd, item.abs));
    if (dirty) {
      return { exitCode: emitApiError(2, `ERROR: --in-place refused because file is not git-clean: ${dirty.fp}`) };
    }
  }
  return { targets, skipped };
}

/** Send every target file to the model and write the answers. Stops starting new files after a quota error. */
async function processBatch(ctx, targets, model, system) {
  const { opts, cwd } = ctx;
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
      const res = await callProvider(ctx, { model, system, userContent: fileBlock(fp, fs.readFileSync(abs, 'utf8')) });
      assertCompleteAnswer(res);
      writeOutput(cwd, targetPath, res.content, true);
      if (res.usage) {
        state.usage.prompt += res.usage.prompt_tokens || 0;
        state.usage.completion += res.usage.completion_tokens || 0;
        state.usage.cacheHit += cacheHitTokens(res.usage);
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
      return emitApiError(42, message, { durationMs, succeeded: done.size, failed, skipped, remaining, results, usage });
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
  const baseSystem = opts.system || DEFAULT_BATCH_SYSTEM;
  const system = buildSystemWithContext(cwd, `${baseSystem}\n\nTask instruction:\n${opts.prompt}`, opts.contextFiles);

  const state = await processBatch(ctx, targets, model, system);
  note({ files: targets.length, failedFiles: state.failed, usage: state.usage });
  return reportBatch(ctx, { targets, skipped, model, durationMs: Date.now() - started, state });
}

module.exports = { resolveBatchTargets, runApiBatch };
