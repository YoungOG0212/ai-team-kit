'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Generated or vendored files a reviewer should not spend tokens on.
const EXCLUDE_DIFF_SPECS = [
  ':(exclude)*package-lock.json',
  ':(exclude)*pnpm-lock.yaml',
  ':(exclude)*yarn.lock',
  ':(exclude)*.lock',
  ':(exclude)*.min.js',
  ':(exclude)*.min.css',
  ':(exclude)*.map',
  ':(exclude).ai/*',
  ':(exclude).ai',
];

const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;

function pathspecArgs(paths) {
  return ['--', ...(paths.length ? paths : ['.']), ...EXCLUDE_DIFF_SPECS];
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** New (untracked, not ignored) text files as "new file" diffs, so a review also sees files never added. */
function buildUntrackedDiff(cwd, paths) {
  let files;
  try {
    files = git(cwd, ['ls-files', '--others', '--exclude-standard', ...pathspecArgs(paths)])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch (_) {
    return '';
  }

  const chunks = [];
  for (const rel of files) {
    try {
      const abs = path.join(cwd, rel);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue; // skip binary files
      const lines = buf.toString('utf8').split(/\r?\n/);
      chunks.push(
        `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` +
          lines.map((l) => `+${l}`).join('\n')
      );
    } catch (_) {}
  }
  return chunks.join('\n');
}

/** The diff to review: against `ref` when given, else the working tree's net changes plus untracked files. */
function readGitDiff(cwd, ref, paths) {
  const specs = pathspecArgs(paths);
  if (ref) return git(cwd, ['diff', ref, ...specs]);
  // Staged + unstaged as one net diff against HEAD: a file staged and then edited again shows only its
  // current state, not an intermediate version the reviewer would otherwise also read.
  let tracked;
  try {
    tracked = git(cwd, ['diff', 'HEAD', ...specs]);
  } catch (_) {
    // No commit yet (git's message may be localized, so do not parse it): everything tracked is staged.
    // Any other git failure fails here again and is reported.
    tracked = git(cwd, ['diff', '--cached', ...specs]);
  }
  return [tracked, buildUntrackedDiff(cwd, paths)].filter(Boolean).join('\n');
}

module.exports = { EXCLUDE_DIFF_SPECS, readGitDiff };
