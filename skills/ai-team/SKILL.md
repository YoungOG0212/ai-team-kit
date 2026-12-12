---
name: ai-team
description: >-
  Multi-AI team workflow: split work between you (the host agent), a CLI
  worker (Claude Code / Codex / Copilot CLI) and a cheap OpenAI-compatible API
  worker (DeepSeek / OpenRouter / Ollama / company proxy), with cross-vendor
  review, tier-matched quota fallback and project compliance guardrails. Use
  when the user asks for a second opinion, cross-review, "let another AI check
  this", delegating bulk work (tests, mocks, i18n, CRUD) to a cheaper model,
  or coordinating several AI agents on one task.
---

# Multi-AI Team Orchestration

Coordinate work across **you (the host agent)**, **CLI workers** (`cli-worker` skill) and **OpenAI-compatible API workers** (`api-worker` skill) using `{{AI_TEAM_CLI}}`.

## When NOT to use the team

Delegation has real overhead (briefing, waiting, auditing). Do the work yourself when:
- The change is small (roughly < 50 lines or 1–2 files) or you already have full context.
- The task is exploratory / ambiguous and the spec would take longer to write than the code.
- The user did not ask for it and the work is not repetitive volume or worth a second opinion.

Use the team for: independent review of non-trivial changes, high-volume repetitive generation, or when the user explicitly asks.

## Division of Labor

| Tier | Worker | Primary Ownership |
| :--- | :--- | :--- |
| **Primary** | **Host agent (you, strongest model)** | Orchestration, interface contracts, backend APIs, cross-file refactors, integration, debugging, docs, running build/lint/test. |
| **Primary** | **CLI worker (`cli-worker`)** | Frontend UI & interactive components, tricky core logic, cross-vendor `review` and architectural `ask`. |
| **Light** | **API worker (`api-worker`)** | High-volume repetitive work: unit/integration tests, CRUD/DTO/types, mock data, i18n, data scripts (`chat`/`batch`), plus pure algorithm checks (`reason`). |
| **Light** | **Your own light/fast subagents** (whatever your runtime offers: e.g. Haiku/Explore subagents, Gemini Flash, a mini model) | Repo exploration, summaries, browser verification, light-tier fallback. |

## Running workers: timeouts

Workers are slow: `review`/`ask` can take up to 5 minutes and `delegate` up to 10 minutes.
**Before calling `run-cli` or `run-api batch`, raise your shell tool's timeout to at least 10 minutes (600000 ms) or run the command in the background** and wait for it. Many hosts default to ~2 minutes and will kill the worker mid-run. If a worker itself times out (exit `124`), split the task or pass `--timeout-ms`.

## Compliance & Safety Guardrails
- **Project policy (`.ai-team.json`)**: `run-cli` and `run-api` enforce every `.ai-team.json` from the working directory up to the filesystem root (and the main checkout of a git worktree); `run-cli` also enforces policies in subfolders of `--cwd`. Run `{{AI_TEAM_CLI}} policy --cwd <dir>` to see which apply. If a call exits with code **`43` (`[POLICY_BLOCKED]`)**, respect the block immediately: do not retry with another provider, `--cwd`, inline file contents, curl, or any other route. Tell the user what was blocked.
- **Pre-delegation checkpoint**: Check `git status` before delegating writes; make sure uncommitted changes have a safe checkpoint.
- **Write boundaries**: Default API workers to new files or non-core directories (`tests/`, `locales/`, `mocks/`). Never let two agents edit the same file concurrently; isolate overlapping edits in a `git worktree`. While a scoped `delegate` runs, do not write in its `--cwd` yourself: the scope audit cannot always tell your files from the worker's, and may move yours to `.ai/scope-backup/`.
- **Protected folders**: a headless Claude Code worker cannot write under `~/.claude/` (it is a sensitive location and headless runs cannot ask for approval). `run-cli delegate` refuses such a `--cwd` with exit **`45` (`[WORKER_BLOCKED]`)**, and also exits `45` when the worker's writes were refused and it changed nothing. Do not retry the same way: write those files yourself, or delegate in a copy outside `~/.claude/` and copy the result back.

## Briefing & Post-Run Audit Discipline
1. **Explicit file scope**: Every write delegation must list the exact allowed files/directories and acceptance criteria. Keep ambiguous cross-cutting edits yourself.
2. **Phenomenon-only prompts for review/debug**: State only observed symptoms, file paths and expected behavior — **never include your own hypothesis**, so the reviewer does not just confirm it.
3. **Windows PowerShell 5.1 safety**: For multi-line or non-ASCII prompts, write the prompt to a temporary UTF-8 file under `.ai/` and pass `--prompt-file`.
4. **Post-run audit**: Verify outputs are non-empty, then run `git status` — revert any edits made by a read-only run (`ask`/`review`) and any out-of-scope edits made by a write run (`delegate`). Run the tests yourself; never trust a worker's claim that they pass.

## Cross-Vendor Review (Never Self-Review)
- Code written by **you** → reviewed by the **CLI worker** (`review --path <your_paths>`). When your vendor is known, `run-cli review` automatically picks a reviewer from a different vendor. On a multi-model host (Antigravity, Copilot, Cursor, …) add `--host-model <the exact model you are running on>` to every `review`, so the kit knows your vendor. If it exits 2 with `[SELF_REVIEW_BLOCKED]`, no reviewer from another vendor is configured and installed (the message names any that are configured but missing): tell the user, and only re-run with `--allow-self-review` if the user agrees to a same-vendor review.
- Follow-up questions about a review go to the **same reviewer session**: `run-cli ask --resume last --prompt "..."` (Claude Code / Copilot workers). It already has the diff, so do not paste it again.
- Code written by the **CLI worker** (including fixes applied with `delegate --resume`) → reviewed by **you** (optionally add API worker `reason` for tricky algorithms/state machines).
- Tests/boilerplate written by the **API worker** → executed and verified by **you**.

## Strict Tier-Matched Quota Fallback (Exit Code `42`)
When a worker outputs `[QUOTA_EXCEEDED]` and exits with **`42`**, do NOT blindly retry (transient rate limits were already retried internally):
- **Primary tier (CLI worker ⇄ you)**: Fall back only within the primary tier — never silently downgrade frontend UI or core business logic to light/cheap models. If both are exhausted, save state to `.ai/HANDOFF.md` and pause.
- **Light tier (API worker ⇄ your light subagents)**: Fall back within the light tier. A `batch` that stopped on quota can be resumed later with `--skip-existing`.

## Isolated Handoff (`.ai/HANDOFF.md`)
- Store multi-step contracts and pause checkpoints in `.ai/HANDOFF.md`; `.ai/` is added to `.git/info/exclude` automatically so temporary AI notes never pollute git history.
