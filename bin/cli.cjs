#!/usr/bin/env node
'use strict';

const { loadConfig, saveConfig, buildDefaultConfig, getActiveProfile } = require('../lib/config.cjs');
const path = require('path');
const { findProjectPolicies, findNestedPolicyFiles } = require('../lib/policy.cjs');
const { runCliMain } = require('../lib/run-cli.cjs');
const { runApiMain } = require('../lib/run-api.cjs');
const { installKit, uninstallKit, detectEnvironment } = require('../lib/installer.cjs');
const { runDoctor, formatDoctorReport } = require('../lib/doctor.cjs');
const { startRun, finishRun, readRuns, formatRuns, getRunsPath } = require('../lib/runlog.cjs');
const { listSessions, formatSessions, getSessionsPath } = require('../lib/sessions.cjs');

function printHelp() {
  console.log(`ai-team-kit — Portable multi-AI collaboration kit

Usage:
  ai-team-kit [--host <runtime>] <command> ...
  ai-team-kit install [--targets agents,antigravity,claude,codex,cursor,...] [--dry-run]
  ai-team-kit uninstall [--dry-run] [--remove-config]
  ai-team-kit init                      Initialize local ~/.config/ai-team-kit/config.json
  ai-team-kit doctor [--cwd <dir>] [--profile <name>] [--json]
                                        Run full environment, skills, runtime, and policy health check
  ai-team-kit profile [list|use <name>] Show or switch active profile (e.g. personal / work)
  ai-team-kit policy [--cwd <dir>] [--json]
                                        Inspect every .ai-team.json policy that applies to <dir>
  ai-team-kit status [--profile <name>] [--json]
                                        Show detected CLIs, env vars, and active profile
  ai-team-kit run-cli <status|review|ask|delegate> [--scope <path>] [--revert-out-of-scope] [--no-subagents]
                      [--resume <id|last>] [--host-model <model>] [--allow-self-review] [--json] [flags...]
  ai-team-kit run-api <status|chat|reason|batch> [--json] [flags...]
  ai-team-kit runs [--limit <n>] [--json]
                                        Show the last runs from the local log (runs.jsonl; --limit 0 = all)
  ai-team-kit sessions [--limit <n>] [--json]
                                        List worker sessions that \`run-cli ask|delegate --resume\` can continue

Global:
  --host <runtime>   Host agent runtime (claude, codex, antigravity, ...). Installed skills pass this
                     automatically so \`run-cli review\` never picks a same-vendor reviewer.
                     Can also be set via AI_TEAM_HOST. Multi-model hosts (copilot, cursor, ...) also
                     pass \`run-cli review --host-model <model>\` (or AI_TEAM_HOST_MODEL).

Exit codes: 0 ok, 1 error, 2 usage/config error (incl. [SELF_REVIEW_BLOCKED]), 42 [QUOTA_EXCEEDED], 43 [POLICY_BLOCKED], 44 [SCOPE_VIOLATION], 124 timeout
`);
}

// Commands that existed once, with the release that removed them, so old scripts get a clear answer.
const REMOVED_COMMANDS = {
  eval: '`ai-team-kit eval` has been removed (since 1.4.1) to keep the kit focused on delegation, review and guardrails. ' +
    'See CHANGELOG.md. `ai-team-kit runs` still shows the run log.',
};

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return '';
  const next = argv[idx + 1];
  return next && !next.startsWith('--') ? next : '';
}

function extractGlobalFlags(rawArgv) {
  const argv = [...rawArgv];
  // Global flags are only recognized before the command name
  while (argv[0] === '--host') {
    if (argv[1] && !argv[1].startsWith('-')) {
      process.env.AI_TEAM_HOST = argv[1];
      argv.splice(0, 2);
    } else {
      argv.splice(0, 1);
    }
  }
  return argv;
}

async function main() {
  const argv = extractGlobalFlags(process.argv.slice(2));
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
    const rawTargets = readFlagValue(argv, '--targets');
    const targets = rawTargets ? rawTargets.split(',').map((s) => s.trim()).filter(Boolean) : [];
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

  if (cmd === 'uninstall') {
    const dryRun = argv.includes('--dry-run');
    const res = uninstallKit({ dryRun, removeConfig: argv.includes('--remove-config') });
    console.log(`ai-team-kit ${dryRun ? '(dry-run) ' : ''}uninstall complete`);
    for (const p of res.removed) console.log(`  removed ${p}`);
    for (const p of res.skipped) console.log(`  kept ${p} (not installed by ai-team-kit)`);
    if (!res.removed.length) console.log('  nothing to remove');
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

  if (cmd === 'doctor') {
    const cwd = readFlagValue(argv, '--cwd') || process.cwd();
    const overrideProfile = readFlagValue(argv, '--profile');
    const asJson = argv.includes('--json');
    const report = runDoctor({ cwd, overrideProfile });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'policy') {
    const cwd = readFlagValue(argv, '--cwd') || process.cwd();
    const asJson = argv.includes('--json');
    const scanWarnings = [];
    const policies = findProjectPolicies(cwd);
    const nested = findNestedPolicyFiles(cwd, {
      warn: (m) => {
        scanWarnings.push(m);
        if (!asJson) console.error(m);
      },
    })
      .map((p) => findProjectPolicies(path.dirname(p))[0])
      .filter(Boolean);
    const broken = [...policies, ...nested].some((f) => Boolean(f.parseError));
    if (asJson) {
      console.log(
        JSON.stringify({
          ok: !broken,
          exitCode: broken ? 43 : 0,
          cwd: path.resolve(cwd),
          ancestor: policies,
          nested,
          warnings: scanWarnings,
        })
      );
      process.exitCode = broken ? 43 : 0;
      return;
    }
    if (!policies.length && !nested.length) {
      console.log(`No .ai-team.json policy found for ${cwd} (all configured providers allowed).`);
      process.exitCode = 0;
      return;
    }
    const printPolicy = (found) => {
      if (found.parseError) {
        console.error(`[POLICY_BLOCKED] Malformed policy file ${found.path}: ${found.parseError}`);
        return;
      }
      console.log(`\n# ${found.path}`);
      console.log(JSON.stringify(found.policy, null, 2));
    };
    if (policies.length) {
      console.log(`${policies.length} policy file(s) apply to ${cwd} (all are enforced; nearest first):`);
      policies.forEach(printPolicy);
    }
    if (nested.length) {
      console.log(
        `\n${nested.length} policy file(s) in subfolders of ${cwd} (also enforced for run-cli, ` +
          'and for run-api when a --file / --context-file is inside that folder):'
      );
      nested.forEach(printPolicy);
    }
    process.exitCode = broken ? 43 : 0;
    return;
  }

  if (cmd === 'status') {
    const overrideProfile = readFlagValue(argv, '--profile');
    const asJson = argv.includes('--json');
    const { config, path: cfgPath, exists } = loadConfig();
    const { name, profile } = getActiveProfile(config, overrideProfile);
    const env = detectEnvironment();
    if (asJson) {
      console.log(
        JSON.stringify({
          ok: true,
          exitCode: 0,
          configPath: cfgPath,
          configExists: exists,
          activeProfile: name,
          host: process.env.AI_TEAM_HOST || null,
          hostModel: process.env.AI_TEAM_HOST_MODEL || null,
          defaultCliProvider: profile.defaultCliProvider,
          defaultApiProvider: profile.defaultApiProvider,
          clis: env.clis,
          envVars: env.envVars,
        })
      );
      process.exitCode = 0;
      return;
    }
    console.log('Config file:', cfgPath, exists ? '(loaded)' : '(default — run `ai-team-kit init` to save)');
    console.log('Active profile:', name);
    console.log('Host runtime:', process.env.AI_TEAM_HOST || '(unknown — pass --host or set AI_TEAM_HOST)');
    console.log('Default CLI provider:', profile.defaultCliProvider);
    console.log('Default API provider:', profile.defaultApiProvider);
    console.log('Detected CLIs:', JSON.stringify(env.clis));
    console.log('Detected Env Vars:', JSON.stringify(env.envVars));
    process.exitCode = 0;
    return;
  }

  if (cmd === 'run-cli' || cmd === 'run-api') {
    startRun(cmd, argv.slice(1));
    let code = 1;
    try {
      code = cmd === 'run-cli' ? runCliMain(argv.slice(1)) : await runApiMain(argv.slice(1));
    } finally {
      finishRun(code);
    }
    process.exitCode = code;
    return;
  }

  if (cmd === 'runs') {
    const rest = argv.slice(1);
    const limitRaw = readFlagValue(rest, '--limit');
    const limit = limitRaw ? parseInt(limitRaw, 10) : 20;
    const rows = readRuns(Number.isFinite(limit) ? limit : 20);
    if (rest.includes('--json')) {
      console.log(JSON.stringify({ ok: true, exitCode: 0, file: getRunsPath(), runs: rows }));
    } else {
      console.log(formatRuns(rows));
    }
    process.exitCode = 0;
    return;
  }

  if (cmd === 'sessions') {
    const rest = argv.slice(1);
    const limitRaw = readFlagValue(rest, '--limit');
    const limit = limitRaw ? parseInt(limitRaw, 10) : 20;
    const rows = listSessions(Number.isFinite(limit) ? limit : 20);
    if (rest.includes('--json')) {
      console.log(JSON.stringify({ ok: true, exitCode: 0, file: getSessionsPath(), sessions: rows }));
    } else {
      console.log(formatSessions(rows));
    }
    process.exitCode = 0;
    return;
  }

  if (Object.prototype.hasOwnProperty.call(REMOVED_COMMANDS, cmd)) {
    console.error(`ERROR: ${REMOVED_COMMANDS[cmd]}`);
    process.exitCode = 2;
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err) => {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, exitCode: 1, error: err.message }));
  } else {
    console.error('FATAL:', err.message);
  }
  process.exitCode = 1;
});
