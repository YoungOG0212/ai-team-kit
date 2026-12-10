---
name: api-worker
description: >-
  Invoke any configured OpenAI-compatible API provider (DeepSeek, OpenRouter,
  Ollama, or company LLM proxy) for high-volume repetitive coding tasks (unit
  tests, CRUD/types, mocks, i18n, batch transforms) with Prefix Cache batching
  via `ai-team-kit run-api`.
---

# Portable OpenAI-Compatible API Worker Skill

Invoke configured API providers (`deepseek`, `ollama`, `company-proxy`, etc.) through `{{AI_TEAM_CLI}} run-api` with project compliance checks (exit `43`), quota detection (exit `42`), automatic 5xx retry, and Prefix Cache optimization.

## Modes

### 1. Status Check
```bash
{{AI_TEAM_CLI}} run-api status
```

### 2. Single Task (`chat`)
```bash
{{AI_TEAM_CLI}} run-api chat --cwd "<project_path>" --file "src/utils/date.ts" --prompt "Write unit tests covering edge cases." --out "tests/date.test.ts" --strip-fences
```
Optional flags: `--provider <name>`, `--profile <name>`, `--context-file <path>`, `--prompt-file <path>`, `--model <model>`, `--max-tokens <n>`, `--temperature <n>`.

### 3. Prefix-Cached Batch Processing (`batch`)
Pass shared types or a 1-file example via `--context-file` so they stay in the fixed `system` prefix and hit automatic **Prefix Caching** across all files in the batch.
```bash
{{AI_TEAM_CLI}} run-api batch --cwd "<project_path>" --context-file "src/types.ts" --files "src/a.ts,src/b.ts" --out-dir "tests" --out-suffix ".test.ts" --prompt "Write unit tests matching project conventions."
```
Optional flags: `--concurrency <n>` (default `4`), `--in-place` (only when git-clean).

### 4. Pure Reasoning (`reason`)
```bash
{{AI_TEAM_CLI}} run-api reason --cwd "<project_path>" --file "src/state-machine.ts" --prompt "Find unreachable states or race conditions."
```
Optional flags: `--show-reasoning`.
