---
name: cli-worker
description: >-
  Invoke a configured headless CLI coding agent (e.g. Claude Code, Codex) for
  scoped code review, read-only architecture/debugging consultation, or scoped
  task delegation via `ai-team-kit run-cli`.
---

# Portable CLI Worker Skill

Invoke configured headless CLI agents (`claude`, `codex`, etc.) through `{{AI_TEAM_CLI}} run-cli` with automatic compliance checks (exit `43`), quota detection (exit `42`), lockfile filtering, and Windows UTF-8 safety.

## Modes

### 1. Status Check
```bash
{{AI_TEAM_CLI}} run-cli status
```

### 2. Scoped Cross-Vendor Code Review (`review`)
Automatically excludes lockfiles and minified bundles. Use `--path` so the CLI worker only reviews files it did not write.
```bash
{{AI_TEAM_CLI}} run-cli review --cwd "<project_path>" --path "src/api" --focus "Check edge cases and error handling"
```
Optional flags: `--provider <name>`, `--profile <name>`, `--ref <git_ref>`, `--max-turns <n>` (default `3`), `--model <model>`, `--out <file>`.

### 3. Read-Only Consultation (`ask`)
State symptoms and file paths only (omit your hypothesis).
```bash
{{AI_TEAM_CLI}} run-cli ask --cwd "<project_path>" --prompt-file ".ai/ask.txt" --out ".ai/answer.md"
```
Optional flags: `--prompt "<text>"`, `--max-turns <n>` (default `6`), `--provider <name>`, `--model <model>`.

### 4. Scoped Delegation (`delegate`)
Always list exact allowed files and acceptance criteria in the prompt. Never edit the same files concurrently from the host agent.
```bash
{{AI_TEAM_CLI}} run-cli delegate --cwd "<project_path>" --prompt-file ".ai/task.txt" --max-turns 15
```
After completion, check `git status` and revert any out-of-scope file modifications.
