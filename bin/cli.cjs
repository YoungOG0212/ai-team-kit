#!/usr/bin/env node
'use strict';

const { loadConfig, saveConfig, buildDefaultConfig, getActiveProfile } = require('../lib/config.cjs');
const { findProjectPolicy } = require('../lib/policy.cjs');
const { runCliMain } = require('../lib/run-cli.cjs');
const { runApiMain } = require('../lib/run-api.cjs');
const { installKit, detectEnvironment } = require('../lib/installer.cjs');

function printHelp() {
  console.log(`ai-team-kit — Portable multi-AI collaboration kit

Usage:
  ai-team-kit install [--targets antigravity,claude,cursor,...] [--dry-run]
  ai-team-kit init                      Initialize local ~/.config/ai-team-kit/config.json
  ai-team-kit profile [list|use <name>] Show or switch active profile (e.g. personal / work)
  ai-team-kit policy [--cwd <dir>]      Inspect active project .ai-team.json compliance policy
  ai-team-kit status [--profile <name>] Show detected CLIs, env vars, and active profile
  ai-team-kit run-cli <status|review|ask|delegate> [flags...]
  ai-team-kit run-api <status|chat|reason|batch> [flags...]
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'help';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    process.exitCode = 0;
    return;
  }

  if (cmd === 'init') {
    const existing = loadConfig();
    if (existing.exists && !argv.includes('--force')) {
      console.log(`Config already exists: ${existing.path} (pass --force to overwrite)`);
      process.exitCode = 0;
      return;
    }
    const saved = saveConfig(buildDefaultConfig());
    console.log(`Initialized config at: ${saved}`);
    process.exitCode = 0;
    return;
  }

  if (cmd === 'install') {
    let targets = [];
    const tIdx = argv.indexOf('--targets');
    if (tIdx !== -1 && argv[tIdx + 1]) {
      targets = argv[tIdx + 1].split(',').map((s) => s.trim()).filter(Boolean);
    }
    const dryRun = argv.includes('--dry-run');
    const res = installKit({ targets, dryRun });
    console.log(`ai-team-kit ${dryRun ? '(dry-run) ' : ''}install complete`);
    console.log('Runtime:', res.runtimeDir);
    console.log('Targets:', res.targets.join(', ') || '(none)');
    for (const a of res.actions) {
      console.log(`  [${a.target}] ${a.skill} -> ${a.dest}`);
    }
    console.log('Config:', res.configPath, res.configCreated ? '(created)' : '(existing)');
    process.exitCode = 0;
    return;
  }

  if (cmd === 'profile') {
    const sub = argv[1] || 'list';
    const { config, path: cfgPath } = loadConfig();
    if (sub === 'list') {
      console.log('Config:', cfgPath);
      console.log('Active profile:', config.activeProfile);
      for (const [name, p] of Object.entries(config.profiles || {})) {
        const mark = name === config.activeProfile ? '*' : ' ';
        console.log(` ${mark} ${name}: ${p.description || ''}`);
      }
      process.exitCode = 0;
      return;
    }
    if (sub === 'use' && argv[2]) {
      const target = argv[2];
      if (!config.profiles?.[target]) {
        console.error(`ERROR: Profile "${target}" not found.`);
        process.exitCode = 2;
        return;
      }
      config.activeProfile = target;
      saveConfig(config);
      console.log(`Switched active profile to "${target}" (${cfgPath})`);
      process.exitCode = 0;
      return;
    }
    console.error('Usage: ai-team-kit profile [list|use <name>]');
    process.exitCode = 2;
    return;
  }

  if (cmd === 'policy') {
    const cwdIdx = argv.indexOf('--cwd');
    const cwd = cwdIdx !== -1 && argv[cwdIdx + 1] ? argv[cwdIdx + 1] : process.cwd();
    const found = findProjectPolicy(cwd);
    if (!found) {
      console.log(`No .ai-team.json policy found for ${cwd} (all configured providers allowed).`);
      process.exitCode = 0;
      return;
    }
    if (found.parseError) {
      console.error(`[POLICY_BLOCKED] Malformed policy file ${found.path}: ${found.parseError}`);
      process.exitCode = 43;
      return;
    }
    console.log(`Active policy: ${found.path}`);
    console.log(JSON.stringify(found.policy, null, 2));
    process.exitCode = 0;
    return;
  }

  if (cmd === 'status') {
    const profIdx = argv.indexOf('--profile');
    const overrideProfile = profIdx !== -1 ? argv[profIdx + 1] : '';
    const { config, path: cfgPath, exists } = loadConfig();
    const { name, profile } = getActiveProfile(config, overrideProfile);
    const env = detectEnvironment();
    console.log('Config file:', cfgPath, exists ? '(loaded)' : '(default — run `ai-team-kit init` to save)');
    console.log('Active profile:', name);
    console.log('Default CLI provider:', profile.defaultCliProvider);
    console.log('Default API provider:', profile.defaultApiProvider);
    console.log('Detected CLIs:', JSON.stringify(env.clis));
    console.log('Detected Env Vars:', JSON.stringify(env.envVars));
    process.exitCode = 0;
    return;
  }

  if (cmd === 'run-cli') {
    process.exitCode = runCliMain(argv.slice(1));
    return;
  }

  if (cmd === 'run-api') {
    process.exitCode = await runApiMain(argv.slice(1));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exitCode = 1;
});
