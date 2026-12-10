'use strict';

const fs = require('fs');
const path = require('path');
const { stripBom } = require('./config.cjs');

const POLICY_FILENAME = '.ai-team.json';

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
 * Walk upward from startDir looking for `.ai-team.json`.
 * Continues past submodule `.git` files (only stops at real `.git` directory unless policy sets `root: true`).
 * Fails closed if a `.ai-team.json` exists but cannot be parsed.
 */
function findProjectPolicy(startDir) {
  let current = path.resolve(startDir || process.cwd());
  try {
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = path.dirname(current);
    }
  } catch (_) {}

  while (true) {
    const candidate = path.join(current, POLICY_FILENAME);
    if (fs.existsSync(candidate)) {
      try {
        const raw = stripBom(fs.readFileSync(candidate, 'utf8'));
        return { path: candidate, policy: JSON.parse(raw), parseError: null };
      } catch (e) {
        return { path: candidate, policy: null, parseError: e.message };
      }
    }
    const gitEntry = path.join(current, '.git');
    if (fs.existsSync(gitEntry)) {
      try {
        // Real repository root has a `.git` directory; submodules have a `.git` file
        if (fs.statSync(gitEntry).isDirectory()) {
          return null;
        }
      } catch (_) {}
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Enforce project-level compliance rules BEFORE any external CLI or API call.
 * Checks `cwd` AND every referenced file path (prevents `--cwd /tmp --file /work/secret.ts` bypass).
 */
function checkProviderPolicy({ cwd, extraPaths = [], providerName, providerConfig, effectiveBaseUrl, baseUrlOverridden = false }) {
  const dirsToCheck = new Set([path.resolve(cwd || process.cwd())]);
  for (const fp of extraPaths) {
    if (!fp) continue;
    const abs = path.resolve(cwd || process.cwd(), fp);
    dirsToCheck.add(path.dirname(abs));
  }

  const seenPolicies = new Set();
  for (const dir of dirsToCheck) {
    const found = findProjectPolicy(dir);
    if (!found || seenPolicies.has(found.path)) continue;
    seenPolicies.add(found.path);

    if (found.parseError) {
      return {
        allowed: false,
        policyPath: found.path,
        reason: `Failed to parse policy file ${found.path} (fail-closed): ${found.parseError}`,
      };
    }

    const { policy, path: policyPath } = found;
    if (baseUrlOverridden) {
      return {
        allowed: false,
        policyPath,
        reason: `--base-url override is forbidden when a project policy is active (${policyPath}).`,
      };
    }

    const blocked = Array.isArray(policy.blockedProviders) ? policy.blockedProviders : [];
    const allowed = Array.isArray(policy.allowedProviders) ? policy.allowedProviders : null;
    const allowedHosts = Array.isArray(policy.allowedHosts)
      ? policy.allowedHosts.map((h) => String(h).toLowerCase())
      : null;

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
    if (allowedHosts && urlToVerify) {
      const host = extractHost(urlToVerify);
      if (!host || !allowedHosts.includes(host)) {
        return {
          allowed: false,
          policyPath,
          reason: `Host "${host || '(invalid)'}" is not in allowedHosts [${allowedHosts.join(', ')}] (${policyPath}).`,
        };
      }
    }

    // Cannot launder a non-local URL with `external: false` unless host is explicitly in `allowedHosts`
    const hostExplicitlyAllowed = Boolean(allowedHosts && urlToVerify && allowedHosts.includes(extractHost(urlToVerify)));
    const isExternal = urlToVerify
      ? providerConfig?.external === true || (!isLocalUrl(urlToVerify) && !hostExplicitlyAllowed)
      : providerConfig?.external !== false;

    if (policy.allowExternalApi === false && isExternal) {
      return {
        allowed: false,
        policyPath,
        reason: `External provider "${providerName}" is blocked because allowExternalApi=false (${policyPath}).`,
      };
    }
  }

  return { allowed: true, policyPath: null };
}

module.exports = {
  POLICY_FILENAME,
  isLocalUrl,
  extractHost,
  findProjectPolicy,
  checkProviderPolicy,
};
