'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { locateGit } = require('../scope.cjs');

/** Keep `entry` out of `git status` through `.git/info/exclude` (no-op outside a git repository). */
function ensureGitExclude(cwd, entry) {
  try {
    const excludePath = path.join(locateGit(cwd).gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (!existing.split(/\r?\n/).some((l) => l.trim() === entry)) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}${entry}\n`, 'utf8');
    }
  } catch (_) {}
}

/**
 * Safely stage a temporary file under `cwd/.ai/` using `lstatSync` (no symlink traversal),
 * exclusive create (`wx`), `0o600` permissions, and `.git/info/exclude` protection.
 */
function stageTempFile(cwd, prefix, ext, content) {
  const aiDir = path.join(cwd, '.ai');
  const st = fs.lstatSync(aiDir, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || st.isSymbolicLink())) {
    throw new Error(`${aiDir} exists and is not a regular directory`);
  }
  if (!st) {
    fs.mkdirSync(aiDir, { mode: 0o700 });
  }
  ensureGitExclude(cwd, '.ai/');
  const fileName = `${prefix}-${process.pid}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const fullPath = path.join(aiDir, fileName);
  fs.writeFileSync(fullPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  const relPath = path.relative(cwd, fullPath).replace(/\\/g, '/');

  const cleanup = () => {
    try {
      fs.rmSync(fullPath, { force: true });
    } catch (_) {}
  };
  return { fullPath, relPath, cleanup };
}

/** Run `fn(stage)` and always remove the staged temp file afterwards (also on Ctrl+C). */
function withStagedCleanup(fn) {
  let staged = null;
  const stage = (cwd, prefix, ext, content) => {
    staged = stageTempFile(cwd, prefix, ext, content);
    process.once('SIGINT', staged.cleanup);
    return staged;
  };
  try {
    return fn(stage);
  } finally {
    if (staged) {
      process.removeListener('SIGINT', staged.cleanup);
      staged.cleanup();
    }
  }
}

module.exports = { stageTempFile, withStagedCleanup };
