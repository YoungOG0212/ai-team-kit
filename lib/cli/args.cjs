'use strict';

const fs = require('fs');
const path = require('path');

/** Parse `run-cli <mode> [flags]` into `{ mode, opts }`; `--prompt-file` is read here, relative to `--cwd`. */
function parseCliArgs(argv) {
  const mode = argv[0] || 'status';
  const opts = {
    provider: '',
    profile: '',
    cwd: process.cwd(),
    ref: '',
    focus: '',
    prompt: '',
    promptFile: '',
    out: '',
    model: '',
    maxTurns: '',
    paths: [],
    scopes: [],
    revertOutOfScope: false,
    json: false,
    timeoutMs: 0,
    maxDiffBytes: null,
    resume: '',
    cwdGiven: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
      opts.cwdGiven = true;
    } else if (arg === '--resume' && argv[i + 1]) opts.resume = argv[++i];
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (arg === '--focus' && argv[i + 1]) opts.focus = argv[++i];
    else if (arg === '--prompt' && argv[i + 1] !== undefined) opts.prompt = argv[++i];
    else if (arg === '--prompt-file' && argv[i + 1]) opts.promptFile = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--max-turns' && argv[i + 1]) opts.maxTurns = argv[++i];
    else if (arg === '--path' && argv[i + 1]) opts.paths.push(argv[++i]);
    else if (arg === '--scope' && argv[i + 1]) opts.scopes.push(argv[++i]);
    else if (arg === '--revert-out-of-scope') opts.revertOutOfScope = true;
    else if (arg === '--allow-protected-cwd') opts.allowProtectedCwd = true;
    else if (arg === '--no-subagents') opts.noSubagents = true;
    else if (arg === '--allow-self-review') opts.allowSelfReview = true;
    else if (arg === '--host-model' && argv[i + 1]) opts.hostModel = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = parseInt(argv[++i], 10) || 0;
    else if (arg === '--max-diff-bytes' && argv[i + 1]) {
      const n = parseInt(argv[++i], 10);
      opts.maxDiffBytes = Number.isFinite(n) && n >= 0 ? n : null;
    }
  }

  opts.cwd = path.resolve(opts.cwd);
  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(path.resolve(opts.cwd, opts.promptFile), 'utf8');
  }
  return { mode, opts };
}

/** Flag combinations that make no sense for the mode. Returns an error message or null. */
function validateCliFlags(mode, opts) {
  if (opts.revertOutOfScope && !opts.scopes.length) {
    return 'ERROR: --revert-out-of-scope requires at least one --scope <path>.';
  }
  if (opts.scopes.length > 0 && mode !== 'delegate') {
    return `ERROR: --scope is only supported in delegate mode (not "${mode}").`;
  }
  if (opts.resume && mode !== 'ask' && mode !== 'delegate') {
    return (
      `ERROR: --resume is only supported in ask and delegate mode (not "${mode}"). ` +
      'A review always starts a fresh session; follow up on it with `ask --resume <id>`.'
    );
  }
  return null;
}

module.exports = { parseCliArgs, validateCliFlags };
