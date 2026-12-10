'use strict';

const fs = require('fs');
const path = require('path');
const { stripBom } = require('./config.cjs');

const POLICY_FILENAME = '.ai-team.json';

const POLICY_SCHEMA = {
  allowExternalApi: 'boolean',
  blockedProviders: 'string[]',
  allowedProviders: 'string[]',
  allowedHosts: 'string[]',
  root: 'boolean',
};

function isLocalUrl(urlStr) {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host);
  } catch (_) {
    return false;
  }
}

function extractHost(urlStr) {
  if (!urlStr) return '';
  try {
    return new URL(urlStr).host.toLowerCase();
  } catch (_) {
    return '';
  }
}

/**
 * `allowedHosts` entries may be `host` (any port) or `host:port` (exact port).
 */
function isHostAllowed(urlStr, allowedHosts) {
  if (!urlStr || !allowedHosts) return false;
  try {
    const u = new URL(urlStr);
    const hostWithPort = u.host.toLowerCase();
    const hostname = u.hostname.toLowerCase();
    return allowedHosts.includes(hostWithPort) || allowedHosts.includes(hostname);
  } catch (_) {
    return false;
  }
}

/**
 * Strict schema validation. A typo (e.g. `blockedProvider`) or a wrong type
 * (e.g. `"allowExternalApi": "false"`) must fail closed instead of silently allowing everything.
 * Keys starting with `$` or `_` (e.g. `$schema`, `_comment`) and `description` are ignored.
 */
function validatePolicy(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    return 'policy must be a JSON object';
  }
  for (const [key, value] of Object.entries(policy)) {
    if (key.startsWith('$') || key.startsWith('_') || key === 'description') continue;
    const expected = POLICY_SCHEMA[key];
    if (!expected) {
      return `unknown key "${key}" (allowed: ${Object.keys(POLICY_SCHEMA).join(', ')})`;
    }
    if (expected === 'boolean' && typeof value !== 'boolean') {
      return `"${key}" must be a boolean (true/false without quotes), got ${JSON.stringify(value)}`;
    }
    if (expected === 'string[]') {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v.trim())) {
        return `"${key}" must be an array of non-empty strings, got ${JSON.stringify(value)}`;
      }
    }
  }
  return null;
}

function readPolicyFile(candidate) {
  try {
    const raw = stripBom(fs.readFileSync(candidate, 'utf8'));
    const policy = JSON.parse(raw);
    const invalid = validatePolicy(policy);
    if (invalid) return { path: candidate, policy: null, parseError: `invalid policy: ${invalid}` };
    return { path: candidate, policy, parseError: null };
  } catch (e) {
    return { path: candidate, policy: null, parseError: e.message };
  }
}

/**
 * If `dir` is a linked `git worktree` (its `.git` is a file pointing at `<main>/.git/worktrees/<name>`),
 * return the main worktree root. An uncommitted `.ai-team.json` only exists in the main checkout,
 * so linked worktrees must also inherit its policies.
 */
function findMainWorktreeRoot(dir) {
  const gitEntry = path.join(dir, '.git');
  try {
    if (!fs.statSync(gitEntry).isFile()) return null;
    const content = fs.readFileSync(gitEntry, 'utf8');
    const m = content.match(/^gitdir:\s*(.+?)\s*$/m);
    if (!m) return null;
    const gitDir = path.resolve(dir, m[1]);
    const commondirFile = path.join(gitDir, 'commondir');
    if (!fs.existsSync(commondirFile)) return null; // submodule, not a worktree
    const commonDir = path.resolve(gitDir, fs.readFileSync(commondirFile, 'utf8').trim());
    if (path.basename(commonDir) !== '.git') return null; // bare repo
    return path.dirname(commonDir);
  } catch (_) {
    return null;
  }
}

/**
 * Collect every `.ai-team.json` from `startDir` up to the filesystem root (nearest first).
 * Every policy found is enforced, so a company-wide `~/work/.ai-team.json` applies to all repos below it.
 * A policy with `"root": true` stops the upward search. Linked git worktrees also inherit the
 * policies of their main worktree. Unparseable / invalid policies are returned with `parseError` (fail closed).
 */
function findProjectPolicies(startDir) {
  let start = path.resolve(startDir || process.cwd());
  try {
    if (fs.existsSync(start) && fs.statSync(start).isFile()) {
      start = path.dirname(start);
    }
  } catch (_) {}

  const results = [];
  const seen = new Set();
  const queue = [start];
  const visitedStarts = new Set();

  while (queue.length) {
    let current = queue.shift();
    if (visitedStarts.has(current)) continue;
    visitedStarts.add(current);

    while (true) {
      const mainRoot = findMainWorktreeRoot(current);
      if (mainRoot && !visitedStarts.has(mainRoot)) queue.push(mainRoot);

      const candidate = path.join(current, POLICY_FILENAME);
      let stop = false;
      if (!seen.has(candidate) && fs.existsSync(candidate)) {
        seen.add(candidate);
        const found = readPolicyFile(candidate);
        results.push(found);
        if (found.policy && found.policy.root === true) stop = true;
      }
      const parent = path.dirname(current);
      if (stop || parent === current) break;
      current = parent;
    }
  }
  return results;
}

/** Backwards-compatible helper: nearest policy only (or null). */
function findProjectPolicy(startDir) {
  return findProjectPolicies(startDir)[0] || null;
}

function evaluatePolicy(found, { providerName, providerConfig, effectiveBaseUrl, baseUrlOverridden, providerType }) {
  const { policy, path: policyPath } = found;
  if (found.parseError) {
    return {
      allowed: false,
      policyPath,
      reason: `Failed to parse policy file ${policyPath} (fail-closed): ${found.parseError}`,
    };
  }

  if (baseUrlOverridden) {
    return {
      allowed: false,
      policyPath,
      reason: `--base-url override is forbidden when a project policy is active (${policyPath}).`,
    };
  }

  const blocked = policy.blockedProviders || [];
  const allowed = policy.allowedProviders || null;
  const allowedHosts = policy.allowedHosts ? policy.allowedHosts.map((h) => h.toLowerCase()) : null;

  if (blocked.includes(providerName)) {
    return {
      allowed: false,
      policyPath,
      reason: `Provider "${providerName}" is explicitly listed in blockedProviders (${policyPath}).`,
    };
  }

  if (allowed && !allowed.includes(providerName)) {
    return {
      allowed: false,
      policyPath,
      reason: `Provider "${providerName}" is not in allowedProviders [${allowed.join(', ')}] (${policyPath}).`,
    };
  }

  const urlToVerify = effectiveBaseUrl || providerConfig?.baseUrl || '';
  const hostExplicitlyAllowed = isHostAllowed(urlToVerify, allowedHosts);
  if (allowedHosts && urlToVerify && !hostExplicitlyAllowed) {
    const host = extractHost(urlToVerify);
    return {
      allowed: false,
      policyPath,
      reason: `Host "${host || '(invalid)'}" is not in allowedHosts [${allowedHosts.join(', ')}] (${policyPath}).`,
    };
  }

  // CLI workers (Claude Code / Codex / Copilot) talk to their vendor's cloud and expose no URL to verify,
  // so `external: false` in the user's config is never trusted for them.
  // API workers cannot launder a non-local URL with `external: false` unless the host is in `allowedHosts`.
  const isCli = providerType === 'cli';
  let isExternal;
  if (isCli) isExternal = true;
  else if (urlToVerify) isExternal = providerConfig?.external === true || (!isLocalUrl(urlToVerify) && !hostExplicitlyAllowed);
  else isExternal = providerConfig?.external !== false;

  if (policy.allowExternalApi === false && isExternal) {
    return {
      allowed: false,
      policyPath,
      reason:
        `External provider "${providerName}" is blocked because allowExternalApi=false (${policyPath}).` +
        (isCli && providerConfig?.external === false ? ' CLI providers are always treated as external; "external": false is ignored.' : ''),
    };
  }
  return null;
}

/**
 * Enforce project-level compliance rules BEFORE any external CLI or API call.
 * Checks `cwd` AND every referenced file path (prevents `--cwd /tmp --file /work/secret.ts` bypass),
 * and every policy found on the way up (all of them must allow the call).
 * `providerType` is `'cli'` for run-cli workers (always external) or `'api'` (the default) for run-api.
 */
function checkProviderPolicy({
  cwd,
  extraPaths = [],
  providerName,
  providerConfig,
  effectiveBaseUrl,
  baseUrlOverridden = false,
  providerType = 'api',
}) {
  const dirsToCheck = new Set([path.resolve(cwd || process.cwd())]);
  for (const fp of extraPaths) {
    if (!fp) continue;
    const abs = path.resolve(cwd || process.cwd(), fp);
    dirsToCheck.add(path.dirname(abs));
  }

  const seenPolicies = new Set();
  for (const dir of dirsToCheck) {
    for (const found of findProjectPolicies(dir)) {
      if (seenPolicies.has(found.path)) continue;
      seenPolicies.add(found.path);
      const denial = evaluatePolicy(found, {
        providerName,
        providerConfig,
        effectiveBaseUrl,
        baseUrlOverridden,
        providerType,
      });
      if (denial) return denial;
    }
  }

  return { allowed: true, policyPath: null };
}

module.exports = {
  POLICY_FILENAME,
  POLICY_SCHEMA,
  isLocalUrl,
  extractHost,
  isHostAllowed,
  validatePolicy,
  findMainWorktreeRoot,
  findProjectPolicies,
  findProjectPolicy,
  checkProviderPolicy,
};
