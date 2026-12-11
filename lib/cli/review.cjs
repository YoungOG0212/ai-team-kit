'use strict';

const { readGitDiff } = require('./diff.cjs');
const { withStagedCleanup } = require('./staging.cjs');
const { runWorker } = require('./worker.cjs');

// ~60k tokens. Larger diffs blow the reviewer's context (and the bill); narrow with --path or --ref.
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;

function buildReviewPrompt(focus) {
  return [
    'You are performing a strict second-opinion code review for a peer coding agent.',
    'Focus ONLY on real bugs, logic errors, edge cases, race conditions, security vulnerabilities, or regressions.',
    'Skip trivial style nits. For each finding, cite the file/line, explain the concrete failure scenario, and suggest a minimal fix.',
    focus ? `Additional focus: ${focus}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** `run-cli review`: send the current diff to another vendor's CLI for a read-only review. */
function runReviewMode(ctx) {
  const { mode, opts, cwd, kind, providerName, providerCfg, emitCliError } = ctx;
  let diff;
  try {
    diff = readGitDiff(cwd, opts.ref, opts.paths);
  } catch (e) {
    return emitCliError(1, `ERROR: Failed to read git diff in ${cwd}: ${e.message}`);
  }
  if (!diff.trim()) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, exitCode: 0, mode, provider: providerName, kind, output: '', diffBytes: 0 }));
    } else {
      console.log('No git diff changes found to review in ' + cwd);
    }
    return 0;
  }
  const maxDiffBytes = opts.maxDiffBytes ?? providerCfg.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (maxDiffBytes > 0 && diffBytes > maxDiffBytes) {
    return emitCliError(
      2,
      `ERROR: Diff is ${Math.round(diffBytes / 1024)} KB, above the ${Math.round(maxDiffBytes / 1024)} KB limit. ` +
        'Narrow it with --path <dir> (repeatable) or --ref, or raise the limit with --max-diff-bytes <n> (0 = unlimited).'
    );
  }
  const reviewPrompt = buildReviewPrompt(opts.focus);

  try {
    return withStagedCleanup((stage) => {
      // How the diff reaches each CLI: Claude Code reads stdin, Codex gets it in the prompt (stdin),
      // Copilot and Antigravity read a staged file (their prompt is an argument, and Windows caps those at 32K).
      if (kind === 'claude') return runWorker(ctx, { prompt: reviewPrompt, input: diff });
      if (kind === 'copilot' || kind === 'agy') {
        const staged = stage(cwd, 'review-diff', '.patch', diff);
        // Headless agy denies shell commands (and then answers nothing), so it must not try `git diff` itself.
        const readHint =
          kind === 'agy'
            ? ' Read it with your file-reading tool; do not run shell or git commands, they are not allowed here.'
            : '';
        const prompt =
          `${reviewPrompt}\n\nRead the git diff from "${staged.relPath}" and review it thoroughly.${readHint} ` +
          'Do not modify any files. If you cannot read that file, reply with CANNOT_READ_DIFF on the first line.';
        return runWorker(ctx, { prompt });
      }
      return runWorker(ctx, { prompt: kind === 'codex' ? `${reviewPrompt}\n\n--- GIT DIFF ---\n${diff}` : reviewPrompt });
    });
  } catch (e) {
    return emitCliError(1, `ERROR: Review failed for "${providerName}": ${e.message}`);
  }
}

module.exports = { DEFAULT_MAX_DIFF_BYTES, runReviewMode };
