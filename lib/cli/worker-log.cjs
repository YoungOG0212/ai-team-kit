'use strict';

// What a Claude Code worker did during a run, read from its own session log
// (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<project>/<session id>.jsonl`, one JSON record per line).
// Used to tell the worker's file changes from changes someone else made in the same tree meanwhile,
// and to notice a worker whose writes were all refused (headless runs cannot ask for approval).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonicalPath } = require('../scope.cjs');

// Tools that write the file named in their input.
const FILE_WRITE_TOOLS = new Map([
  ['Write', 'file_path'],
  ['Edit', 'file_path'],
  ['MultiEdit', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
]);

// Tools that cannot change files. Any other tool that ran (Bash, PowerShell, an MCP tool, a subagent)
// may have written anything, so the run's changes can then no longer be told apart.
const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'TodoRead',
  'ToolSearch',
  'ExitPlanMode',
  'Skill',
]);

// Tool results for a tool call the permission system refused (so the tool did not run).
const DENIED_RE =
  /requested permissions to (?:edit|write|use)|which is a sensitive file|requires approval|permission (?:to [a-z ]+ )?(?:was )?denied|was blocked|haven't granted it yet/i;

function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
}

/** The session log file of Claude Code session `sessionId`, or null when there is none. */
function findClaudeTranscript(sessionId, { env = process.env } = {}) {
  if (!/^[0-9a-f-]{8,}$/i.test(String(sessionId || ''))) return null;
  const projects = path.join(claudeConfigDir(env), 'projects');
  let dirs;
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(projects, d.name, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function resultText(block) {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
  return '';
}

/**
 * Read a Claude Code session log. Only records at or after `sinceMs` count (a resumed session also holds
 * earlier runs). Returns null when the file cannot be read, else
 * `{ writes: [abs], denied: [{ tool, path, message }], otherToolRan: bool }`:
 * - `writes`: files a file-writing tool was used on (and not refused),
 * - `denied`: file writes the permission system refused,
 * - `otherToolRan`: a tool that may change files in other ways (shell, MCP, subagent) ran.
 */
function readClaudeActivity(file, { sinceMs = 0 } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
  const uses = new Map();
  const results = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (sinceMs && rec.timestamp) {
      const t = Date.parse(rec.timestamp);
      if (Number.isFinite(t) && t < sinceMs) continue;
    }
    const content = rec.message && rec.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use' && block.id) uses.set(block.id, block);
      else if (block.type === 'tool_result' && block.tool_use_id) results.set(block.tool_use_id, block);
    }
  }

  const writes = [];
  const denied = [];
  let otherToolRan = false;
  for (const [id, use] of uses) {
    const result = results.get(id);
    const message = result ? resultText(result) : '';
    const refused = Boolean(result && result.is_error && DENIED_RE.test(message));
    const pathKey = FILE_WRITE_TOOLS.get(use.name);
    if (pathKey) {
      const target = use.input && use.input[pathKey];
      if (typeof target !== 'string' || !target) continue;
      if (refused) denied.push({ tool: use.name, path: target, message: message.trim().split(/\r?\n/)[0] });
      else writes.push(target);
    } else if (!READ_ONLY_TOOLS.has(use.name) && !refused) {
      otherToolRan = true;
    }
  }
  return { writes, denied, otherToolRan };
}

function samePathKey(p) {
  // The file may be gone after the run (moved or deleted), so canonicalize its folder instead.
  const abs = path.resolve(p);
  const key = path.join(canonicalPath(path.dirname(abs)), path.basename(abs));
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function isInside(abs, dir) {
  const a = samePathKey(abs);
  const d = samePathKey(dir);
  return a === d || a.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}

/**
 * `attribute(item)` for scope.auditDelegation from a worker's activity: 'worker' when it wrote that file,
 * 'other' when it wrote neither that file nor ran anything that could have, 'unknown' without a log.
 */
function makeAttributor(activity) {
  if (!activity) return null;
  const written = new Set(activity.writes.map(samePathKey));
  return (item) => {
    if (written.has(samePathKey(item.abs))) return 'worker';
    return activity.otherToolRan ? 'unknown' : 'other';
  };
}

/** Writes the worker made (not refused) inside `dir`. */
function writesInside(activity, dir) {
  return activity ? activity.writes.filter((w) => isInside(w, dir)) : [];
}

module.exports = {
  claudeConfigDir,
  findClaudeTranscript,
  readClaudeActivity,
  makeAttributor,
  writesInside,
  isInside,
};
