'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findCommand, resolveEnvVar, getConfigDir, loadConfig, saveConfig, buildDefaultConfig } = require('./config.cjs');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const SKILLS_SRC_DIR = path.join(PACKAGE_ROOT, 'skills');

function getRuntimeTargets(homeDir = os.homedir()) {
  return [
    {
      id: 'agents',
      name: 'Portable Agent Skills Standard (~/.agents/skills)',
      detectDir: path.join(homeDir, '.agents'),
      skillsDir: path.join(homeDir, '.agents', 'skills'),
      alwaysDefault: true,
    },
    {
      id: 'antigravity',
      name: 'Antigravity / Gemini (~/.gemini/config/skills)',
      detectDir: path.join(homeDir, '.gemini', 'config'),
      skillsDir: path.join(homeDir, '.gemini', 'config', 'skills'),
    },
    {
      id: 'claude',
      name: 'Claude Code (~/.claude/skills)',
      detectDir: path.join(homeDir, '.claude'),
      skillsDir: path.join(homeDir, '.claude', 'skills'),
    },
    {
      id: 'codex',
      name: 'Codex CLI (~/.codex/skills)',
      detectDir: path.join(homeDir, '.codex'),
      skillsDir: path.join(homeDir, '.codex', 'skills'),
    },
    {
      id: 'cursor',
      name: 'Cursor (~/.cursor/skills)',
      detectDir: path.join(homeDir, '.cursor'),
      skillsDir: path.join(homeDir, '.cursor', 'skills'),
    },
    {
      id: 'opencode',
      name: 'OpenCode (~/.config/opencode/skills)',
      detectDir: path.join(homeDir, '.config', 'opencode'),
      skillsDir: path.join(homeDir, '.config', 'opencode', 'skills'),
    },
    {
      id: 'windsurf',
      name: 'Windsurf (~/.codeium/windsurf/skills)',
      detectDir: path.join(homeDir, '.codeium', 'windsurf'),
      skillsDir: path.join(homeDir, '.codeium', 'windsurf', 'skills'),
    },
    {
      id: 'cline',
      name: 'Cline (~/.cline/skills)',
      detectDir: path.join(homeDir, '.cline'),
      skillsDir: path.join(homeDir, '.cline', 'skills'),
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot (~/.copilot/skills)',
      detectDir: path.join(homeDir, '.copilot'),
      skillsDir: path.join(homeDir, '.copilot', 'skills'),
    },
  ];
}

function detectTargets(homeDir = os.homedir(), requestedIds = []) {
  const all = getRuntimeTargets(homeDir);
  if (requestedIds.length) {
    const validIds = new Set(all.map((t) => t.id));
    const unknown = requestedIds.filter((id) => !validIds.has(id));
    if (unknown.length) {
      throw new Error(`Unknown target(s): ${unknown.join(', ')}. Valid: ${[...validIds].join(', ')}`);
    }
    return all.filter((t) => requestedIds.includes(t.id));
  }
  return all.filter((t) => t.alwaysDefault || fs.existsSync(t.detectDir));
}

function copyDirRecursive(src, dest, cliBinPath) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, cliBinPath);
    } else {
      let content = fs.readFileSync(srcPath, 'utf8');
      if (cliBinPath) {
        content = content.replace(/\{\{AI_TEAM_CLI\}\}/g, () => cliBinPath);
      }
      fs.writeFileSync(destPath, content, 'utf8');
    }
  }
}

function copyRuntimeFiles(runtimeDir) {
  for (const sub of ['bin', 'lib']) {
    const src = path.join(PACKAGE_ROOT, sub);
    const dest = path.join(runtimeDir, sub);
    fs.rmSync(dest, { recursive: true, force: true });
    copyDirRecursive(src, dest, null);
  }
}

function detectEnvironment() {
  return {
    clis: {
      claude: Boolean(findCommand('claude')),
      codex: Boolean(findCommand('codex')),
      copilot: Boolean(findCommand('copilot')),
      agy: Boolean(findCommand('agy')),
      gemini: Boolean(findCommand('gemini')),
      opencode: Boolean(findCommand('opencode')),
    },
    envVars: {
      DEEPSEEK_API_KEY: Boolean(resolveEnvVar('DEEPSEEK_API_KEY')),
      OPENAI_API_KEY: Boolean(resolveEnvVar('OPENAI_API_KEY')),
      OPENROUTER_API_KEY: Boolean(resolveEnvVar('OPENROUTER_API_KEY')),
      COMPANY_LLM_API_KEY: Boolean(resolveEnvVar('COMPANY_LLM_API_KEY')),
    },
  };
}

function installKit({ targets = [], dryRun = false, initConfig = true, homeDir = os.homedir(), configDir = null } = {}) {
  const selected = detectTargets(homeDir, targets);
  // Copy runtime (bin/ + lib/) to a stable directory so `npx` cache cleanup never breaks installed skills
  const effectiveConfigDir = configDir || (homeDir !== os.homedir() ? path.join(homeDir, '.config', 'ai-team-kit') : getConfigDir());
  const runtimeDir = path.join(effectiveConfigDir, 'runtime');
  if (!dryRun) {
    copyRuntimeFiles(runtimeDir);
  }

  const cliEntry = path.join(runtimeDir, 'bin', 'cli.cjs').replace(/\\/g, '/');
  const cliCommand = `node "${cliEntry}"`;
  const skillNames = fs
    .readdirSync(SKILLS_SRC_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const actions = [];
  for (const target of selected) {
    for (const skill of skillNames) {
      const src = path.join(SKILLS_SRC_DIR, skill);
      const dest = path.join(target.skillsDir, skill);
      actions.push({ target: target.id, skill, dest });
      if (!dryRun) {
        copyDirRecursive(src, dest, cliCommand);
      }
    }
  }

  let configPath = null;
  let configCreated = false;
  if (initConfig) {
    const existing = loadConfig();
    configPath = existing.path;
    if (!existing.exists && !dryRun) {
      saveConfig(buildDefaultConfig());
      configCreated = true;
    }
  }

  return {
    packageRoot: PACKAGE_ROOT,
    runtimeDir,
    cliCommand,
    detectedEnv: detectEnvironment(),
    targets: selected.map((t) => t.id),
    actions,
    configPath,
    configCreated,
  };
}

module.exports = {
  getRuntimeTargets,
  detectTargets,
  detectEnvironment,
  installKit,
};
