'use strict';

const fs = require('fs');
const path = require('path');

/** Parse `run-api <mode> [flags]` into `{ mode, opts }`; `--prompt-file` is read here, relative to `--cwd`. */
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
      opts.files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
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

  opts.cwd = path.resolve(opts.cwd);
  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(path.resolve(opts.cwd, opts.promptFile), 'utf8');
  }
  return { mode, opts };
}

/** The model a run uses: `--model`, else `reasonModel` for `reason`, else the provider's `defaultModel`. */
function resolveApiModel(mode, opts, providerCfg) {
  if (opts.model) return opts.model;
  return mode === 'reason' ? providerCfg?.reasonModel || providerCfg?.defaultModel : providerCfg?.defaultModel;
}

module.exports = { parseApiArgs, resolveApiModel };
