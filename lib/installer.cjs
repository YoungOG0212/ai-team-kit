'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findCommand, resolveEnvVar, getConfigDir, loadConfig, saveConfig, buildDefaultConfig } = require('./config.cjs');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const SKILLS_SRC_DIR = path.join(PACKAGE_ROOT, 'skills');
const INSTALL_MARKER = '.ai-team-kit-install.json';
const SUBSTITUTE_EXTENSIONS = new Set(['.md', '.txt']);

function getPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

function getRuntimeTargets(homeDir = os.homedir()) {
  return [
    {
      id: 'agents',
      name: 'Portable Agent Skills Standard (~/.agents/skills)',
      detectDir: path.join(homeDir, '.agents'),
      skillsDir: path.join(homeDir, '.agents', 'skills'),
      alwaysDefault: true,
      // Shared by several runtimes (Codex reads it natively), so the host is unknown here
      hostId: '',
    },
    {
      id: 'antigravity',
      name: 'Antigravity / Gemini (~/.gemini/config/skills)',
      detectDir: path.join(homeDir, '.gemini', 'config'),
      extraDetectDirs: [path.join(homeDir, '.gemini', 'antigravity')],
      skillsDir: path.join(homeDir, '.gemini', 'config', 'skills'),
      hostId: 'antigravity',
    },
    {
      id: 'claude',
      name: 'Claude Code (~/.claude/skills)',
      detectDir: path.join(homeDir, '.claude'),
      skillsDir: path.join(homeDir, '.claude', 'skills'),
      hostId: 'claude',
    },
    {
      id: 'codex',
      name: 'Codex CLI legacy dir (~/.codex/skills) — opt-in; current Codex reads ~/.agents/skills',
      detectDir: path.join(homeDir, '.codex'),
      skillsDir: path.join(homeDir, '.codex', 'skills'),
      hostId: 'codex',
      // Current Codex docs list ~/.agents/skills as the user scope (installed by default via `agents`).
      // Installing here too can show every skill twice, so only do it when explicitly requested.
      optIn: true,
    },
    {
      id: 'cursor',
      name: 'Cursor (~/.cursor/skills)',
      detectDir: path.join(homeDir, '.cursor'),
      skillsDir: path.join(homeDir, '.cursor', 'skills'),
      hostId: 'cursor',
    },
    {
      id: 'opencode',
      name: 'OpenCode (~/.config/opencode/skills)',
      detectDir: path.join(homeDir, '.config', 'opencode'),
      skillsDir: path.join(homeDir, '.config', 'opencode', 'skills'),
      hostId: 'opencode',
    },
    {
      id: 'windsurf',
      name: 'Windsurf (~/.codeium/windsurf/skills)',
      detectDir: path.join(homeDir, '.codeium', 'windsurf'),
      skillsDir: path.join(homeDir, '.codeium', 'windsurf', 'skills'),
      hostId: 'windsurf',
    },
    {
      id: 'cline',
      name: 'Cline (~/.cline/skills)',
      detectDir: path.join(homeDir, '.cline'),
      skillsDir: path.join(homeDir, '.cline', 'skills'),
      hostId: 'cline',
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot (~/.copilot/skills)',
      detectDir: path.join(homeDir, '.copilot'),
      skillsDir: path.join(homeDir, '.copilot', 'skills'),
      hostId: 'copilot',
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
  return all.filter(
    (t) =>
      t.alwaysDefault ||
      (!t.optIn && [t.detectDir, ...(t.extraDetectDirs || [])].some((d) => fs.existsSync(d)))
  );
}

function copyDirRecursive(src, dest, cliBinPath) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, cliBinPath);
    } else if (cliBinPath && SUBSTITUTE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      const content = fs.readFileSync(srcPath, 'utf8').replace(/\{\{AI_TEAM_CLI\}\}/g, () => cliBinPath);
      fs.writeFileSync(destPath, content, 'utf8');
    } else {
      fs.copyFileSync(srcPath, destPath); // binary-safe
    }
  }
}

function getSkillNames() {
  return fs
    .readdirSync(SKILLS_SRC_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

function resolveRuntimeDir(homeDir, configDir) {
  const effectiveConfigDir =
    configDir || (homeDir !== os.homedir() ? path.join(homeDir, '.config', 'ai-team-kit') : getConfigDir());
  return path.join(effectiveConfigDir, 'runtime');
}

/** A skill dir is ours if it carries the install marker, or (pre-marker installs) its SKILL.md points at our runtime. */
function isOurSkillDir(dir, runtimeDir) {
  if (fs.existsSync(path.join(dir, INSTALL_MARKER))) return true;
  try {
    const skillMd = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const cliEntry = path.join(runtimeDir, 'bin', 'cli.cjs').replace(/\\/g, '/');
    return skillMd.includes(cliEntry);
  } catch (_) {
    return false;
  }
}

function copyRuntimeFiles(runtimeDir) {
  for (const sub of ['bin', 'lib']) {
    const src = path.join(PACKAGE_ROOT, sub);
    const dest = path.join(runtimeDir, sub);
    fs.rmSync(dest, { recursive: true, force: true });
    copyDirRecursive(src, dest, null);
  }
  const pkgSrc = path.join(PACKAGE_ROOT, 'package.json');
  if (fs.existsSync(pkgSrc)) {
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.copyFileSync(pkgSrc, path.join(runtimeDir, 'package.json'));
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
  const runtimeDir = resolveRuntimeDir(homeDir, configDir);
  if (!dryRun) {
    copyRuntimeFiles(runtimeDir);
  }

  const cliEntry = path.join(runtimeDir, 'bin', 'cli.cjs').replace(/\\/g, '/');
  const cliCommand = `node "${cliEntry}"`;
  const skillNames = getSkillNames();
  const version = getPackageVersion();

  const actions = [];
  for (const target of selected) {
    // Bake the host runtime into every command so `run-cli review` can enforce cross-vendor review
    const targetCommand = target.hostId ? `${cliCommand} --host ${target.hostId}` : cliCommand;
    for (const skill of skillNames) {
      const src = path.join(SKILLS_SRC_DIR, skill);
      const dest = path.join(target.skillsDir, skill);
      actions.push({ target: target.id, skill, dest });
      if (!dryRun) {
        // Drop files removed in newer versions, but never wipe a same-named skill we did not install
        if (fs.existsSync(dest) && isOurSkillDir(dest, runtimeDir)) {
          fs.rmSync(dest, { recursive: true, force: true });
        }
        copyDirRecursive(src, dest, targetCommand);
        fs.writeFileSync(
          path.join(dest, INSTALL_MARKER),
          JSON.stringify({ installedBy: 'ai-team-kit', version, target: target.id }, null, 2) + '\n',
          'utf8'
        );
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

/**
 * Remove installed skills (only directories that are verifiably ours) from every known runtime,
 * plus the copied runtime. The user config is kept unless `removeConfig` is set.
 */
function uninstallKit({ dryRun = false, homeDir = os.homedir(), configDir = null, removeConfig = false } = {}) {
  const runtimeDir = resolveRuntimeDir(homeDir, configDir);
  const removed = [];
  const skipped = [];
  for (const target of getRuntimeTargets(homeDir)) {
    for (const skill of getSkillNames()) {
      const dest = path.join(target.skillsDir, skill);
      if (!fs.existsSync(dest)) continue;
      if (!isOurSkillDir(dest, runtimeDir)) {
        skipped.push(dest);
        continue;
      }
      removed.push(dest);
      if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
    }
  }
  if (fs.existsSync(runtimeDir)) {
    removed.push(runtimeDir);
    if (!dryRun) fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
  if (removeConfig) {
    const cfgPath = path.join(path.dirname(runtimeDir), 'config.json');
    if (fs.existsSync(cfgPath)) {
      removed.push(cfgPath);
      if (!dryRun) fs.rmSync(cfgPath, { force: true });
    }
  }
  return { removed, skipped, runtimeDir };
}

module.exports = {
  INSTALL_MARKER,
  getPackageVersion,
  resolveRuntimeDir,
  uninstallKit,
  getRuntimeTargets,
  detectTargets,
  detectEnvironment,
  installKit,
};
