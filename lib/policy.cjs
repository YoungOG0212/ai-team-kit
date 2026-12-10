'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { stripBom } = require('./config.cjs');

const POLICY_FILENAME = '.ai-team.json';

/** CLI tools the kit knows how to drive. Used to tell a CLI provider's real identity from its config label. */
const KNOWN_CLI_KINDS = ['claude', 'codex', 'copilot'];

function commandBaseName(command) {
  return path
    .basename(String(command || '').replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1|js|cjs|mjs)$/, '');
}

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
 * The real location of `p` (symlinks and Windows junctions resolved), or null if it does not exist.
 * Policies must be looked up around the real location too: otherwise a link placed outside a protected
 * folder (`/tmp/x -> /work/secret`) would only be checked against the policies around the link.
 */
function realPathOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch (_) {
    return null;
  }
}

/** Returns true if a directory entry exists OR cannot be stat'd for a non-ENOENT reason (fail closed). */
function entryExistsOrUnreadable(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    return e.code !== 'ENOENT' && e.code !== 'ENOTDIR';
  }
}

/**
 * Resolve symlinks / junctions even when the leaf path does not exist yet
 * (e.g. `dirlink/newdir/file.ts`) without lexically collapsing `..` before the OS resolves links.
 */
function realPathOrNearest(p) {
  const direct = realPathOrNull(p);
  if (direct) return direct;
  let cur = String(p);
  const root = path.parse(cur).root;
  const rootNoSep = root.replace(/[\\/]+$/, '');
  const tail = [];
  while (true) {
    const trimmed = cur.replace(/[\\/]+$/, '');
    const sepIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    if (sepIdx <= 0) return null;
    tail.unshift(trimmed.slice(sepIdx + 1));
    cur = trimmed.slice(0, sepIdx);
    const probe = /^[A-Za-z]:$/.test(cur) ? `${cur}${path.sep}` : cur;
    const realAncestor = realPathOrNull(probe);
    if (realAncestor) return path.join(realAncestor, ...tail);
    if (root && (cur === rootNoSep || probe === root || cur.length < rootNoSep.length)) return null;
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
 * policies of their main worktree. If `startDir` is (or lies under) a symlink / junction, the parents of its
 * real location are searched as well. Unparseable / invalid policies are returned with `parseError` (fail closed).
 */
function findProjectPolicies(startDir) {
  const rawStart = path.resolve(startDir || process.cwd());
  const toDir = (p) => {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return path.dirname(p);
    } catch (_) {}
    return p;
  };
  const start = toDir(rawStart);
  const realRaw = realPathOrNearest(rawStart);
  const realStart = realRaw ? toDir(realRaw) : null;

  const results = [];
  const seen = new Map();
  const queue = [start];
  if (realStart && realStart !== start) queue.push(realStart);
  const visitedStarts = new Set();

  while (queue.length) {
    let current = queue.shift();
    if (visitedStarts.has(current)) continue;
    visitedStarts.add(current);

    while (true) {
      const mainRoot = findMainWorktreeRoot(current);
      if (mainRoot) {
        if (!visitedStarts.has(mainRoot)) queue.push(mainRoot);
        const realMain = realPathOrNull(mainRoot);
        if (realMain && realMain !== mainRoot && !visitedStarts.has(realMain)) queue.push(realMain);
      }

      const candidate = path.join(current, POLICY_FILENAME);
      let stop = false;
      // Use lstat (fail-closed on EACCES/broken symlinks) so dangling or unreadable policies are never silently skipped.
      const existsOrErr = entryExistsOrUnreadable(candidate);
      // The same file reached through a link and through its real path is reported once,
      // but `root: true` must still stop every subsequent walk that passes through it.
      const key = existsOrErr ? realPathOrNull(candidate) || candidate : null;
      if (key) {
        let found = seen.get(key);
        if (!found) {
          found = readPolicyFile(candidate);
          seen.set(key, found);
          results.push(found);
        }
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
  const isCli = providerType === 'cli';

  if (isCli) {
    // A CLI provider's name is only a label in the user's config; its `kind` is the tool that actually runs.
    // Match the lists on the kind so renaming a provider can neither escape a block nor borrow an allowed name.
    const kind = String(providerConfig?.kind || providerName);
    const cmd = commandBaseName(providerConfig?.command || providerName);
    if (KNOWN_CLI_KINDS.includes(cmd) && cmd !== kind) {
      return {
        allowed: false,
        policyPath,
        reason: `CLI provider "${providerName}" runs "${cmd}", which does not match kind "${kind}" (${policyPath}).`,
      };
    }
    const hit = [providerName, kind].find((n) => blocked.includes(n));
    if (hit) {
      return {
        allowed: false,
        policyPath,
        reason: `CLI provider "${providerName}" (kind "${kind}") is blocked: "${hit}" is listed in blockedProviders (${policyPath}).`,
      };
    }
    if (allowed && !allowed.includes(kind)) {
      return {
        allowed: false,
        policyPath,
        reason:
          `CLI provider "${providerName}" (kind "${kind}") is not allowed: allowedProviders [${allowed.join(', ')}] ` +
          `must list the CLI kind "${kind}" (CLI providers are matched by kind, not by name) (${policyPath}).`,
      };
    }
  } else {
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
 * and every policy found on the way up (all of them must allow the call). Each path is checked both where
 * it was given and at its real location, so a symlink or junction cannot hide a protected file.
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
  const baseCwd = path.resolve(cwd || process.cwd());
  const realCwd = realPathOrNull(baseCwd);
  const dirsToCheck = new Set([baseCwd]);

  const addExtraPath = (abs) => {
    let isDir = false;
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch (_) {}
    // A directory (e.g. `review --path src/secret`) may hold its own policy, so start the search inside it
    dirsToCheck.add(isDir ? abs : path.dirname(abs));
    // A file symlink's (or non-existent leaf under a symlinked dir's) real parent is not reachable from the link's parent
    const real = realPathOrNearest(abs);
    if (real && real !== abs) dirsToCheck.add(isDir ? real : path.dirname(real));
  };

  for (const fp of extraPaths) {
    if (!fp) continue;
    addExtraPath(path.resolve(baseCwd, fp));
    // When `cwd` is a symlink/junction, child CLIs resolve relative `../` paths from the REAL cwd after chdir
    if (realCwd && realCwd !== baseCwd && !path.isAbsolute(fp)) {
      addExtraPath(path.resolve(realCwd, fp));
    }
    // On POSIX, mid-path `link/../sibling` resolves `link` BEFORE `..` (unlike lexical `path.resolve`).
    // Pass the raw joined path directly to `realPathOrNearest` so OS symlink traversal is preserved.
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(fp)) {
      const rawJoined = path.isAbsolute(fp) ? fp : `${baseCwd}${path.sep}${fp}`;
      const osReal = realPathOrNearest(rawJoined);
      if (osReal) addExtraPath(osReal);
    }
  }

  const seenPolicies = new Set();
  for (const dir of dirsToCheck) {
    for (const found of findProjectPolicies(dir)) {
      const policyKey = realPathOrNull(found.path) || found.path;
      if (seenPolicies.has(policyKey)) continue;
      seenPolicies.add(policyKey);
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

const LINK_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '.ai']);
const LINK_SCAN_MAX_ENTRIES = 20000;
const LINK_SCAN_MAX_GIT_CALLS = 32;

function gitNestedPolicies(base) {
  let out = '';
  try {
    out = execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        `:(glob)**/${POLICY_FILENAME}`,
      ],
      { cwd: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 }
    );
  } catch (_) {
    return [];
  }
  const outFiles = [];
  for (const rel of out.split('\0')) {
    if (!rel) continue;
    const abs = path.resolve(base, rel);
    if (entryExistsOrUnreadable(abs)) outFiles.push(abs);
  }
  return outFiles;
}

/**
 * Walk `base` (skipping `.git`, `node_modules`, `.ai`, capped at `maxEntries` directory entries)
 * to collect symlink/junction targets AND every policy file in the folders it walks, so policies in
 * non-git folders and git-ignored folders are found too (handles chained links and links pointing into
 * non-git folders, cycle-safe via realpath dedupe). `truncated` is true when the cap stopped the walk.
 */
function scanSymlinkedPolicies(base, maxEntries = LINK_SCAN_MAX_ENTRIES) {
  const realTargets = new Set();
  const directPolicies = new Set();
  const queue = [{ dir: base, viaLink: false }];
  const visitedDirs = new Set([realPathOrNull(base) || base]);
  let budget = maxEntries;
  let gitBudget = LINK_SCAN_MAX_GIT_CALLS;
  let truncated = false;

  while (queue.length && !truncated) {
    const { dir, viaLink } = queue.shift();
    // Every walked folder, not only linked ones: git cannot see policies outside a repo or in ignored folders
    const candidate = path.join(dir, POLICY_FILENAME);
    if (entryExistsOrUnreadable(candidate)) directPolicies.add(candidate);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      budget--;
      const full = path.join(dir, entry.name);
      // Handle symlinks/junctions BEFORE skipping `.git`/`node_modules`/`.ai` so a link named `node_modules` cannot bypass policy,
      // but do not BFS-walk inside skipped link names (e.g. symlinked cache `node_modules`) so they cannot exhaust the scan budget.
      if (entry.isSymbolicLink()) {
        const real = realPathOrNull(full);
        if (!real) continue;
        let isDir = false;
        try {
          isDir = fs.statSync(real).isDirectory();
        } catch (_) {}
        realTargets.add(isDir ? real : path.dirname(real));
        if (isDir && !visitedDirs.has(real)) {
          visitedDirs.add(real);
          if (gitBudget > 0) {
            gitBudget--;
            for (const gitPol of gitNestedPolicies(real)) {
              directPolicies.add(gitPol);
            }
          }
          if (!LINK_SCAN_SKIP_DIRS.has(entry.name)) {
            queue.push({ dir: real, viaLink: true });
          }
        }
        continue;
      }
      if (LINK_SCAN_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isDirectory()) {
        const realDir = realPathOrNull(full) || full;
        if (!visitedDirs.has(realDir)) {
          visitedDirs.add(realDir);
          queue.push({ dir: full, viaLink });
        }
      }
    }
  }
  return { realTargets: [...realTargets], directPolicies: [...directPolicies], truncated };
}

/**
 * Every `.ai-team.json` BELOW `dir` (absolute paths): committed or untracked ones via git, plus every one the
 * folder walk reaches (non-git and git-ignored folders included), PLUS any policy governing symlink/junction
 * targets (including chained links & non-git targets) inside `dir`.
 * The upward search only covers `dir` and its parents, while a CLI agent can read the whole tree under
 * its working directory, so run-cli must also honor these.
 * Options: `warn(message)` is called once if the folder walk hit its cap (`maxEntries`, default 20000),
 * because policies and links past the cap were not checked.
 */
function findNestedPolicyFiles(dir, { warn = () => {}, maxEntries = LINK_SCAN_MAX_ENTRIES } = {}) {
  const base = path.resolve(dir || process.cwd());
  const ownKeys = new Set(findProjectPolicies(base).map((f) => realPathOrNull(f.path) || f.path));
  const filesByKey = new Map();

  const addPolicyPath = (p) => {
    const key = realPathOrNull(p) || p;
    if (ownKeys.has(key) || filesByKey.has(key)) return;
    filesByKey.set(key, p);
  };

  for (const full of gitNestedPolicies(base)) {
    addPolicyPath(full);
  }

  const { realTargets, directPolicies, truncated } = scanSymlinkedPolicies(base, maxEntries);
  if (truncated) {
    warn(
      `[POLICY_SCAN_TRUNCATED] Stopped scanning ${base} for subfolder policies and links after ${maxEntries} entries. ` +
        'Git-visible policies were still checked, but links and git-ignored policies past that point were not. ' +
        'Use a narrower --cwd to check them.'
    );
  }
  for (const p of directPolicies) {
    addPolicyPath(p);
  }
  for (const targetDir of realTargets) {
    for (const found of findProjectPolicies(targetDir)) {
      addPolicyPath(found.path);
    }
  }

  return [...filesByKey.values()].sort();
}

module.exports = {
  POLICY_FILENAME,
  POLICY_SCHEMA,
  KNOWN_CLI_KINDS,
  findNestedPolicyFiles,
  isLocalUrl,
  extractHost,
  isHostAllowed,
  validatePolicy,
  findMainWorktreeRoot,
  findProjectPolicies,
  findProjectPolicy,
  checkProviderPolicy,
};
