---
name: cli-worker
description: >-
  Run another headless CLI coding agent (Claude Code, Codex, GitHub Copilot
  CLI, Antigravity CLI) through `ai-team-kit run-cli` for a cross-vendor code review of your
  diff, a read-only second opinion on architecture or a bug, or a scoped
  delegated task. Use when the user asks for a review / second opinion from
  another AI, or when handing a well-scoped UI or logic task to another agent.
---

# CLI Worker

Invoke configured headless CLI agents (`claude`, `codex`, `copilot`, `agy`, …) through `{{AI_TEAM_CLI}} run-cli`, with compliance checks (exit `43`), quota detection (exit `42`), lockfile filtering, and Windows UTF-8 safety.

> **Timeouts:** `review`/`ask` can take up to 5 min and `delegate` up to 10 min. Set your shell tool timeout to ≥ 600000 ms (or run in the background) before calling. Exit `124` = the worker timed out: split the task or pass `--timeout-ms <ms>`.

## Modes

### 1. Status Check
```bash
{{AI_TEAM_CLI}} run-cli status
```

### 2. Scoped Cross-Vendor Code Review (`review`)
Reviews staged + unstaged + untracked changes (or `--ref <git_ref>`), excluding lockfiles, minified bundles and source maps. Use `--path` so the reviewer only sees files it did not write. A reviewer from a different vendor than yours is picked automatically. On a multi-model host (Antigravity, Copilot, Cursor, …) add `--host-model <the exact model you are running on>`, or the review is refused. Exit 2 with `[SELF_REVIEW_BLOCKED]` means no other-vendor reviewer is available: tell the user, and add `--allow-self-review` only if they accept a same-vendor review. `[MODEL_UNAVAILABLE]` means the worker's pinned model is not offered on this account: tell the user to change `defaultModel` for that provider.
```bash
{{AI_TEAM_CLI}} run-cli review --cwd "<project_path>" --path "src/api" --focus "Check edge cases and error handling"
```
Optional flags: `--provider <name>`, `--profile <name>`, `--ref <git_ref>`, `--max-turns <n>` (default: provider `defaultReviewMaxTurns`, else `6`), `--model <model>`, `--out <file>`, `--timeout-ms <ms>`, `--max-diff-bytes <n>` (default 256 KB, `0` = unlimited).

If the diff is too large (exit `2`), narrow it with more specific `--path` values instead of raising the limit.

### 3. Read-Only Consultation (`ask`)
State symptoms and file paths only (omit your hypothesis).
```bash
{{AI_TEAM_CLI}} run-cli ask --cwd "<project_path>" --prompt-file ".ai/ask.txt" --out ".ai/answer.md"
```
Optional flags: `--prompt "<text>"`, `--max-turns <n>` (default `6`), `--provider <name>`, `--model <model>`, `--timeout-ms <ms>`.

### 4. Scoped Delegation (`delegate`)
Always list exact allowed files and acceptance criteria in the prompt, and pass `--scope <path>` (repeatable; add `--revert-out-of-scope` to auto-revert unintended edits) so the script verifies boundaries automatically. Never edit the same files concurrently yourself.
```bash
{{AI_TEAM_CLI}} run-cli delegate --cwd "<project_path>" --prompt-file ".ai/task.txt" --scope "src/components" --max-turns 15
```
Add `--no-subagents` when a Claude Code worker should not start helpers of its own (cheaper, easier to audit).

### 5. Follow-Up in the Same Worker Session (`--resume`)
Every `review` / `ask` / `delegate` on a Claude Code or Copilot worker prints `[SESSION] <id>` (and `sessionId` with `--json`). To ask that same worker a follow-up — "explain finding 2", "is fix A or B safer?", "apply finding 1" — continue its session instead of sending the diff and context again:
```bash
{{AI_TEAM_CLI}} run-cli ask --cwd "<project_path>" --resume last --prompt "Explain finding 2 in more detail."
{{AI_TEAM_CLI}} run-cli delegate --cwd "<project_path>" --resume <id> --prompt "Apply finding 1 only." --scope "src/api"
```
`last` is the newest session started in that folder; otherwise pass the id (or its first 8+ characters). The session's provider and folder are reused, so leave out `--provider`. `--resume` works for `ask` and `delegate` only (a `review` always starts fresh) and not for Codex workers yet. Each run gets its own permissions: a resumed `ask` stays read-only, and a resumed `delegate` should still get `--scope`. Code the reviewer wrote through `delegate --resume` is now worker code: review it yourself. List sessions with `{{AI_TEAM_CLI}} sessions`.

After completion, read any `[SCOPE_VIOLATION]` / `[SCOPE_REVERTED]` / `[SCOPE_WARN]` lines (printed even when the worker failed or timed out), check `git status` yourself if `--scope` was omitted, and run the tests yourself. `--scope` reports edited git-ignored files such as `.env` but never reverts them, and cannot see changes inside ignored folders (`node_modules/`, `dist/`).

## Exit codes
`0` ok · `1` error · `2` usage/config error (incl. oversized diff) · `42` `[QUOTA_EXCEEDED]` · `43` `[POLICY_BLOCKED]` (do not bypass) · `44` `[SCOPE_VIOLATION]` · `124` timeout
