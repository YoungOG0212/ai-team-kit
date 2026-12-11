'use strict';

const { findCommand, describeHost, getProviderVendor } = require('../config.cjs');

function isCliInstalled(providerCfg, name) {
  return Boolean(findCommand(providerCfg?.command || name));
}

/**
 * Pick the CLI provider for a mode. For `review`, never let code be reviewed by the vendor that wrote it:
 * - host vendor known (Claude Code, Codex, Antigravity, or any host with `--host-model`): a same-vendor
 *   default is swapped for the first *installed* reviewer from another vendor; an explicit same-vendor
 *   `--provider`, or no installed alternative, is refused.
 * - multi-model host (Copilot, Cursor, ...) without `--host-model` and without `--provider`: refused,
 *   because nobody can tell which vendor wrote the code.
 * `allowSelfReview` turns every refusal into a warning. Returns `{ name, switchedFrom, warning, error }`.
 */
function selectCliProvider(
  profile,
  { mode, explicitProvider, model, hostVendor, multiModelHost = false, hostModel = '', allowSelfReview = false, isInstalled = isCliInstalled }
) {
  const providers = profile.cliProviders || {};
  const defaultName = profile.defaultCliProvider || 'claude';
  const name = explicitProvider || defaultName;
  const result = { name, warning: '', switchedFrom: '', error: '' };
  if (mode !== 'review' || !providers[name]) return result;

  const refuse = (reason) => {
    if (allowSelfReview) {
      result.warning = `[SELF_REVIEW_WARNING] ${reason} Continuing because --allow-self-review was given.`;
    } else {
      result.error = `[SELF_REVIEW_BLOCKED] ${reason} Ask the user before re-running with --allow-self-review.`;
    }
    return result;
  };

  if (!hostVendor) {
    if (hostModel && !explicitProvider) {
      return refuse(`Cannot tell the vendor of host model "${hostModel}"; pass --provider with a reviewer from another vendor.`);
    }
    if (multiModelHost && !explicitProvider) {
      return refuse(
        'This host can run models from several vendors, so the reviewer cannot be chosen safely. ' +
          'Pass --host-model <the model you are running on> (or --provider <a reviewer from another vendor>).'
      );
    }
    return result;
  }

  const vendor = getProviderVendor(providers[name], model, name);
  if (!vendor) {
    // e.g. a Copilot reviewer on model "auto": it may pick a model from the host's own vendor
    return refuse(
      `Cannot tell which vendor reviewer "${name}" runs on; give it a defaultModel (or "vendor") in config.json, or pass --model.`
    );
  }
  if (vendor !== hostVendor) return result;

  if (explicitProvider) {
    return refuse(`Reviewer "${name}" is the same vendor (${vendor}) as the host agent.`);
  }
  // Only switch to a reviewer whose CLI is actually installed: a configured but missing CLI
  // (e.g. codex in the default profile) would otherwise turn every review into "not found in PATH".
  const others = Object.keys(providers).filter((n) => {
    // With --model, the alternative runs that model too (agy/Copilot can run Claude), so judge it by that model.
    const v = getProviderVendor(providers[n], model, n);
    return n !== name && v && v !== hostVendor;
  });
  const alt = others.find((n) => isInstalled(providers[n], n));
  if (alt) {
    result.name = alt;
    result.switchedFrom = name;
    return result;
  }
  return refuse(
    `No reviewer from a vendor other than ${hostVendor} is installed` +
      (others.length ? ` (configured but not installed: ${others.join(', ')}).` : ' or configured.') +
      ' Install or configure one for a real second opinion.'
  );
}

/** Pick the provider for this run from the host (`--host`, `--host-model`) and report any switch or warning. */
function resolveCliProvider(profile, mode, opts) {
  const host = describeHost(opts.hostModel ? { hostModel: opts.hostModel } : undefined);
  const selection = selectCliProvider(profile, {
    mode,
    explicitProvider: opts.provider,
    model: opts.model,
    hostVendor: host.vendor,
    hostModel: host.model,
    multiModelHost: host.multiModel,
    allowSelfReview: opts.allowSelfReview,
  });
  const providerName = selection.name;
  const providerCfg = profile.cliProviders?.[providerName];
  const model = opts.model || providerCfg?.defaultModel || null;
  if (selection.switchedFrom) {
    process.stderr.write(
      `[CROSS_VENDOR] Host is ${host.vendor}; using reviewer "${providerName}" instead of "${selection.switchedFrom}" (never self-review).\n`
    );
  }
  if (selection.warning) process.stderr.write(`${selection.warning}\n`);
  return { providerName, providerCfg, model, selectionError: selection.error };
}

module.exports = { selectCliProvider, resolveCliProvider };
