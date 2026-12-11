'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, getActiveProfile, findCommand, resolveEnvVar } = require('./config.cjs');
const { findProjectPolicies, findNestedPolicyFiles } = require('./policy.cjs');
const { getRunsPath, readRuns, loggingEnabled } = require('./runlog.cjs');
const { getRuntimeTargets, detectEnvironment, INSTALL_MARKER, getPackageVersion, resolveRuntimeDir } = require('./installer.cjs');

// CLI kinds that run models from several vendors; their pinned model decides the reviewer's vendor.
const MULTI_MODEL_CLI_LABELS = { copilot: 'Copilot', agy: 'Antigravity' };

function inspectInstalledSkills(homeDir, runtimeDir, currentVersion) {
  const installs = [];
  for (const target of getRuntimeTargets(homeDir)) {
    const aiTeamDir = path.join(target.skillsDir, 'ai-team');
    const markerPath = path.join(aiTeamDir, INSTALL_MARKER);
    if (!fs.existsSync(markerPath)) continue;
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      const outdated = marker.version !== currentVersion;
      installs.push({
        target: target.id,
        dir: target.skillsDir,
        version: marker.version || 'unknown',
        status: outdated ? 'outdated' : 'ok',
      });
    } catch (e) {
      installs.push({
        target: target.id,
        dir: target.skillsDir,
        version: 'invalid',
        status: 'error',
        error: e.message,
      });
    }
  }
  const runtimeCli = path.join(runtimeDir, 'bin', 'cli.cjs');
  return {
    runtimeDir,
    runtimeExists: fs.existsSync(runtimeCli),
    installs,
  };
}

function runDoctor({ cwd = process.cwd(), overrideProfile = '', homeDir = os.homedir(), configDir = null } = {}) {
  const issues = [];
  const warnings = [];
  const version = getPackageVersion();
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 18;
  if (!nodeOk) {
    issues.push(`Node.js >= 18 is required (found ${process.versions.node}).`);
  }

  let configInfo;
  let activeProfile = null;
  let config = null;
  try {
    const loaded = loadConfig();
    config = loaded.config;
    const active = getActiveProfile(loaded.config, overrideProfile);
    activeProfile = active;
    configInfo = {
      path: loaded.path,
      exists: loaded.exists,
      activeProfile: active.name,
      defaultCliProvider: active.profile.defaultCliProvider || null,
      defaultApiProvider: active.profile.defaultApiProvider || null,
      valid: true,
    };
    if (!loaded.exists) {
      warnings.push('No saved config.json yet (using built-in defaults). Run `ai-team-kit init` to persist.');
    }
  } catch (e) {
    configInfo = { valid: false, error: e.message };
    issues.push(`Invalid configuration: ${e.message}`);
  }

  const env = detectEnvironment();
  const providerChecks = { cli: null, api: null };
  if (activeProfile) {
    const cliName = activeProfile.profile.defaultCliProvider;
    const cliCfg = cliName ? activeProfile.profile.cliProviders?.[cliName] : null;
    if (cliName && cliCfg) {
      const bin = findCommand(cliCfg.command || cliName);
      providerChecks.cli = { provider: cliName, kind: cliCfg.kind || cliName, ready: Boolean(bin), binary: bin };
      if (!bin) warnings.push(`Default CLI provider "${cliName}" executable not found in PATH.`);
    }
    for (const [name, cfg] of Object.entries(activeProfile.profile.cliProviders || {})) {
      if (name === cliName || findCommand(cfg?.command || name)) continue;
      warnings.push(
        `CLI provider "${name}" is configured but "${cfg?.command || name}" was not found in PATH; ` +
          'it is skipped when a cross-vendor reviewer is picked.'
      );
    }

    for (const [profileName, profile] of Object.entries(config?.profiles || {})) {
      for (const [name, cfg] of Object.entries(profile?.cliProviders || {})) {
        const label = MULTI_MODEL_CLI_LABELS[cfg?.kind];
        if (!label) continue;
        if (!cfg.defaultModel) {
          if (cfg.kind === 'agy' && !cfg.vendor) {
            warnings.push(
              `${label} provider "${name}" (profile "${profileName}") has no defaultModel, so its vendor is unknown and ` +
                'it is never picked as a cross-vendor reviewer. Set defaultModel to a slug from `agy models`.'
            );
          }
          continue;
        }
        if (cfg.modelVerified) continue;
        warnings.push(
          `${label} provider "${name}" (profile "${profileName}") pins model "${cfg.defaultModel}", which has not been ` +
            `checked on this ${label} account (available models depend on the plan). Run it once; if it works, ` +
            'set "modelVerified": true on it, otherwise change its defaultModel.'
        );
      }
    }

    const apiName = activeProfile.profile.defaultApiProvider;
    const apiCfg = apiName ? activeProfile.profile.apiProviders?.[apiName] : null;
    if (apiName && apiCfg) {
      const keyEnv = apiCfg.apiKeyEnv || '';
      const hasKey = !keyEnv || Boolean(resolveEnvVar(keyEnv));
      providerChecks.api = {
        provider: apiName,
        baseUrl: apiCfg.baseUrl,
        apiKeyEnv: keyEnv || null,
        ready: hasKey,
      };
      if (!hasKey) warnings.push(`Default API provider "${apiName}" is missing env var ${keyEnv}.`);
    }
  }

  const runtimeDir = resolveRuntimeDir(homeDir, configDir);
  const skillsInfo = inspectInstalledSkills(homeDir, runtimeDir, version);
  if (version === '0.0.0') {
    warnings.push('Runtime package.json version could not be read (v0.0.0); re-run `ai-team-kit install` to refresh runtime.');
  }
  if (skillsInfo.installs.length > 0 && !skillsInfo.runtimeExists) {
    issues.push(`Installed skills reference missing runtime: ${runtimeDir}. Re-run \`ai-team-kit install\`.`);
  }
  for (const inst of skillsInfo.installs) {
    if (inst.status === 'outdated' && version !== '0.0.0') {
      warnings.push(`Installed skills for "${inst.target}" are v${inst.version} (package is v${version}); re-run \`ai-team-kit install\`.`);
    } else if (inst.status === 'error') {
      issues.push(`Corrupt install marker for "${inst.target}": ${inst.error}`);
    }
  }

  const resolvedCwd = path.resolve(cwd);
  const scanWarnings = [];
  let ancestorPolicies = [];
  let nestedPolicies = [];
  if (!fs.existsSync(resolvedCwd)) {
    issues.push(`Working directory does not exist: ${resolvedCwd}`);
  } else {
    try {
      ancestorPolicies = findProjectPolicies(resolvedCwd);
      nestedPolicies = findNestedPolicyFiles(resolvedCwd, { warn: (m) => scanWarnings.push(m) })
        .map((p) => findProjectPolicies(path.dirname(p))[0])
        .filter(Boolean);
    } catch (e) {
      issues.push(`Failed to inspect policies in ${resolvedCwd}: ${e.message}`);
    }
  }

  for (const w of scanWarnings) warnings.push(w);
  for (const p of [...ancestorPolicies, ...nestedPolicies]) {
    if (p.parseError) {
      issues.push(`Malformed policy file ${p.path}: ${p.parseError}`);
    }
  }

  return {
    ok: issues.length === 0,
    version,
    node: { version: process.versions.node, ok: nodeOk },
    host: process.env.AI_TEAM_HOST || null,
    config: configInfo,
    providers: providerChecks,
    environment: env,
    installation: skillsInfo,
    policies: {
      cwd: resolvedCwd,
      ancestor: ancestorPolicies.map((p) => ({ path: p.path, valid: !p.parseError, error: p.parseError || null })),
      nested: nestedPolicies.map((p) => ({ path: p.path, valid: !p.parseError, error: p.parseError || null })),
    },
    runLog: { path: getRunsPath(), enabled: loggingEnabled(), runs: readRuns(0).length },
    warnings,
    issues,
  };
}

function formatDoctorReport(report) {
  const lines = [];
  lines.push(`ai-team-kit doctor (v${report.version})`);
  lines.push(`  Node.js:      ${report.node.version} (${report.node.ok ? 'OK' : 'FAIL: >=18 required'})`);
  lines.push(
    `  Config:       ${report.config.valid ? `${report.config.path} [profile: ${report.config.activeProfile}]` : `FAIL (${report.config.error})`}`
  );
  lines.push(`  Host runtime: ${report.host || '(unset — pass --host or set AI_TEAM_HOST)'}`);
  if (report.providers.cli) {
    lines.push(
      `  Default CLI:  ${report.providers.cli.provider} (${report.providers.cli.kind}) — ${
        report.providers.cli.ready ? `OK (${report.providers.cli.binary})` : 'NOT FOUND'
      }`
    );
  }
  if (report.providers.api) {
    lines.push(
      `  Default API:  ${report.providers.api.provider} (${report.providers.api.baseUrl}) — ${
        report.providers.api.ready ? 'OK' : `MISSING ${report.providers.api.apiKeyEnv}`
      }`
    );
  }
  lines.push(
    `  Runtime:      ${report.installation.runtimeDir} (${report.installation.runtimeExists ? 'present' : 'not installed'})`
  );
  if (report.installation.installs.length) {
    const summary = report.installation.installs.map((i) => `${i.target}@v${i.version}(${i.status})`).join(', ');
    lines.push(`  Skills:       ${summary}`);
  } else {
    lines.push('  Skills:       (none installed yet — run `ai-team-kit install`)');
  }
  lines.push(
    `  Policies:     ${report.policies.ancestor.length} ancestor, ${report.policies.nested.length} subfolder (cwd: ${report.policies.cwd})`
  );
  if (report.runLog) {
    lines.push(
      `  Run log:      ${report.runLog.enabled ? `${report.runLog.path} (${report.runLog.runs} runs)` : 'off (logRuns: false or AI_TEAM_NO_LOG)'}`
    );
  }
  if (report.warnings.length) {
    lines.push('\nWarnings:');
    for (const w of report.warnings) lines.push(`  ! ${w}`);
  }
  if (report.issues.length) {
    lines.push('\nIssues:');
    for (const err of report.issues) lines.push(`  x ${err}`);
  }
  lines.push(`\nResult: ${report.ok ? 'HEALTHY' : 'ISSUES FOUND'}`);
  return lines.join('\n');
}

module.exports = {
  runDoctor,
  formatDoctorReport,
};
