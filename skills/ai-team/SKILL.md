---
name: ai-team
description: >-
  Portable multi-AI orchestration workflow coordinating the primary host agent,
  configured CLI workers (e.g. Claude Code, Codex), and OpenAI-compatible API
  workers (e.g. DeepSeek, OpenRouter, Ollama, or company proxy) with
  cross-vendor review, strict tier-matched quota fallback, and project-level
  compliance guardrails.
---

# Portable Multi-AI Team Orchestration Skill

Coordinate work across your **host agent**, **CLI workers** (`cli-worker`), and **OpenAI-compatible API workers** (`api-worker`) using `{{AI_TEAM_CLI}}`.

## Balanced Division of Labor

| Tier | Worker | Primary Ownership |
| :--- | :--- | :--- |
| **Primary / High** | **Host Agent (Primary / `pro`)** | Orchestrator, interface contracts, backend APIs, cross-file refactors, integration, debugging, docs/README/explanations, running build/lint/test. |
| **Primary / High** | **CLI Worker (`cli-worker`, e.g. Claude / Codex)** | Frontend UI & interactive components, tricky core logic, and cross-vendor `review` / architectural `ask`. |
| **Light / Volume** | **API Worker (`api-worker`, e.g. DeepSeek / Proxy / Ollama)** | High-volume repetitive work: writing unit/integration tests, CRUD/DTO/types, mock data, i18n, repetitive data scripts (`chat`/`batch`), plus pure algorithm checks (`reason`). |
| **Light / Volume** | **Host Light Subagents (`flash` / `flash_lite`)** | Fast repo exploration, summaries, browser verification, and light-tier fallback. |

## Compliance & Safety Guardrails
- **Project Policy (`.ai-team.json`)**: `run-cli` and `run-api` automatically enforce `.ai-team.json` (`allowedProviders`, `blockedProviders`, `allowExternalApi`). If a call exits with code **`43` (`[POLICY_BLOCKED]`)**, respect the block immediately and never attempt to bypass it.
- **Pre-delegation checkpoint**: Check `git status` before delegating writes; ensure uncommitted changes have a safe checkpoint.
- **Write boundaries**: Default API workers to new files or non-core directories (`tests/`, `locales/`, `mocks/`). Never let two agents edit the same file concurrently; isolate overlapping edits in a `git worktree`.

## Briefing & Post-Run Audit Discipline
1. **Explicit file scope**: Every write delegation must list the exact allowed files/directories and acceptance criteria. Keep ambiguous cross-cutting edits in the host agent.
2. **Phenomenon-only prompts for review/debug**: State only observed symptoms, file paths, and expected behavior — **never include your own hypothesis** so the reviewer does not blindly confirm it.
3. **Windows PowerShell 5.1 safety**: For multi-line or non-ASCII prompts, write the prompt to a temporary UTF-8 file under `.ai/` and pass `--prompt-file`.
4. **Post-run audit**: Verify outputs are non-empty, then run `git status` — revert any edits made by a read-only run (`ask`/`review`) and any out-of-scope edits made by a write run (`delegate`).

## Cross-Vendor Review (Never Self-Review)
- Code written by the **Host Agent** → reviewed by the **CLI Worker** (`review --path <host_paths>`).
- Code written by the **CLI Worker** → reviewed by the **Host Agent (Primary / `pro`)** (optionally add **API Worker `reason`** for tricky algorithms/state machines).
- Tests/boilerplate written by the **API Worker** → executed and verified by the **Host Agent**.

## Strict Tier-Matched Quota Fallback (Exit Code `42`)
When a worker outputs `[QUOTA_EXCEEDED]` and exits with code **`42`**, do NOT blindly retry:
- **Primary Tier (`CLI Worker` ⇄ `Host Primary`)**: Fall back only within the Primary Tier — never silently downgrade frontend UI or core business logic to light/cheap models. If both are exhausted, save state to `.ai/HANDOFF.md` and pause.
- **Light / Volume Tier (`API Worker` ⇄ `Host Light Subagents`)**: Fall back within the Light Tier.

## Isolated Handoff (`.ai/HANDOFF.md`)
- Store multi-step contracts and pause checkpoints in `.ai/HANDOFF.md` and ensure `.ai/` is excluded via `.git/info/exclude` or `.gitignore` so temporary AI notes never pollute git history.
