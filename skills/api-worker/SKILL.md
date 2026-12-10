---
name: api-worker
description: >-
  Send high-volume, repetitive coding work (unit tests, CRUD/types, mocks,
  i18n, batch file transforms, pure algorithm checks) to a cheap
  OpenAI-compatible API (DeepSeek, OpenRouter, Ollama, company LLM proxy) via
  `ai-team-kit run-api`, with prefix-cached batching. Use when the user wants
  bulk generation done by a cheaper model, or a quick reasoning check on one
  file.
---

# OpenAI-Compatible API Worker

Invoke configured API providers (`deepseek`, `ollama`, `company-proxy`, …) through `{{AI_TEAM_CLI}} run-api`, with project compliance checks (exit `43`), quota detection (exit `42`), automatic retry of 5xx and transient 429 rate limits, and Prefix Cache optimization.

> **Timeouts:** a `batch` over many files can run for several minutes. Set your shell tool timeout to ≥ 600000 ms or run it in the background.

## Modes

### 1. Status Check
```bash
{{AI_TEAM_CLI}} run-api status
```

### 2. Single Task (`chat`)
```bash
{{AI_TEAM_CLI}} run-api chat --cwd "<project_path>" --file "src/utils/date.ts" --prompt "Write unit tests covering edge cases." --out "tests/date.test.ts" --strip-fences
```
Optional flags: `--provider <name>`, `--profile <name>`, `--context-file <path>`, `--prompt-file <path>`, `--system <text>`, `--model <model>`, `--max-tokens <n>`, `--temperature <n>`, `--timeout-ms <ms>`.

### 3. Prefix-Cached Batch Processing (`batch`)
Pass shared types or a 1-file example via `--context-file` so they stay in the fixed `system` prefix and hit automatic **Prefix Caching** across all files. The first file runs alone to warm the cache, then the rest run concurrently.
```bash
{{AI_TEAM_CLI}} run-api batch --cwd "<project_path>" --context-file "src/types.ts" --files "src/a.ts,src/b.ts" --out-dir "tests" --out-suffix ".test.ts" --prompt "Write unit tests matching project conventions."
```
Optional flags: `--concurrency <n>` (default `4`), `--in-place` (only when every file is git-clean), `--skip-existing` (resume: skip files whose output already exists), `--no-warmup`.

Outputs are refused (not written) when the model returns empty content or is truncated (`finish_reason != stop`). Outer code fences are removed only when they wrap the whole answer; Markdown/text outputs are never unwrapped from inner code blocks.

### 4. Pure Reasoning (`reason`)
```bash
{{AI_TEAM_CLI}} run-api reason --cwd "<project_path>" --file "src/state-machine.ts" --prompt "Find unreachable states or race conditions."
```
Optional flags: `--show-reasoning`.

## Exit codes
`0` ok · `1` error (some batch files failed) · `2` usage/config error · `42` `[QUOTA_EXCEEDED]` (rate limits were already retried; resume a batch later with `--skip-existing`) · `43` `[POLICY_BLOCKED]` (do not bypass)
