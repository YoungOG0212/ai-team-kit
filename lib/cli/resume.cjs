'use strict';

const { note } = require('../runlog.cjs');
const { canResume, newSessionId, recordSession, findSession, samePath } = require('../sessions.cjs');

/**
 * For `--resume`: look the session up and continue it with the same provider and in the same folder
 * (Claude Code keeps sessions per project folder). Sets `opts.resumeSession`; returns an error or null.
 */
function applyResume(opts) {
  if (!opts.resume) return null;
  const found = findSession(opts.resume, { cwd: opts.cwdGiven ? opts.cwd : process.cwd() });
  if (found.error) return `ERROR: ${found.error}`;
  const session = found.session;
  if (opts.provider && opts.provider !== session.provider) {
    return (
      `ERROR: Session ${session.id} belongs to provider "${session.provider}", not "${opts.provider}". ` +
      'Drop --provider, or start a new session.'
    );
  }
  if (!samePath(session.cwd, opts.cwd)) {
    if (opts.cwdGiven) {
      return `ERROR: Session ${session.id} was started in ${session.cwd}; resume it with --cwd "${session.cwd}".`;
    }
    opts.cwd = session.cwd;
  }
  opts.provider = session.provider;
  opts.resumeSession = session;
  return null;
}

/**
 * Pick the session for this run: the one being resumed, or a new id for CLIs that can resume later.
 * Returns `{ session }` (null when the CLI cannot resume) or `{ error }`.
 */
function resolveWorkerSession(mode, opts, kind) {
  if (opts.resumeSession) {
    if (!canResume(kind)) {
      return { error: `ERROR: --resume is not supported for "${kind}" workers yet (only claude and copilot).` };
    }
    if (opts.resumeSession.kind && opts.resumeSession.kind !== kind) {
      return {
        error: `ERROR: Session ${opts.resumeSession.id} was started with a "${opts.resumeSession.kind}" worker, but provider "${opts.provider}" is now "${kind}".`,
      };
    }
    return { session: { id: opts.resumeSession.id, resume: true } };
  }
  if (mode === 'status' || !canResume(kind)) return { session: null };
  return { session: { id: newSessionId(), resume: false } };
}

/** After the worker ran: remember its session so it can be resumed, and report the id. */
function attachSession(ctx, res, meta) {
  const { session } = ctx;
  // Only a run that succeeded is known to have a session to come back to (a worker that failed at
  // start-up, e.g. on an unavailable model, never created one).
  if (!session || res.error || res.status !== 0) return;
  meta.sessionId = session.id;
  meta.resumed = session.resume;
  note({ session: session.id, resumed: session.resume || undefined });
  recordSession({ id: session.id, provider: ctx.providerName, kind: ctx.kind, mode: ctx.mode, cwd: ctx.cwd });
}

module.exports = { applyResume, resolveWorkerSession, attachSession };
