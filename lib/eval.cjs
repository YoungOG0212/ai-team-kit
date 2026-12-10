'use strict';

/**
 * `ai-team-kit eval`: run your own test cases against one or more models and see which pass.
 *
 * Every case goes through the kit's own `run-api` (chat/reason) or `run-cli ask` with `--json`, so
 * `.ai-team.json` policies, quotas and timeouts apply exactly as in real use. Only read-only modes
 * are allowed: an eval never edits the project. Each result is also appended to runs.jsonl.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, getActiveProfile } = require('./config.cjs');
const { appendRecord, summarizeUsage } = require('./runlog.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
const SUITE_KEYS = new Set(['name', 'description', 'targets', 'cases']);
const CASE_KEYS = new Set(['id', 'prompt', 'promptFile', 'mode', 'files', 'expect', 'timeoutMs']);
const EXPECT_KEYS = new Set(['contains', 'notContains', 'regex', 'json', 'maxDurationMs']);

function parseEvalArgs(argv) {
  const opts = { suite: '', targets: [], cwd: process.cwd(), out: '', json: false, profile: '', timeoutMs: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (arg === '--target' && argv[i + 1]) opts.targets.push(argv[++i]);
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = parseInt(argv[++i], 10) || 0;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown or incomplete eval flag: ${arg}`);
  }
  opts.cwd = path.resolve(opts.cwd);
  return opts;
}

function asStringList(value, where) {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  for (const v of list) {
    if (typeof v !== 'string') throw new Error(`${where} must be a string or a list of strings.`);
  }
  return list;
}

function compileRegex(src, where) {
  const m = /^\/(.*)\/([dgimsuy]*)$/s.exec(src);
  try {
    return m ? new RegExp(m[1], m[2]) : new RegExp(src, 'm');
  } catch (e) {
    throw new Error(`${where}: invalid regex ${JSON.stringify(src)} (${e.message})`);
  }
}

function parseTarget(raw) {
  const m = /^(api|cli):(.+)$/.exec(String(raw || '').trim());
  if (!m) throw new Error(`Invalid target "${raw}". Use api:<provider> or cli:<provider>.`);
  return { type: m[1], provider: m[2], label: `${m[1]}:${m[2]}` };
}

/** Load and strictly validate a suite file. Unknown keys fail, like `.ai-team.json`. */
function loadSuite(suitePath) {
  const abs = path.resolve(suitePath);
  let suite;
  try {
    suite = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    throw new Error(`Cannot read suite ${abs}: ${e.message}`);
  }
  if (!suite || typeof suite !== 'object' || Array.isArray(suite)) throw new Error('Suite must be a JSON object.');
  for (const k of Object.keys(suite)) {
    if (!SUITE_KEYS.has(k)) throw new Error(`Unknown suite key "${k}". Allowed: ${[...SUITE_KEYS].join(', ')}.`);
  }
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) throw new Error('Suite needs a non-empty "cases" list.');
  const dir = path.dirname(abs);
  const seen = new Set();
  const cases = suite.cases.map((c, idx) => {
    const where = `cases[${idx}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${where} must be an object.`);
    for (const k of Object.keys(c)) {
      if (!CASE_KEYS.has(k)) throw new Error(`${where}: unknown key "${k}". Allowed: ${[...CASE_KEYS].join(', ')}.`);
    }
    if (typeof c.id !== 'string' || !c.id.trim()) throw new Error(`${where}: "id" is required.`);
    if (seen.has(c.id)) throw new Error(`${where}: duplicate id "${c.id}".`);
    seen.add(c.id);
    let prompt = c.prompt;
    if (c.promptFile !== undefined) {
      if (prompt !== undefined) throw new Error(`${where}: use "prompt" or "promptFile", not both.`);
      prompt = fs.readFileSync(path.resolve(dir, c.promptFile), 'utf8');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error(`${where}: "prompt" or "promptFile" is required.`);
    if (c.mode !== undefined && !['chat', 'reason', 'ask'].includes(c.mode)) {
      throw new Error(`${where}: "mode" must be chat, reason or ask (evals never edit files).`);
    }
    const expect = c.expect || {};
    if (typeof expect !== 'object' || Array.isArray(expect)) throw new Error(`${where}: "expect" must be an object.`);
    for (const k of Object.keys(expect)) {
      if (!EXPECT_KEYS.has(k)) throw new Error(`${where}.expect: unknown key "${k}". Allowed: ${[...EXPECT_KEYS].join(', ')}.`);
    }
    if (expect.json !== undefined && typeof expect.json !== 'boolean') throw new Error(`${where}.expect.json must be true or false.`);
    if (expect.maxDurationMs !== undefined && !(Number.isFinite(expect.maxDurationMs) && expect.maxDurationMs > 0)) {
      throw new Error(`${where}.expect.maxDurationMs must be a positive number.`);
    }
    return {
      id: c.id,
      prompt,
      mode: c.mode,
      files: asStringList(c.files, `${where}.files`),
      timeoutMs: Number.isFinite(c.timeoutMs) ? c.timeoutMs : 0,
      expect: {
        contains: asStringList(expect.contains, `${where}.expect.contains`),
        notContains: asStringList(expect.notContains, `${where}.expect.notContains`),
        regex: asStringList(expect.regex, `${where}.expect.regex`).map((r) => ({ src: r, re: compileRegex(r, where) })),
        json: expect.json === true,
        maxDurationMs: expect.maxDurationMs,
      },
    };
  });
  const targets = asStringList(suite.targets, 'targets');
  return { name: suite.name || path.basename(abs, path.extname(abs)), path: abs, targets, cases };
}

function tryParseJson(text) {
  const t = String(text || '').trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(t);
  try {
    JSON.parse(fenced ? fenced[1] : t);
    return true;
  } catch (_) {
    return false;
  }
}

/** Check one model answer against a case's expectations. Returns the list of reasons it failed. */
function checkExpectations(expect, output, durationMs) {
  const failures = [];
  for (const s of expect.contains) {
    if (!output.includes(s)) failures.push(`missing ${JSON.stringify(s)}`);
  }
  for (const s of expect.notContains) {
    if (output.includes(s)) failures.push(`must not contain ${JSON.stringify(s)}`);
  }
  for (const { src, re } of expect.regex) {
    re.lastIndex = 0;
    if (!re.test(output)) failures.push(`no match for /${src.replace(/^\/|\/[a-z]*$/g, '')}/`);
  }
  if (expect.json && !tryParseJson(output)) failures.push('output is not valid JSON');
  if (expect.maxDurationMs && durationMs > expect.maxDurationMs) {
    failures.push(`took ${durationMs}ms, limit ${expect.maxDurationMs}ms`);
  }
  return failures;
}

function lastJsonLine(text) {
  const lines = String(text || '').trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') return v;
    } catch (_) {}
  }
  return null;
}

function runChild(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: `${stderr}${e.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function runCase(c, target, opts, tmpDir) {
  const promptFile = path.join(tmpDir, `${c.id.replace(/[^\w.-]/g, '_')}-${target.type}.txt`);
  fs.writeFileSync(promptFile, c.prompt, 'utf8');
  const timeout = c.timeoutMs || opts.timeoutMs;
  let args;
  if (target.type === 'api') {
    const mode = c.mode === 'reason' ? 'reason' : 'chat';
    args = ['run-api', mode, '--provider', target.provider, '--cwd', opts.cwd, '--prompt-file', promptFile, '--json'];
    for (const f of c.files) args.push('--file', f);
    if (timeout) args.push('--timeout-ms', String(timeout));
  } else {
    args = ['run-cli', 'ask', '--provider', target.provider, '--cwd', opts.cwd, '--prompt-file', promptFile, '--json'];
    if (timeout) args.push('--timeout-ms', String(timeout));
  }
  if (opts.profile) args.push('--profile', opts.profile);

  const started = Date.now();
  // The eval writes its own runs.jsonl line per case, so the child run does not log a second one.
  const res = await runChild(args, { cwd: opts.cwd, env: { ...process.env, AI_TEAM_NO_LOG: '1' } });
  const durationMs = Date.now() - started;
  const envelope = lastJsonLine(res.stdout);
  const output = envelope && typeof envelope.output === 'string' ? envelope.output : '';
  let failures;
  if (!envelope) {
    failures = [`no JSON result from worker (exit ${res.code})${res.stderr ? `: ${res.stderr.trim().split('\n').pop()}` : ''}`];
  } else if (envelope.exitCode !== 0) {
    failures = [envelope.error || `worker exit ${envelope.exitCode}`];
  } else {
    failures = checkExpectations(c.expect, output, durationMs);
  }
  return {
    case: c.id,
    target: target.label,
    pass: failures.length === 0,
    exitCode: envelope ? envelope.exitCode : res.code,
    durationMs,
    model: envelope?.model || null,
    usage: envelope?.usage || null,
    failures,
    output,
  };
}

function formatTable(suite, targets, results) {
  const cell = (r) => (r ? `${r.pass ? 'PASS' : 'FAIL'} ${(r.durationMs / 1000).toFixed(1)}s` : '-');
  const head = ['case', ...targets.map((t) => t.label)];
  const rows = suite.cases.map((c) => [
    c.id,
    ...targets.map((t) => cell(results.find((r) => r.case === c.id && r.target === t.label))),
  ]);
  rows.push([
    'passed',
    ...targets.map((t) => {
      const mine = results.filter((r) => r.target === t.label);
      return `${mine.filter((r) => r.pass).length}/${mine.length}`;
    }),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r) => r.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const lines = [`Suite: ${suite.name} (${plural(suite.cases.length, 'case')} x ${plural(targets.length, 'target')})`, '', fmt(head), ...rows.map(fmt)];
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    lines.push('', 'Failures:');
    for (const r of failed) lines.push(`  ${r.case} @ ${r.target}: ${r.failures.join('; ')}`);
  }
  return lines.join('\n');
}

async function runEvalMain(argv) {
  let opts;
  let suite;
  let targets;
  const fail = (code, message) => {
    if (opts?.json || argv.includes('--json')) console.log(JSON.stringify({ ok: false, exitCode: code, error: message }));
    else console.error(message);
    return code;
  };
  try {
    opts = parseEvalArgs(argv);
    if (!opts.suite) return fail(2, 'ERROR: eval needs --suite <file.json>.');
    suite = loadSuite(path.resolve(opts.cwd, opts.suite));
    let rawTargets = opts.targets.length ? opts.targets : suite.targets;
    if (!rawTargets.length) {
      const { config } = loadConfig();
      const { profile } = getActiveProfile(config, opts.profile);
      if (!profile.defaultApiProvider) throw new Error('No --target given and no defaultApiProvider in the active profile.');
      rawTargets = [`api:${profile.defaultApiProvider}`];
    }
    targets = rawTargets.map(parseTarget);
  } catch (e) {
    return fail(2, `ERROR: ${e.message}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-eval-'));
  const results = [];
  try {
    for (const target of targets) {
      for (const c of suite.cases) {
        if (!opts.json) process.stderr.write(`[eval] ${c.id} @ ${target.label} ...\n`);
        const r = await runCase(c, target, opts, tmpDir);
        results.push(r);
        appendRecord({
          ts: new Date(Date.now() - r.durationMs).toISOString(),
          tool: 'eval',
          mode: target.type === 'api' ? (c.mode === 'reason' ? 'reason' : 'chat') : 'ask',
          suite: suite.name,
          case: c.id,
          provider: target.provider,
          providerType: target.type,
          model: r.model,
          project: path.basename(opts.cwd),
          exitCode: r.exitCode,
          ok: r.pass,
          durationMs: r.durationMs,
          ...(summarizeUsage(r.usage) ? { usage: summarizeUsage(r.usage) } : {}),
        });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allPass = results.every((r) => r.pass);
  const report = {
    ok: allPass,
    exitCode: allPass ? 0 : 1,
    suite: suite.name,
    ranAt: new Date().toISOString(),
    targets: targets.map((t) => t.label),
    passed: Object.fromEntries(
      targets.map((t) => [t.label, results.filter((r) => r.target === t.label && r.pass).length])
    ),
    total: suite.cases.length,
    results,
  };
  if (opts.out) {
    const outAbs = path.resolve(opts.cwd, opts.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (opts.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(formatTable(suite, targets, results));
    if (opts.out) console.log(`\nWrote full results (with every answer) to ${path.resolve(opts.cwd, opts.out)}`);
  }
  return report.exitCode;
}

module.exports = { parseEvalArgs, loadSuite, checkExpectations, parseTarget, runEvalMain };
