'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { findCommand, resolveSpawnTarget, loadConfig, getActiveProfile } = require('./config.cjs');
const { checkProviderPolicy } = require('./policy.cjs');

const EXCLUDE_DIFF_SPECS = [
  ':(exclude)*package-lock.json',
  ':(exclude)*pnpm-lock.yaml',
  ':(exclude)*yarn.lock',
  ':(exclude)*.lock',
  ':(exclude)*.min.js',
  ':(exclude)*.min.css',
  ':(exclude)*.map',
];

function isQuotaError(text) {
  return /\b(429\b[^\n]*(too many|rate[_ -]?limit)|rate[_ -]?limit|usage[_ -]?limit|quota[_ -]?exceeded|insufficient[_ ]?balance|hit your limit|out of extra usage)\b/i.test(
    text || ''
  );
}

function buildCliEnv(kind) {
  const env = { ...process.env };
  if (kind === 'claude' && process.platform === 'win32' && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'D:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        env.CLAUDE_CODE_GIT_BASH_PATH = c;
        break;
      }
    }
  }
  return env;
}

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
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (arg === '--focus' && argv[i + 1]) opts.focus = argv[++i];
    else if (arg === '--prompt' && argv[i + 1] !== undefined) opts.prompt = argv[++i];
    else if (arg === '--prompt-file' && argv[i + 1]) opts.promptFile = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--max-turns' && argv[i + 1]) opts.maxTurns = argv[++i];
    else if (arg === '--path' && argv[i + 1]) opts.paths.push(argv[++i]);
  }

  const resolvedCwd = path.resolve(opts.cwd);
  opts.cwd = resolvedCwd;
  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(path.resolve(resolvedCwd, opts.promptFile), 'utf8');
  }
  return { mode, opts };
}

function spawnWorker(bin, args, { cwd, input, env, timeoutMs = 300000 }) {
  const target = resolveSpawnTarget(bin, args);
  return spawnSync(target.file, target.args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function finishResult(res, cwd, outPath, providerName) {
  if (res.error) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.error.code === 'ETIMEDOUT') {
      process.stderr.write(`[TIMEOUT] CLI provider "${providerName}" timed out.\n`);
      return 124;
    }
    process.stderr.write(`ERROR: Failed to execute "${providerName}": ${res.error.message}\n`);
    return 1;
  }

  if (outPath && res.stdout) {
    const abs = path.resolve(cwd, outPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, res.stdout, 'utf8');
    console.log(`Wrote output to ${abs}`);
  } else if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) process.stderr.write(res.stderr);

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0 && isQuotaError(combined)) {
    process.stderr.write(`\n[QUOTA_EXCEEDED] CLI provider "${providerName}" hit a rate/usage limit.\n`);
    return 42;
  }
  return res.status ?? 1;
}

function buildUntrackedDiff(cwd, paths) {
  const pathArgs = ['--', ...(paths.length ? paths : ['.']), ...EXCLUDE_DIFF_SPECS];
  let files = [];
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', ...pathArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (_) {
    return '';
  }

  const chunks = [];
  for (const rel of files) {
    const abs = path.join(cwd, rel);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue; // skip binary files
      const lines = buf.toString('utf8').split(/\r?\n/);
      chunks.push(
        `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` +
          lines.map((l) => `+${l}`).join('\n')
      );
    } catch (_) {}
  }
  return chunks.join('\n');
}

function readGitDiff(cwd, ref, paths) {
  const pathArgs = ['--', ...(paths.length ? paths : ['.']), ...EXCLUDE_DIFF_SPECS];
  if (ref) {
    return execFileSync('git', ['diff', ref, ...pathArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  const unstaged = execFileSync('git', ['diff', ...pathArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const staged = execFileSync('git', ['diff', '--cached', ...pathArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const untracked = buildUntrackedDiff(cwd, paths);
  return [staged, unstaged, untracked].filter(Boolean).join('\n');
}

function buildProviderCommand(kind, mode, { prompt, model, maxTurns, providerCfg = {} }) {
  const effectiveModel = model || providerCfg.defaultModel || '';

  if (kind === 'claude') {
    if (mode === 'status') {
      const args = ['-p', 'Reply with exactly one word: READY', '--output-format', 'text'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'review') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'plan',
        '--max-turns', String(maxTurns || providerCfg.defaultReviewMaxTurns || 3),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'ask') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'plan',
        '--max-turns', String(maxTurns || providerCfg.defaultAskMaxTurns || 6),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'delegate') {
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--permission-mode', 'acceptEdits',
        '--max-turns', String(maxTurns || providerCfg.defaultDelegateMaxTurns || 15),
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
  }

  if (kind === 'codex') {
    if (mode === 'status') {
      const args = ['exec', '-s', 'read-only'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: 'Reply with exactly one word: READY\n' };
    }
    if (mode === 'review' || mode === 'ask') {
      const args = ['exec', '-s', 'read-only'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: prompt };
    }
    if (mode === 'delegate') {
      const args = ['exec', '-s', 'workspace-write'];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('-');
      return { args, stdin: prompt };
    }
  }

  if (kind === 'copilot') {
    if (mode === 'status') {
      const args = ['-p', 'Reply with exactly one word: READY'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'review' || mode === 'ask') {
      const args = ['-p', prompt, '--deny-tool', 'write', '--deny-tool', 'shell'];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
    if (mode === 'delegate') {
      const args = ['-p', prompt];
      if (effectiveModel) args.push('--model', effectiveModel);
      return { args, stdin: undefined };
    }
  }

  throw new Error(`Unsupported CLI kind "${kind}" or mode "${mode}". Supported kinds: claude, codex, copilot.`);
}

function runCliMain(argv) {
  const { mode, opts } = parseCliArgs(argv);
  const { config } = loadConfig();
  const { name: profileName, profile } = getActiveProfile(config, opts.profile);
  const providerName = opts.provider || profile.defaultCliProvider || 'claude';
  const providerCfg = profile.cliProviders?.[providerName];

  if (!providerCfg) {
    console.error(
      `ERROR: CLI provider "${providerName}" is not configured in profile "${profileName}". ` +
        `Available: ${Object.keys(profile.cliProviders || {}).join(', ') || '(none)'}`
    );
    return 2;
  }

  const cwd = opts.cwd;

  // Enforce project-level compliance policy BEFORE any CLI spawn (including status)
  const check = checkProviderPolicy({
    cwd,
    extraPaths: opts.promptFile ? [opts.promptFile] : [],
    providerName,
    providerConfig: providerCfg,
  });
  if (!check.allowed) {
    console.error(`[POLICY_BLOCKED] ${check.reason}`);
    return 43;
  }

  const bin = findCommand(providerCfg.command || providerName);
  if (!bin) {
    console.error(`ERROR: CLI executable "${providerCfg.command || providerName}" not found in PATH.`);
    return 2;
  }

  const kind = providerCfg.kind || providerName;
  const env = buildCliEnv(kind);

  if (mode === 'status') {
    const ver = spawnWorker(bin, ['--version'], { cwd, env, timeoutMs: 15000 });
    console.log('Profile:', profileName);
    console.log('CLI Provider:', providerName, `(${kind})`);
    console.log('Binary:', bin);
    console.log('Version:', (ver.stdout || ver.stderr || '').trim());
    const cmdSpec = buildProviderCommand(kind, 'status', { providerCfg });
    const probe = spawnWorker(bin, cmdSpec.args, { cwd, env, input: cmdSpec.stdin, timeoutMs: 45000 });
    if (!probe.error && probe.status === 0 && /READY/i.test(probe.stdout || '')) {
      console.log('Auth status: OK (authenticated and ready)');
      return 0;
    }
    console.log(`Auth status: NOT READY (exit ${probe.status ?? 'error'})`);
    if (probe.error) console.log('ERROR:', probe.error.message);
    if (probe.stdout) console.log('STDOUT:', probe.stdout.trim());
    if (probe.stderr) console.log('STDERR:', probe.stderr.trim());
    return isQuotaError(`${probe.stdout}\n${probe.stderr}`) ? 42 : 1;
  }

  if (mode === 'review') {
    let diff = '';
    try {
      diff = readGitDiff(cwd, opts.ref, opts.paths);
    } catch (e) {
      console.error(`ERROR: Failed to read git diff in ${cwd}: ${e.message}`);
      return 1;
    }
    if (!diff.trim()) {
      console.log('No git diff changes found to review in ' + cwd);
      return 0;
    }
    const reviewPrompt = [
      'You are performing a strict second-opinion code review for a peer coding agent.',
      'Focus ONLY on real bugs, logic errors, edge cases, race conditions, security vulnerabilities, or regressions.',
      'Skip trivial style nits. For each finding, cite the file/line, explain the concrete failure scenario, and suggest a minimal fix.',
      opts.focus ? `Additional focus: ${opts.focus}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    let tempDiffFile = null;
    let createdAiDir = false;
    try {
      let promptForKind = reviewPrompt;
      if (kind === 'codex') {
        promptForKind = `${reviewPrompt}\n\n--- GIT DIFF ---\n${diff}`;
      } else if (kind === 'copilot') {
        // Write diff to a temporary file inside cwd/.ai/ to avoid Windows 32K argv limit
        const aiDir = path.join(cwd, '.ai');
        if (!fs.existsSync(aiDir)) {
          fs.mkdirSync(aiDir, { recursive: true });
          createdAiDir = true;
        }
        tempDiffFile = path.join(aiDir, `review-diff-${process.pid}-${Date.now()}.patch`);
        fs.writeFileSync(tempDiffFile, diff, 'utf8');
        const relDiff = path.relative(cwd, tempDiffFile).replace(/\\/g, '/');
        promptForKind = `${reviewPrompt}\n\nRead the git diff from "${relDiff}" and review it thoroughly. Do not modify any files.`;
      }

      const cmdSpec = buildProviderCommand(kind, 'review', {
        prompt: promptForKind,
        model: opts.model,
        maxTurns: opts.maxTurns,
        providerCfg,
      });
      const res = spawnWorker(bin, cmdSpec.args, {
        cwd,
        env,
        input: kind === 'claude' ? diff : cmdSpec.stdin,
        timeoutMs: 300000,
      });
      return finishResult(res, cwd, opts.out, providerName);
    } finally {
      if (tempDiffFile) {
        try {
          fs.rmSync(tempDiffFile, { force: true });
        } catch (_) {}
      }
      if (createdAiDir) {
        try {
          const aiDir = path.join(cwd, '.ai');
          if (fs.existsSync(aiDir) && fs.readdirSync(aiDir).length === 0) {
            fs.rmdirSync(aiDir);
          }
        } catch (_) {}
      }
    }
  }

  if (mode === 'ask' || mode === 'delegate') {
    if (!opts.prompt) {
      console.error(`ERROR: --prompt or --prompt-file is required for ${mode} mode.`);
      return 2;
    }
    const cmdSpec = buildProviderCommand(kind, mode, {
      prompt: opts.prompt,
      model: opts.model,
      maxTurns: opts.maxTurns,
      providerCfg,
    });
    const res = spawnWorker(bin, cmdSpec.args, {
      cwd,
      env,
      input: cmdSpec.stdin,
      timeoutMs: mode === 'delegate' ? 600000 : 300000,
    });
    return finishResult(res, cwd, opts.out, providerName);
  }

  console.error(`Unknown mode: ${mode}. Expected: status | review | ask | delegate`);
  return 2;
}

module.exports = {
  EXCLUDE_DIFF_SPECS,
  isQuotaError,
  buildProviderCommand,
  parseCliArgs,
  runCliMain,
};
