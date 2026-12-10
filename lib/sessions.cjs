'use strict';

/**
 * Worker sessions: every `run-cli review` / `ask` / `delegate` on a CLI that can resume (Claude Code,
 * Copilot) starts a session with an id chosen here, so a later `run-cli ask|delegate --resume <id|last>`
 * can continue the same worker conversation without sending the diff or context again.
 *
 * `<configDir>/sessions.jsonl` keeps one line per session: id, provider, kind, mode, project folder and
 * time. Prompts and answers stay in the worker CLI's own session store, never here.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getConfigDir } = require('./config.cjs');

const SESSIONS_FILE = 'sessions.jsonl';
const KEEP_SESSIONS = 200;
// Codex is left out until its resume flags are verified against a real install.
const RESUMABLE_KINDS = new Set(['claude', 'copilot']);
const MIN_PREFIX = 8;

function getSessionsPath() {
  return path.join(getConfigDir(), SESSIONS_FILE);
}

function canResume(kind) {
  return RESUMABLE_KINDS.has(kind);
}

function newSessionId() {
  return crypto.randomUUID();
}

/** The real location of a folder, so `/var/...` and `/private/var/...` (macOS) or a junction match. */
function canonicalPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch (_) {
    return abs;
  }
}

function samePath(a, b) {
  const ra = canonicalPath(a);
  const rb = canonicalPath(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function readSessions() {
  let text = '';
  try {
    text = fs.readFileSync(getSessionsPath(), 'utf8');
  } catch (_) {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.id === 'string' && typeof r.cwd === 'string') rows.push(r);
    } catch (_) {}
  }
  return rows;
}

/** Remember a session. Never throws: a failed write only means it cannot be resumed by name later. */
function recordSession({ id, provider, kind, mode, cwd }) {
  try {
    const file = getSessionsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const all = readSessions();
    const earlier = all.find((r) => r.id === id);
    const rows = all.filter((r) => r.id !== id);
    const now = new Date().toISOString();
    // A resumed session keeps the time and mode it was started with; only lastUsed moves.
    rows.push({
      ts: earlier?.ts || now,
      lastUsed: now,
      id,
      provider,
      kind,
      mode: earlier?.mode || mode,
      cwd: earlier?.cwd || path.resolve(cwd),
    });
    const kept = rows.slice(-KEEP_SESSIONS);
    fs.writeFileSync(file, kept.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Find the session `ref` points to: `last` (the newest session started in `cwd`), a full id, or an id
 * prefix of at least 8 characters. Returns `{ session }` or `{ error }`.
 */
function findSession(ref, { cwd } = {}) {
  const rows = readSessions();
  if (!ref) return { error: '--resume needs a session id or "last".' };
  if (ref === 'last') {
    const inCwd = cwd ? rows.filter((r) => samePath(r.cwd, cwd)) : rows;
    const session = inCwd[inCwd.length - 1];
    return session
      ? { session }
      : { error: `No resumable worker session was started in ${cwd ? path.resolve(cwd) : 'any folder'} yet.` };
  }
  const exact = rows.filter((r) => r.id === ref);
  if (exact.length) return { session: exact[exact.length - 1] };
  if (ref.length < MIN_PREFIX) {
    return { error: `Session id "${ref}" is too short: give at least ${MIN_PREFIX} characters, or "last".` };
  }
  const matches = rows.filter((r) => r.id.startsWith(ref));
  if (matches.length === 1) return { session: matches[0] };
  if (matches.length > 1) return { error: `Session id prefix "${ref}" matches ${matches.length} sessions; give more of it.` };
  return {
    error: `Unknown session "${ref}". Only sessions started by ai-team-kit can be resumed (see \`ai-team-kit sessions\`).`,
  };
}

function listSessions(limit = 20) {
  const rows = readSessions();
  return limit > 0 ? rows.slice(-limit) : rows;
}

function formatSessions(rows) {
  if (!rows.length) return `No worker sessions yet (${getSessionsPath()}).`;
  const cols = rows.map((r) => [
    (r.lastUsed || r.ts || '').replace('T', ' ').slice(0, 19),
    r.id,
    `${r.provider || '-'} (${r.kind || '-'})`,
    r.mode || '-',
    r.cwd,
  ]);
  const head = ['last used', 'session', 'provider', 'started by', 'folder'];
  const widths = head.map((h, i) => Math.max(h.length, ...cols.map((c) => c[i].length)));
  const fmt = (c) => c.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [fmt(head), ...cols.map(fmt)].join('\n');
}

module.exports = {
  SESSIONS_FILE,
  RESUMABLE_KINDS,
  getSessionsPath,
  canResume,
  newSessionId,
  recordSession,
  findSession,
  listSessions,
  formatSessions,
  samePath,
};
