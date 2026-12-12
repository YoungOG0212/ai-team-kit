'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function toPosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function hashFile(absPath) {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      return `symlink:${fs.readlinkSync(absPath)}`;
    }
    if (!stat.isFile()) return `nonfile:${stat.mode}`;
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch (e) {
    return `err:${e.code || e.message}`;
  }
}

const IGNORED_HASH_MAX_BYTES = 1024 * 1024;

function fingerprintIgnored(absPath) {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isFile() && stat.size > IGNORED_HASH_MAX_BYTES) return `stat:${stat.size}:${stat.mtimeMs}`;
  } catch (_) {}
  return hashFile(absPath);
}

function withEmptyHooksDir(fn) {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-nohooks-'));
  try {
    return fn(emptyDir);
  } finally {
    try {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

// `--literal-pathspecs`: file names such as Next.js `app/[id]/page.tsx` must never be read as globs,
// or `git restore -- app/[id]/page.tsx` would also restore `app/i/page.tsx` and wipe the user's edits there.
function runSafeGit(cwd, args, emptyHooksDir) {
  const baseArgs = ['--literal-pathspecs', '-c', 'core.fsmonitor=false'];
  if (emptyHooksDir) baseArgs.push('-c', `core.hooksPath=${emptyHooksDir}`);
  return execFileSync('git', [...baseArgs, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function canonicalPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch (_) {
    return abs;
  }
}

/**
 * Where the repository around `cwd` lives: `{ cwd, topLevel, gitDir }` from a single `git rev-parse`.
 * Throws outside a work tree.
 */
function locateGit(cwd) {
  const absCwd = canonicalPath(cwd);
  const [topLevel, gitDir] = runSafeGit(absCwd, ['rev-parse', '--show-toplevel', '--git-dir']).trim().split(/\r?\n/);
  if (!topLevel || !gitDir) throw new Error(`not a git work tree: ${absCwd}`);
  return { cwd: absCwd, topLevel: canonicalPath(topLevel), gitDir: path.resolve(absCwd, gitDir) };
}

function getHeadCommit(cwd) {
  try {
    return runSafeGit(cwd, ['rev-parse', 'HEAD']).trim();
  } catch (_) {
    return null; // unborn HEAD
  }
}

/**
 * Hash security-sensitive git metadata (`.git/config`, `.git/info/attributes`, `.git/hooks/*`)
 * so a worker with write access cannot plant a hook or clean/smudge filter to execute shell commands
 * during `git status` or `--revert-out-of-scope`.
 */
function snapshotGitMeta(gitDir) {
  const meta = new Map();
  const singleFiles = ['config', path.join('info', 'attributes')];
  for (const rel of singleFiles) {
    const abs = path.join(gitDir, rel);
    if (fs.existsSync(abs)) meta.set(toPosix(rel), hashFile(abs));
  }
  const hooksDir = path.join(gitDir, 'hooks');
  if (fs.existsSync(hooksDir)) {
    const walkHooks = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = toPosix(path.relative(gitDir, abs));
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          walkHooks(abs);
        } else {
          meta.set(rel, hashFile(abs));
        }
      }
    };
    walkHooks(hooksDir);
  }
  return meta;
}

function diffGitMeta(beforeMeta, afterMeta) {
  const changed = [];
  const keys = new Set([...beforeMeta.keys(), ...afterMeta.keys()]);
  for (const k of keys) {
    if (beforeMeta.get(k) !== afterMeta.get(k)) {
      changed.push(`.git/${k}`);
    }
  }
  return changed.sort();
}

/**
 * Snapshot all dirty + untracked paths, HEAD commit, and sensitive `.git` metadata.
 */
function snapshotGitChanges(cwd, location = locateGit(cwd)) {
  const { cwd: absCwd, topLevel, gitDir } = location;
  const head = getHeadCommit(topLevel);
  const gitMeta = snapshotGitMeta(gitDir);

  const out = withEmptyHooksDir((emptyHooks) =>
    // `--ignored=matching` lists ignored files one by one (e.g. `.env`) but stops at ignored folders
    // (`node_modules/`), which are skipped below: hashing everything inside them would be far too slow.
    runSafeGit(topLevel, ['status', '--porcelain', '-z', '-uall', '--ignored=matching'], emptyHooks)
  );

  const map = new Map();
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const repoRel = entry.slice(3);
    const ignored = status === '!!';
    if (ignored && repoRel.endsWith('/')) continue;

    // For renames/copies (`R`/`C` in X or Y), the next NUL-delimited field is the original path
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const origRepoRel = entries[++i];
      if (origRepoRel) {
        const origAbs = path.resolve(topLevel, origRepoRel);
        const origRelFromCwd = toPosix(path.relative(absCwd, origAbs));
        map.set(origRelFromCwd, {
          status: 'D ',
          repoRel: toPosix(origRepoRel),
          abs: origAbs,
          untracked: false,
          stagedNew: false,
          hash: null,
        });
      }
    }

    const abs = path.resolve(topLevel, repoRel);
    const relFromCwd = toPosix(path.relative(absCwd, abs));
    const exists = fs.existsSync(abs);
    map.set(relFromCwd, {
      status,
      repoRel: toPosix(repoRel),
      abs,
      untracked: status === '??',
      ignored,
      stagedNew: status[0] === 'A',
      hash: exists ? (ignored ? fingerprintIgnored(abs) : hashFile(abs)) : null,
    });
  }
  return { topLevel, gitDir, cwd: absCwd, head, gitMeta, entries: map };
}

/**
 * Compute files created, modified, deleted, reset, or committed between `before` and `after` snapshots,
 * plus any `.git` metadata/hook tampering. Ignores internal `.ai/` scratch files.
 */
function diffGitSnapshots(before, after) {
  const touchedMap = new Map();
  const addTouched = (item) => {
    if (item.path === '.ai' || item.path.startsWith('.ai/')) return;
    if (!touchedMap.has(item.path)) touchedMap.set(item.path, item);
  };

  // 1. Files present in `after` that were added or changed since `before`
  for (const [rel, afterInfo] of after.entries.entries()) {
    const prev = before.entries.get(rel);
    if (!prev) {
      addTouched({
        path: rel,
        repoRel: afterInfo.repoRel,
        abs: afterInfo.abs,
        kind:
          afterInfo.untracked || afterInfo.ignored || afterInfo.stagedNew
            ? 'added'
            : afterInfo.hash === null
              ? 'deleted'
              : 'modified',
        stagedNew: afterInfo.stagedNew,
        ignored: !!afterInfo.ignored,
        wasDirtyBefore: false,
        committed: false,
      });
    } else if (prev.hash !== afterInfo.hash || prev.status !== afterInfo.status) {
      addTouched({
        path: rel,
        repoRel: afterInfo.repoRel,
        abs: afterInfo.abs,
        kind: afterInfo.hash === null ? 'deleted' : 'modified',
        stagedNew: afterInfo.stagedNew,
        ignored: !!(afterInfo.ignored || prev.ignored),
        wasDirtyBefore: true,
        committed: false,
      });
    }
  }

  // 2. Files present in `before` that vanished in `after` (e.g. worker reset user's pre-dirty edit)
  for (const [rel, prevInfo] of before.entries.entries()) {
    if (!after.entries.has(rel)) {
      addTouched({
        path: rel,
        repoRel: prevInfo.repoRel,
        abs: prevInfo.abs,
        kind: prevInfo.ignored ? 'deleted' : 'reset',
        stagedNew: false,
        ignored: !!prevInfo.ignored,
        wasDirtyBefore: true,
        committed: false,
      });
    }
  }

  // 3. Files committed by the worker (`HEAD` moved between before and after)
  if (before.head && after.head && before.head !== after.head) {
    try {
      const committedOut = runSafeGit(after.topLevel, [
        'diff',
        '--name-only',
        '-z',
        `${before.head}..${after.head}`,
      ]);
      for (const repoRel of committedOut.split('\0').filter(Boolean)) {
        const abs = path.resolve(after.topLevel, repoRel);
        const rel = toPosix(path.relative(after.cwd, abs));
        addTouched({
          path: rel,
          repoRel: toPosix(repoRel),
          abs,
          kind: 'committed',
          stagedNew: false,
          wasDirtyBefore: before.entries.has(rel),
          committed: true,
        });
      }
    } catch (_) {
      addTouched({
        path: '.git/HEAD',
        repoRel: '.git/HEAD',
        abs: path.join(after.gitDir, 'HEAD'),
        kind: 'committed',
        stagedNew: false,
        wasDirtyBefore: false,
        committed: true,
      });
    }
  }

  // 4. Security-sensitive `.git` metadata/hook tampering
  const metaTampered = diffGitMeta(before.gitMeta, after.gitMeta);
  for (const metaRel of metaTampered) {
    addTouched({
      path: metaRel,
      repoRel: metaRel,
      abs: path.join(after.topLevel, metaRel),
      kind: 'git-meta',
      stagedNew: false,
      wasDirtyBefore: false,
      committed: false,
      isGitMeta: true,
    });
  }

  const touched = [...touchedMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  touched.metaTampered = metaTampered;
  return touched;
}

function globToRegex(pattern) {
  const norm = toPosix(pattern);
  let re = '';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

/**
 * Normalize scopes relative to `cwd`. Rejects scopes pointing outside `cwd` (`..`).
 */
function normalizeScopes(scopes, cwd) {
  const absCwd = cwd ? canonicalPath(cwd) : null;
  const out = [];
  for (const raw of scopes || []) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const isGlob = trimmed.includes('*') || trimmed.includes('?');
    let norm;
    if (isGlob) {
      norm = toPosix(trimmed);
      if (norm.startsWith('..') || path.isAbsolute(trimmed)) {
        throw new Error(`Invalid --scope "${raw}": glob scopes must be relative inside --cwd.`);
      }
    } else if (absCwd) {
      const resolvedScope = path.isAbsolute(trimmed) ? canonicalPath(trimmed) : path.resolve(absCwd, trimmed);
      norm = toPosix(path.relative(absCwd, resolvedScope));
      if (norm === '..' || norm.startsWith('../')) {
        throw new Error(`Invalid --scope "${raw}": resolves outside --cwd (${norm}).`);
      }
    } else {
      norm = toPosix(path.normalize(trimmed));
      if (norm === '..' || norm.startsWith('../')) {
        throw new Error(`Invalid --scope "${raw}": must stay inside --cwd.`);
      }
    }
    out.push(norm);
  }
  return out;
}

function matchesScope(relPath, scopes, cwd = null) {
  const normPath = toPosix(relPath);
  // Never allow any scope (including `**`) to match `.git/*` metadata or files outside `cwd` (`../...`)
  if (normPath === '..' || normPath.startsWith('../') || normPath === '.git' || normPath.startsWith('.git/')) {
    return false;
  }
  const normalizedScopes = normalizeScopes(scopes, cwd);
  const cmpPath = process.platform === 'win32' ? normPath.toLowerCase() : normPath;

  for (const normScope of normalizedScopes) {
    if (!normScope || normScope === '.') return true;
    if (normScope.includes('*') || normScope.includes('?')) {
      if (globToRegex(normScope).test(normPath)) return true;
    } else {
      const cmpScope = process.platform === 'win32' ? normScope.toLowerCase() : normScope;
      if (cmpPath === cmpScope || cmpPath.startsWith(`${cmpScope}/`)) {
        return true;
      }
    }
  }
  return false;
}

function findOutOfScopeFiles(touchedFiles, scopes, cwd = null) {
  if (!scopes || !scopes.length) return [];
  return touchedFiles.filter((f) => f.isGitMeta || !matchesScope(f.path, scopes, cwd));
}

const BACKUP_ROOT = path.join('.ai', 'scope-backup');

function backupStamp() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
}

/**
 * Keep the current content of `item` under `backupDir` before a revert touches it. `move: true` renames
 * the file there (for files git has no copy of: untracked or staged-new), otherwise it is copied.
 * Returns true when the file is safe (backed up, or already gone); false means "do not touch it".
 */
function backupBeforeRevert(item, backupDir, realTop, { move }) {
  let stat;
  try {
    stat = fs.lstatSync(item.abs);
  } catch (e) {
    return e.code === 'ENOENT';
  }
  const dest = path.join(backupDir, ...String(item.repoRel).split('/'));
  const destParent = path.dirname(dest);
  fs.mkdirSync(destParent, { recursive: true });
  const parentReal = fs.realpathSync.native(destParent);
  if (parentReal !== realTop && !parentReal.startsWith(realTop + path.sep)) return false;
  if (move) {
    try {
      fs.renameSync(item.abs, dest);
      return true;
    } catch (_) {
      // e.g. EXDEV or a locked file: fall back to copy, and only then remove the original below
    }
  }
  if (stat.isSymbolicLink()) {
    fs.writeFileSync(`${dest}.symlink.txt`, fs.readlinkSync(item.abs), 'utf8');
  } else if (stat.isFile()) {
    fs.copyFileSync(item.abs, dest);
  } else {
    return false;
  }
  if (move) fs.rmSync(item.abs, { force: true });
  return true;
}

/**
 * Safely revert out-of-scope changes created during a delegated run in 2 phases:
 * 0. If `.git/config`, `.git/hooks/*`, or `.git/info/attributes` was tampered with, refuse ALL reverts (fail-closed).
 * 1. Restore tracked files first (using `git restore --source=HEAD --staged --worktree` with empty `core.hooksPath`)
 *    so edits to `.gitignore` are undone BEFORE moving untracked files (prevents touching ignored `.env` files!).
 * 2. Re-check untracked status; only move away newly created untracked files that are STILL untracked after Phase 1.
 * Nothing is ever deleted: before a revert touches a file, its current content is kept under
 * `<repo>/.ai/scope-backup/<time>/` (new files are moved there, changed tracked files copied), because a change
 * made during the run may be someone else's (the host agent, the user, another worker) and git has no copy of it.
 * Files that were already dirty before delegation, or were committed, are never clobbered (`skipped`).
 * Returns `{ reverted, skipped, backupDir }` (`backupDir` is null when nothing was backed up).
 */
function revertOutOfScopeFiles(topLevel, outOfScope, { metaTampered = [], backupDir = null } = {}) {
  const reverted = [];
  const skipped = [];

  if (metaTampered.length > 0 || outOfScope.some((item) => item.isGitMeta)) {
    for (const item of outOfScope) {
      skipped.push({
        path: item.path,
        reason: 'git metadata/hooks tampered during delegation; refusing to run git revert (fail-closed)',
      });
    }
    return { reverted, skipped, backupDir: null };
  }

  const realTop = fs.realpathSync.native(topLevel);
  const backupRoot = backupDir ? path.resolve(backupDir) : path.join(realTop, BACKUP_ROOT, backupStamp());
  let backedUp = false;
  const keepCopy = (item, move) => {
    try {
      const ok = backupBeforeRevert(item, backupRoot, realTop, { move });
      if (!ok) {
        skipped.push({ path: item.path, reason: `could not back it up to ${backupRoot}; left as is` });
        return false;
      }
      if (!backedUp && !backupDir) {
        // Keep the backups out of `git status` (and out of the next audit) without touching `.git`.
        try {
          fs.writeFileSync(path.join(path.dirname(backupRoot), '.gitignore'), '*\n', { flag: 'wx' });
        } catch (_) {}
      }
      backedUp = true;
      return true;
    } catch (e) {
      skipped.push({ path: item.path, reason: `could not back it up (${e.message}); left as is` });
      return false;
    }
  };
  const trackedItems = [];
  const untrackedItems = [];

  for (const item of outOfScope) {
    if (item.ignored) {
      skipped.push({ path: item.path, reason: 'git-ignored file; git has no copy to restore it from, review it manually' });
      continue;
    }
    if (item.wasDirtyBefore) {
      skipped.push({ path: item.path, reason: 'already dirty before delegation; manual review required' });
      continue;
    }
    if (item.committed) {
      skipped.push({ path: item.path, reason: 'already committed by worker; manual review required' });
      continue;
    }
    if (item.kind === 'added' && !item.stagedNew) {
      untrackedItems.push(item);
    } else {
      trackedItems.push(item);
    }
  }

  withEmptyHooksDir((emptyHooks) => {
    // Phase 1: restore tracked files and unstage+move away staged new files (`A `)
    for (const item of trackedItems) {
      try {
        if (item.stagedNew) {
          const parentReal = fs.realpathSync.native(path.dirname(item.abs));
          if (parentReal !== realTop && !parentReal.startsWith(realTop + path.sep)) {
            skipped.push({ path: item.path, reason: 'path resolves outside repository root' });
            continue;
          }
          if (!keepCopy(item, true)) continue;
          runSafeGit(topLevel, ['rm', '-f', '--cached', '--', item.repoRel], emptyHooks);
          reverted.push(item.path);
        } else {
          if (!keepCopy(item, false)) continue;
          runSafeGit(topLevel, ['restore', '--source=HEAD', '--staged', '--worktree', '--', item.repoRel], emptyHooks);
          reverted.push(item.path);
        }
      } catch (e) {
        skipped.push({ path: item.path, reason: e.message });
      }
    }

    // Phase 2: re-check untracked status after restoring tracked files (e.g. `.gitignore`), then move genuine new files away
    if (untrackedItems.length > 0) {
      let stillUntracked = new Set();
      try {
        const statusOut = runSafeGit(topLevel, ['status', '--porcelain', '-z', '-uall'], emptyHooks);
        for (const entry of statusOut.split('\0')) {
          if (entry && entry.startsWith('?? ')) {
            stillUntracked.add(toPosix(entry.slice(3)));
          }
        }
      } catch (_) {}

      for (const item of untrackedItems) {
        if (!stillUntracked.has(item.repoRel)) {
          // Restoring `.gitignore` made this pre-existing ignored file ignored again — do NOT move it!
          skipped.push({
            path: item.path,
            reason: 'no longer untracked after restoring tracked files (likely pre-existing git-ignored file)',
          });
          continue;
        }
        try {
          const parentReal = fs.realpathSync.native(path.dirname(item.abs));
          if (parentReal !== realTop && !parentReal.startsWith(realTop + path.sep)) {
            skipped.push({ path: item.path, reason: 'path resolves outside repository root' });
            continue;
          }
          if (!keepCopy(item, true)) continue;
          reverted.push(item.path);
        } catch (e) {
          skipped.push({ path: item.path, reason: e.message });
        }
      }
    }
  });

  return { reverted, skipped, backupDir: backedUp ? backupRoot : null };
}

/**
 * Audit a finished delegation against `scopes`, optionally reverting out-of-scope changes.
 * `.git` config/attributes/hooks are compared FIRST: if the worker changed them, `git status` is not run,
 * because a planted clean filter would execute outside the worker's sandbox.
 * `readOnly: true` treats every touched file as a violation (for read-only runs, `scopes` is ignored).
 * `attribute(item)` (optional) says who changed a file: 'worker', 'other' or 'unknown'. Out-of-scope changes
 * known to be someone else's ('other': the worker's own log shows it never wrote there and ran nothing that
 * could have) are listed in `foreignChanges` and left alone; they are not violations and are never reverted.
 */
function auditDelegation(before, cwd, scopes, { revert = false, readOnly = false, attribute = null } = {}) {
  const earlyTampered = diffGitMeta(before.gitMeta, snapshotGitMeta(before.gitDir));
  if (earlyTampered.length > 0) {
    return {
      touchedFiles: earlyTampered,
      outOfScope: earlyTampered,
      reverted: revert ? [] : undefined,
      revertSkipped: revert
        ? earlyTampered.map((p) => ({
            path: p,
            reason: 'git metadata/hooks changed during delegation; did not run git status or any revert (fail-closed)',
          }))
        : undefined,
      metaTampered: earlyTampered,
    };
  }
  // Reuse where the repository was found before the run: the worker cannot redirect the audit elsewhere.
  const after = snapshotGitChanges(cwd, { cwd: before.cwd, topLevel: before.topLevel, gitDir: before.gitDir });
  const touched = diffGitSnapshots(before, after);
  const candidates = readOnly ? touched : findOutOfScopeFiles(touched, scopes, cwd);
  const foreign = [];
  const violations = [];
  for (const item of candidates) {
    // `.git` metadata changes are always violations, whoever made them.
    if (attribute && !item.isGitMeta && attribute(item) === 'other') foreign.push(item);
    else violations.push(item);
  }
  const result = {
    touchedFiles: touched.map((t) => t.path),
    outOfScope: violations.map((v) => v.path),
    foreignChanges: foreign.map((v) => v.path),
    reverted: undefined,
    revertSkipped: undefined,
    backupDir: null,
    metaTampered: touched.metaTampered || [],
  };
  if (revert) {
    result.reverted = [];
    result.revertSkipped = [];
    if (violations.length > 0) {
      const rev = revertOutOfScopeFiles(before.topLevel, violations, { metaTampered: result.metaTampered });
      result.reverted = rev.reverted;
      result.revertSkipped = rev.skipped;
      result.backupDir = rev.backupDir;
    }
  }
  return result;
}

module.exports = {
  auditDelegation,
  locateGit,
  canonicalPath,
  snapshotGitChanges,
  diffGitSnapshots,
  normalizeScopes,
  matchesScope,
  findOutOfScopeFiles,
  revertOutOfScopeFiles,
};
