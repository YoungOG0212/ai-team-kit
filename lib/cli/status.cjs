'use strict';

const { buildProviderCommand } = require('./commands.cjs');
const { isQuotaError, spawnWorker } = require('./worker.cjs');

function describeStatusProbeFailure(probe, providerName) {
  if (probe.error) return probe.error.message;
  if (probe.status === null && probe.signal) {
    return `CLI provider "${providerName}" was stopped by ${probe.signal} before it finished.`;
  }
  return (probe.stderr || probe.stdout || '').trim() || `exit ${probe.status}`;
}

function probeOutcome(probe) {
  if (probe.error) return probe.error.code === 'ETIMEDOUT' ? 'timed out' : 'error';
  if (probe.status === null && probe.signal) return `stopped by ${probe.signal}`;
  return `exit ${probe.status ?? 'error'}`;
}

/** `run-cli status`: is the CLI installed, signed in and able to answer? */
function runStatusMode(ctx) {
  const { mode, opts, cwd, env, bin, kind, profileName, providerName, providerCfg } = ctx;
  const started = Date.now();
  const ver = spawnWorker(bin, ['--version'], { cwd, env, timeoutMs: 15000 });
  const versionStr = (ver.stdout || ver.stderr || '').trim();
  const cmdSpec = buildProviderCommand(kind, 'status', { providerCfg });
  const probe = spawnWorker(bin, cmdSpec.args, { cwd, env, input: cmdSpec.stdin, timeoutMs: 45000 });
  const durationMs = Date.now() - started;
  const ready = !probe.error && probe.status === 0 && /READY/i.test(probe.stdout || '');
  const exitCode = ready ? 0 : isQuotaError(`${probe.stdout}\n${probe.stderr}`) ? 42 : 1;
  const probeError = ready ? null : describeStatusProbeFailure(probe, providerName);
  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: ready,
        exitCode,
        mode,
        profile: profileName,
        provider: providerName,
        kind,
        binary: bin,
        version: versionStr,
        durationMs,
        error: probeError,
      })
    );
    return exitCode;
  }
  console.log('Profile:', profileName);
  console.log('CLI Provider:', providerName, `(${kind})`);
  console.log('Binary:', bin);
  console.log('Version:', versionStr);
  if (ready) {
    console.log('Auth status: OK (authenticated and ready)');
    return 0;
  }
  console.log(`Auth status: NOT READY (${probeOutcome(probe)})`);
  if (probe.error || (probe.status === null && probe.signal)) console.log('ERROR:', probeError);
  if (probe.stdout) console.log('STDOUT:', probe.stdout.trim());
  if (probe.stderr) console.log('STDERR:', probe.stderr.trim());
  return exitCode;
}

module.exports = { describeStatusProbeFailure, runStatusMode };
