'use strict';

/**
 * Local run log: one JSON line per `run-cli` / `run-api` / `eval` case in `<configDir>/runs.jsonl`.
 * It records what ran and how it ended (provider, model, exit code, duration, token usage) so you can
 * see over time which model actually works for which job. Prompts, file contents and outputs are
 * never written. Turn it off with `"logRuns": false` in config.json or `AI_TEAM_NO_LOG=1`.
 */

const fs = require('fs');
const path = require('path');
const { getConfigDir, loadConfig } = require('./config.cjs');

const RUNS_FILE = 'runs.jsonl';
const MAX_BYTES = 5 * 1024 * 1024;

let current = null;

function getRunsPath() {
  return path.join(getConfigDir(), RUNS_FILE);
}

function loggingEnabled() {
  if (process.env.AI_TEAM_NO_LOG && process.env.AI_TEAM_NO_LOG !== '0') return false;
  try {
    return loadConfig().config.logRuns !== false;
  } catch (_) {
    return true;
  }
}

/** Start recording a run. Fields are filled in with `note()` while it runs. */
function startRun(tool, argv = []) {
  const mode = argv[0] && !argv[0].startsWith('-') ? argv[0] : null;
  current = { tool, mode, started: Date.now() };
  if (process.env.AI_TEAM_RUN_TAG) current.tag = process.env.AI_TEAM_RUN_TAG;
  return current;
}

/** Merge fields into the run being recorded. Safe to call when nothing is being recorded. */
function note(fields) {
  if (!current || !fields) return;
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) current[k] = v;
  }
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const pick = (v) => (Number.isFinite(v) ? v : undefined);
  const out = {
    prompt: pick(usage.prompt_tokens ?? usage.prompt),
    completion: pick(usage.completion_tokens ?? usage.completion),
    cacheHit: pick(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cacheHit),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

function appendRecord(record) {
  if (!loggingEnabled()) return false;
  try {
    const file = getRunsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch (_) {}
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch (_) {
    return false; // logging must never break a run
  }
}

/** Finish the current run and append it to runs.jsonl. */
function finishRun(exitCode) {
  if (!current) return null;
  const { started, usage, ...rest } = current;
  current = null;
  const record = {
    ts: new Date(started).toISOString(),
    ...rest,
    exitCode,
    ok: exitCode === 0,
    durationMs: Date.now() - started,
  };
  const u = summarizeUsage(usage);
  if (u) record.usage = u;
  appendRecord(record);
  return record;
}

function readRuns(limit = 20) {
  const file = getRunsPath();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (_) {}
  }
  return limit > 0 ? rows.slice(-limit) : rows;
}

function formatRuns(rows) {
  if (!rows.length) return `No runs logged yet (${getRunsPath()}).`;
  const cols = rows.map((r) => [
    (r.ts || '').replace('T', ' ').slice(0, 19),
    [r.tool, r.mode].filter(Boolean).join(' '),
    r.provider || '-',
    r.model || '-',
    r.ok ? 'ok' : r.exitCode === 0 ? 'fail' : `exit ${r.exitCode}`,
    r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '-',
    r.tag || (r.case ? `${r.suite}/${r.case}` : ''),
  ]);
  const head = ['time', 'command', 'provider', 'model', 'result', 'time taken', 'tag'];
  const widths = head.map((h, i) => Math.max(h.length, ...cols.map((c) => c[i].length)));
  const fmt = (c) => c.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [fmt(head), ...cols.map(fmt)].join('\n');
}

module.exports = {
  RUNS_FILE,
  getRunsPath,
  loggingEnabled,
  startRun,
  note,
  finishRun,
  appendRecord,
  summarizeUsage,
  readRuns,
  formatRuns,
};
