'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function getConfigDir() {
  if (process.env.AI_TEAM_CONFIG_DIR) {
    return path.resolve(process.env.AI_TEAM_CONFIG_DIR);
  }
  return path.join(os.homedir(), '.config', 'ai-team-kit');
}

function getConfigPath() {
  return path.join(getConfigDir(), 'config.json');
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

const REGISTRY_ENV_HIVES = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
];
const registryEnvCache = new Map();

/** All string values of one registry environment hive (names lower-cased), read once per process. */
function readRegistryEnv(hive) {
  if (registryEnvCache.has(hive)) return registryEnvCache.get(hive);
  const values = new Map();
  try {
    const regOut = execFileSync('reg.exe', ['query', hive], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of regOut.split(/\r?\n/)) {
      const m = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/);
      if (m && m[2].trim()) values.set(m[1].toLowerCase(), m[2].trim());
    }
  } catch (_) {}
  registryEnvCache.set(hive, values);
  return values;
}

/**
 * Value of an environment variable, also checking the Windows registry so a key saved with `setx`
 * after the host agent started is still found.
 */
function resolveEnvVar(name) {
  if (!name) return '';
  if (process.env[name] && String(process.env[name]).trim()) {
    return String(process.env[name]).trim();
  }
  if (process.platform === 'win32' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    for (const hive of REGISTRY_ENV_HIVES) {
      const value = readRegistryEnv(hive).get(name.toLowerCase());
      if (value) return value;
    }
  }
  return '';
}

/**
 * Pure-Node cross-platform PATH lookup (works without `which` on minimal Linux containers,
 * and prioritizes `.exe` over `.cmd` and skips extensionless shims on Windows).
 */
function findCommand(cmd) {
  if (!cmd) return null;
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) return cmd;

  if (process.platform === 'win32' && cmd === 'claude') {
    const localClaude = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
    if (fs.existsSync(localClaude)) return localClaude;
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);

  if (process.platform === 'win32') {
    const hasExt = Boolean(path.extname(cmd));
    const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat', '.com'];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, cmd + ext);
        if (fs.existsSync(candidate)) {
          try {
            if (fs.statSync(candidate).isFile()) return candidate;
          } catch (_) {}
        }
      }
    }
    return null;
  }

  for (const dir of pathDirs) {
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {}
  }
  return null;
}

/**
 * On Windows, Node >= 18.20.2 rejects spawning `.cmd` without `shell: true` (CVE-2024-27980).
 * Parse npm `.cmd` shims to invoke `node <script.js>` directly without `shell: true` (zero command injection).
 */
function resolveSpawnTarget(bin, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    try {
      const content = fs.readFileSync(bin, 'utf8');
      const match = content.match(/"%dp0%\\([^"]+\.(?:c?js|mjs))"/i);
      if (match) {
        const scriptPath = path.resolve(path.dirname(bin), match[1]);
        if (fs.existsSync(scriptPath)) {
          return { file: process.execPath, args: [scriptPath, ...args] };
        }
      }
    } catch (_) {}
  }
  return { file: bin, args };
}

function buildDefaultConfig() {
  return {
    activeProfile: 'personal',
    profiles: {
      personal: {
        description: 'Personal multi-AI setup (CLI primary + OpenAI-compatible low-cost API)',
        defaultCliProvider: 'claude',
        defaultApiProvider: 'deepseek',
        cliProviders: {
          claude: {
            kind: 'claude',
            command: 'claude',
            vendor: 'anthropic',
            external: true,
            defaultReviewMaxTurns: 6,
            defaultAskMaxTurns: 6,
            defaultDelegateMaxTurns: 15,
          },
          codex: {
            kind: 'codex',
            command: 'codex',
            vendor: 'openai',
            external: true,
          },
          // Antigravity CLI also offers Claude models: pin a Gemini one so it is a real second vendor.
          // Slugs: `agy models`.
          agy: {
            kind: 'agy',
            command: 'agy',
            defaultModel: 'gemini-4-neon-high',
            // A high-effort Gemini review of a mid-sized diff can take over the 5-minute default.
            timeoutMs: 900000,
            external: true,
          },
        },
        apiProviders: {
          deepseek: {
            baseUrl: 'https://api.deepseek.com',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            defaultModel: 'deepseek-flash',
            reasonModel: 'deepseek-flash',
            requestBody: { thinking: { type: 'disabled' } },
            reasonRequestBody: { thinking: { type: 'enabled' } },
            external: true,
          },
          ollama: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKeyEnv: '',
            defaultModel: 'qwen2.5-coder:14b',
            reasonModel: 'deepseek-r1:14b',
            external: false,
          },
        },
      },
      work: {
        description: 'Work profile (company proxy by default; pair with .ai-team.json for policy enforcement)',
        defaultCliProvider: 'claude',
        defaultApiProvider: 'company-proxy',
        cliProviders: {
          claude: {
            kind: 'claude',
            command: 'claude',
            vendor: 'anthropic',
            external: true,
            defaultReviewMaxTurns: 6,
            defaultAskMaxTurns: 6,
            defaultDelegateMaxTurns: 15,
          },
        },
        apiProviders: {
          'company-proxy': {
            baseUrl: 'https://llm-proxy.internal.example/v1',
            apiKeyEnv: 'COMPANY_LLM_API_KEY',
            defaultModel: 'gpt-6-luna',
            reasonModel: 'gpt-5.6-sol',
            external: false,
          },
        },
      },
      'work-copilot': {
        description: 'Company setup using only a GitHub Copilot subscription (multi-model via --model) + optional local Ollama',
        defaultCliProvider: 'copilot-coder',
        defaultApiProvider: 'ollama',
        cliProviders: {
          'copilot-coder': {
            kind: 'copilot',
            command: 'copilot',
            defaultModel: 'claude-sonnet-5.5',
            external: true,
          },
          'copilot-reviewer': {
            kind: 'copilot',
            command: 'copilot',
            defaultModel: 'gpt-6.1-sol',
            external: true,
          },
          'copilot-light': {
            kind: 'copilot',
            command: 'copilot',
            defaultModel: 'gpt-6-luna',
            external: true,
          },
        },
        apiProviders: {
          ollama: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKeyEnv: '',
            defaultModel: 'qwen2.5-coder:14b',
            reasonModel: 'deepseek-r1:14b',
            external: false,
          },
        },
      },
    },
  };
}

/**
 * Host runtime id (baked into installed skills as `--host <id>`, or set via AI_TEAM_HOST)
 * -> model vendor. Multi-model hosts (Cursor, Copilot, Windsurf, Cline, OpenCode) are unknown.
 */
// Hosts that only run their own vendor's models. Antigravity is not here: it also runs Claude models.
const HOST_VENDORS = {
  claude: 'anthropic',
  codex: 'openai',
  gemini: 'google',
};

function getHostId() {
  return String(process.env.AI_TEAM_HOST || '').trim().toLowerCase();
}

function getHostVendor(hostId = getHostId()) {
  return HOST_VENDORS[hostId] || '';
}

/** Hosts that can run models from several vendors, so their vendor is only known from `--host-model`. */
const MULTI_MODEL_HOSTS = new Set(['antigravity', 'agy', 'copilot', 'cursor', 'windsurf', 'cline', 'opencode']);

function getHostModel() {
  return String(process.env.AI_TEAM_HOST_MODEL || '').trim();
}

/**
 * Who is asking for a review: `{ id, model, vendor, multiModel }`. A host model (`--host-model` or
 * AI_TEAM_HOST_MODEL) wins over the runtime id, because it says what is actually running.
 */
function describeHost({ hostId = getHostId(), hostModel = getHostModel() } = {}) {
  const model = String(hostModel || '').trim();
  return {
    id: hostId,
    model,
    // An unrecognized model must not erase what a single-vendor host (claude, codex, gemini) already tells.
    vendor: (model && inferVendorFromModel(model)) || getHostVendor(hostId),
    multiModel: MULTI_MODEL_HOSTS.has(hostId),
  };
}

function inferVendorFromModel(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return '';
  if (/claude|opus|sonnet|haiku|fable/.test(m)) return 'anthropic';
  // Also after a prefix (OpenRouter `openai/gpt-5.4`, Bedrock `us.openai.gpt-oss-120b-1:0`) or in a display name.
  if (/(?:^|[^a-z0-9])(?:gpt|o\d|codex|chatgpt)/.test(m)) return 'openai';
  if (/gemini/.test(m)) return 'google';
  if (/deepseek/.test(m)) return 'deepseek';
  if (/qwen/.test(m)) return 'alibaba';
  if (/grok/.test(m)) return 'xai';
  // A bare `openai` (e.g. "OpenAI GPT-OSS") last, so `openai/<another vendor's model>` keeps that vendor.
  if (/(?:^|[^a-z0-9])openai/.test(m)) return 'openai';
  return '';
}

/**
 * Vendor of a CLI worker: explicit `vendor` field wins, then the model in use (needed for multi-model
 * CLIs like Copilot), then the CLI kind itself.
 */
// CLIs that can run any vendor's model: an explicit --model decides, even over a configured `vendor`.
const MULTI_MODEL_CLI_KINDS = new Set(['copilot', 'agy']);

// `providerName` stands in for a missing `kind`, as it does when the CLI is run (`kind || name`).
function getProviderVendor(providerCfg = {}, model = '', providerName = '') {
  const kind = providerCfg.kind || providerName;
  if (model && MULTI_MODEL_CLI_KINDS.has(kind)) return inferVendorFromModel(model);
  if (providerCfg.vendor) return String(providerCfg.vendor).toLowerCase();
  const fromModel = inferVendorFromModel(model || providerCfg.defaultModel);
  if (fromModel) return fromModel;
  if (kind === 'claude') return 'anthropic';
  if (kind === 'codex') return 'openai';
  // Copilot and Antigravity (`agy`) run models from several vendors: unknown without a model.
  return '';
}

function loadConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return { config: buildDefaultConfig(), path: cfgPath, exists: false };
  }
  const raw = stripBom(fs.readFileSync(cfgPath, 'utf8'));
  return { config: JSON.parse(raw), path: cfgPath, exists: true };
}

function saveConfig(config) {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return cfgPath;
}

function getActiveProfile(config, overrideProfile) {
  const name = overrideProfile || process.env.AI_TEAM_PROFILE || config.activeProfile || 'personal';
  const profile = config.profiles?.[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Available: ${Object.keys(config.profiles || {}).join(', ')}`);
  }
  return { name, profile };
}

module.exports = {
  getConfigDir,
  getConfigPath,
  stripBom,
  resolveEnvVar,
  findCommand,
  resolveSpawnTarget,
  buildDefaultConfig,
  loadConfig,
  saveConfig,
  getActiveProfile,
  HOST_VENDORS,
  MULTI_MODEL_HOSTS,
  getHostModel,
  describeHost,
  getHostId,
  getHostVendor,
  inferVendorFromModel,
  getProviderVendor,
};
