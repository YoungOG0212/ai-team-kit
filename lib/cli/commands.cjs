'use strict';

const { canResume } = require('../sessions.cjs');

const STATUS_PROMPT = 'Reply with exactly one word: READY';

// Claude Code: permission mode and turn budget (config key, default) per mode.
const CLAUDE_MODES = {
  review: { permissionMode: 'plan', turnsKey: 'defaultReviewMaxTurns', turns: 6 },
  ask: { permissionMode: 'plan', turnsKey: 'defaultAskMaxTurns', turns: 6 },
  delegate: { permissionMode: 'acceptEdits', turnsKey: 'defaultDelegateMaxTurns', turns: 15 },
};

// Codex: sandbox per mode. The prompt always goes through stdin.
const CODEX_SANDBOX = { status: 'read-only', review: 'read-only', ask: 'read-only', delegate: 'workspace-write' };

// Copilot: tool permissions per mode. Non-interactive `copilot -p` denies writes unless explicitly allowed.
const READ_ONLY_TOOLS = ['--deny-tool', 'write', '--deny-tool', 'shell'];
const COPILOT_TOOLS = {
  status: [],
  review: READ_ONLY_TOOLS,
  ask: READ_ONLY_TOOLS,
  delegate: ['--allow-tool', 'write', '--deny-tool', 'shell'],
};

// Antigravity CLI (`agy -p`): agent mode per mode. Headless runs soft-deny any tool action that needs
// approval, and `plan` mode only researches, but agy documents no hard read-only switch, so review/ask
// also get a git audit that reports any change, without reverting it (see READ_ONLY_GUARD_KINDS in worker.cjs).
const AGY_MODES = { review: 'plan', ask: 'plan', delegate: 'accept-edits' };

function withModel(args, flag, model) {
  if (model) args.push(flag, model);
  return args;
}

function buildKindCommand(kind, mode, { prompt, maxTurns, providerCfg, effectiveModel }) {
  if (kind === 'claude' && mode === 'status') {
    return { args: withModel(['-p', STATUS_PROMPT, '--output-format', 'text'], '--model', effectiveModel), stdin: undefined };
  }
  if (kind === 'claude' && Object.hasOwn(CLAUDE_MODES, mode)) {
    const m = CLAUDE_MODES[mode];
    const args = [
      '-p', prompt,
      '--output-format', 'text',
      '--permission-mode', m.permissionMode,
      '--max-turns', String(maxTurns || providerCfg[m.turnsKey] || m.turns),
    ];
    return { args: withModel(args, '--model', effectiveModel), stdin: undefined };
  }
  if (kind === 'codex' && Object.hasOwn(CODEX_SANDBOX, mode)) {
    const args = withModel(['exec', '-s', CODEX_SANDBOX[mode]], '-m', effectiveModel);
    args.push('-');
    return { args, stdin: mode === 'status' ? `${STATUS_PROMPT}\n` : prompt };
  }
  if (kind === 'copilot' && Object.hasOwn(COPILOT_TOOLS, mode)) {
    const args = ['-s', '--no-ask-user', '--no-color'];
    if (providerCfg.trustFolder === true) args.push('--trust-folder');
    args.push('-p', mode === 'status' ? STATUS_PROMPT : prompt, ...COPILOT_TOOLS[mode]);
    return { args: withModel(args, '--model', effectiveModel), stdin: undefined };
  }
  if (kind === 'agy' && mode === 'status') {
    return { args: withModel(['-p', STATUS_PROMPT, '--output-format', 'text'], '--model', effectiveModel), stdin: undefined };
  }
  if (kind === 'agy' && Object.hasOwn(AGY_MODES, mode)) {
    const args = ['-p', prompt, '--output-format', 'text', '--mode', AGY_MODES[mode]];
    return { args: withModel(args, '--model', effectiveModel), stdin: undefined };
  }
  throw new Error(`Unsupported CLI kind "${kind}" or mode "${mode}". Supported kinds: claude, codex, copilot, agy.`);
}

/** The worker CLI's arguments (and stdin) for one run. */
function buildProviderCommand(kind, mode, { prompt, model, maxTurns, providerCfg = {}, noSubagents = false, session = null }) {
  // For `status`, only pass `--model` when explicitly requested (avoid burning premium requests on health checks)
  const effectiveModel = mode === 'status' ? (model || '') : (model || providerCfg.defaultModel || '');
  const spec = buildKindCommand(kind, mode, { prompt, maxTurns, providerCfg, effectiveModel });
  // Claude Code and Copilot both take `--session-id <uuid>` for a new session and `--resume <id>` to
  // continue one (verified with Claude Code 2.1.341 and Copilot CLI 1.0.107).
  if (session && mode !== 'status' && canResume(kind)) {
    spec.args.push(session.resume ? '--resume' : '--session-id', session.id);
  }
  // Claude Code calls its subagent tool `Task` (older) or `Agent` (newer); deny both so the worker
  // cannot start helpers of its own. Other CLIs have no equivalent flag; runCliMain warns instead.
  const subagentsOff = noSubagents || providerCfg.allowSubagents === false;
  if (kind === 'claude' && mode !== 'status' && subagentsOff) {
    spec.args.push('--disallowedTools', 'Agent', 'Task');
  }
  return spec;
}

module.exports = { buildProviderCommand };
