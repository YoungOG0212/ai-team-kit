# ai-team-kit

[![CI](https://github.com/YoungOG0212/ai-team-kit/actions/workflows/test.yml/badge.svg)](https://github.com/YoungOG0212/ai-team-kit/actions/workflows/test.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

**English** | [繁體中文](./README.zh-TW.md) | [Changelog](./CHANGELOG.md)

Portable, zero-dependency multi-AI agent collaboration kit for **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **OpenCode**, **Windsurf**, **Cline**, **GitHub Copilot**, and any runtime supporting the `~/.agents/skills/` Agent Skills standard.

> **In plain terms:** Instead of relying on one AI to do everything (expensive, prone to self-review blind spots, breaks when hitting quota limits, and risky on company repos), `ai-team-kit` turns whichever AI you open into a **project lead** that delegates complex work to strong models, offloads repetitive bulk work to low-cost APIs, prioritizes **cross-vendor code review**, handles retries and quota handoffs cleanly, and blocks unauthorized external API calls on confidential projects.

## Key Features

- **Zero Dependencies & Cross-Platform**: Pure Node.js (>= 18), works on Windows (PowerShell 5.1+ / CMD), macOS, and Linux (CI runs all three).
- **Hard Scope Audit (`delegate --scope`, `exit 44`)**: Snapshots git state before/after delegation, flags out-of-scope file edits (`[SCOPE_VIOLATION]`), and supports `--revert-out-of-scope` to restore unintended changes while keeping pre-existing dirty edits intact. File names are matched literally (Next.js `app/[id]/` is safe). Edited git-ignored files such as `.env` are reported but never reverted (git has no copy of them), so ignored files your tests or build write outside the folders you allowed (e.g. `.eslintcache`, `*.log`) show up too: allow them with an extra `--scope "*.log"`; changes *inside* ignored folders (`node_modules/`, `dist/`) are not seen. If the worker changes `.git/config`, hooks or `info/attributes`, the audit stops before running git and reverts nothing. A revert never deletes: every file it touches is first moved or copied to `.ai/scope-backup/<time>/` (`[SCOPE_BACKUP]`), because a change made during the run may be someone else's. With a Claude Code worker, the kit reads the worker's own session log, and an out-of-scope change the worker never made (when it ran no shell command) is reported but left alone. Don't write in the same tree yourself while a delegate runs.
- **One-Command Health Check (`doctor`) & Structured `--json` Output**: Run `ai-team-kit doctor` to verify Node, config, runtime, installed skill versions, CLIs/env vars, and active policies; pass `--json` to any core command for deterministic machine-readable output.
- **Lightweight Run Log (`runs`)**: Every `run-cli` / `run-api` call adds one line to `~/.config/ai-team-kit/runs.jsonl` (provider, model, exit code, time, tokens — never prompts or answers). View recent runs with `ai-team-kit runs`.
- **Config-Driven Profiles (`personal` / `work` / `work-copilot`)**: Decouples portable skills from machine-local CLIs, endpoints, and API keys (`~/.config/ai-team-kit/config.json`). *Note: Profiles only select default providers; compliance blocking is enforced by `.ai-team.json`.*
- **Enterprise Compliance Guardrails (`.ai-team.json`)**: Hard-blocks unapproved or external providers (`exit 43`, `[POLICY_BLOCKED]`) *before* any CLI spawn or HTTP call. Strict schema — typos fail closed.
- **Cross-Vendor Review (Never Self-Review)**: When the host vendor is known (Claude Code, Codex, Gemini CLI, or any host that passes `--host-model`), `run-cli review` switches to an installed reviewer from another vendor. If there is none, or `--provider` picks a same-vendor reviewer, it refuses with `[SELF_REVIEW_BLOCKED]` (exit 2). A multi-model host (Antigravity, Copilot, Cursor, …) must pass `--host-model <its model>` or `--provider`. `--allow-self-review` lets it through with a warning.
- **Token & Latency Optimizations**:
  - OpenAI-compatible `batch` mode with `--context-file` pinned to the `system` prefix to maximize **Prefix Caching** (e.g. DeepSeek Context Cache), with a one-request warm-up before fan-out.
  - Scoped `review --path`, automatic lockfile/minified bundle exclusion, a 256 KB diff cap, and read-only `--max-turns` caps.
  - Fast Windows User environment variable lookup via `reg.exe` (~15ms vs ~400ms PowerShell startup).
- **Automatic Retry & Host-Coordinated Quota Fallback (`exit 42`)**:
  - **Worker Automatic Retry**: `run-api` retries transient `429` rate limits up to 2 times (honoring `Retry-After`, capped at 30s) and retries `5xx` errors once. Hard quota/balance errors (`402`, `insufficient_quota`) abort immediately with `exit 42`, and a `429` that persists after retries also exits `42`. Interrupted batches resume with `--skip-existing`.
  - **Host Tier-Matched Fallback**: On `exit 42`, the host agent follows the `ai-team` skill rules to switch to a same-tier alternative (or pause via `.ai/HANDOFF.md`) rather than silently downgrading model quality.

## Quick Start

### Option A: One-Line Run via `npx` (from GitHub)
```bash
npx github:YoungOG0212/ai-team-kit install
```

### Option B: Clone & Install Locally
```bash
git clone https://github.com/YoungOG0212/ai-team-kit.git
cd ai-team-kit
node bin/cli.cjs install
```

This auto-detects installed agent runtimes (Antigravity, Claude Code, Cursor, OpenCode, Windsurf, Cline, Copilot, plus `~/.agents/skills`), copies a stable runtime to `~/.config/ai-team-kit/runtime/`, installs the three skills (`ai-team`, `cli-worker`, `api-worker`), and initializes `~/.config/ai-team-kit/config.json` if not present.

| Runtime | Skills directory | Notes |
| :--- | :--- | :--- |
| Agent Skills standard | `~/.agents/skills` | Always installed. **Codex reads this directory.** |
| Antigravity | `~/.gemini/config/skills` | |
| Claude Code | `~/.claude/skills` | |
| Codex (legacy dir) | `~/.codex/skills` | Opt-in only (`--targets codex`) to avoid duplicate skills. |
| Cursor | `~/.cursor/skills` | |
| OpenCode | `~/.config/opencode/skills` | |
| Windsurf | `~/.codeium/windsurf/skills` | |
| Cline | `~/.cline/skills` | |
| GitHub Copilot | `~/.copilot/skills` | |

Remove everything again with `node bin/cli.cjs uninstall` (only directories installed by ai-team-kit are touched; add `--remove-config` to also delete your config).

### Your First 5 Minutes

1. **Give the API worker a key.** The default `personal` profile uses DeepSeek through `DEEPSEEK_API_KEY`. Set it the usual way for your system (on Windows, `setx DEEPSEEK_API_KEY "<your key>"` and open a new terminal), or point the profile at another provider in `~/.config/ai-team-kit/config.json`.
2. **Check everything at once:** `node bin/cli.cjs doctor`. Fix whatever it lists under issues.
3. **Make sure both workers answer:** `node bin/cli.cjs run-api status` and `node bin/cli.cjs run-cli status`.
4. **Use it through your agent, not by hand.** Open Claude Code, Codex, Cursor or another runtime in a project and ask in plain words, for example *"have another AI review my diff"* or *"use the cheap API to write unit tests for src/utils"*. The installed skills pick the commands.
5. **Company repo?** Put a `.ai-team.json` at its root (see [Project-Level Compliance Guardrail](#project-level-compliance-guardrail-ai-teamjson)) and confirm with `node bin/cli.cjs policy --cwd <repo>`.

### Example Walkthrough: Cross-Vendor Review in Action

Here is a real flow from this repository — Antigravity (Google) refactored `lib/run-api.cjs`, and you ask in plain English: *"Have another AI review my refactor before I merge."*

1. **The host agent runs `run-cli review`** (passing `--host antigravity`, which the installer baked into the skill):
   ```bash
   node ~/.config/ai-team-kit/runtime/bin/cli.cjs --host antigravity run-cli review \
     --host-model gemini-4-neon-high \
     --cwd /path/to/ai-team-kit \
     --focus "Verify behavior equivalence of the refactor"
   ```
2. **Claude Code (Anthropic) reviews the git diff read-only** and catches a subtle regression the author missed:
   ```text
   I found one real behavior change. Apart from that, the refactor behaves the same as the old code.

   ## Finding
   1. A success response with a `null` body is now treated as an empty success instead of an error.
      (`lib/run-api.cjs`: `json.choices` became `json?.choices`.)
      - Before: HTTP 200 with body `null` threw a TypeError so the worker reported an error.
      - Now: it returns `{ content: '', finishReason: 'stop' }` and may write an empty `--out` file with exit 0.
      - Minimal fix: reject non-object bodies explicitly before reading `json.choices`.
   ```
3. **The host agent fixes the finding, adds a regression test, and logs the run automatically.** Afterward, `ai-team-kit runs` shows the history (no prompts or code stored):
   ```text
   time                 command         provider  model  result  time taken
   2026-12-10 18:11:26  run-cli review  claude    -      ok      57.7s
   ```

## Common Commands

```bash
# Run full environment, skill-version, and policy health check
node bin/cli.cjs doctor --cwd /path/to/repo

# Check detected CLIs, env vars, and active profile (add --json for machine-readable output)
node bin/cli.cjs status --json

# Switch between personal, work, and Copilot-only work profiles
node bin/cli.cjs profile list
node bin/cli.cjs profile use work
node bin/cli.cjs profile use work-copilot

# Inspect every compliance policy (.ai-team.json) that applies to a directory
node bin/cli.cjs policy --cwd /path/to/repo

# Test configured CLI worker & API worker
node bin/cli.cjs run-cli status
node bin/cli.cjs run-api status

# Show the last 20 runs from the local log
node bin/cli.cjs runs

# Stop a Claude Code worker from starting subagents of its own
node bin/cli.cjs run-cli ask --no-subagents --prompt "..."

# Ask the last reviewer a follow-up in the same session, then list resumable sessions
node bin/cli.cjs run-cli ask --resume last --prompt "Explain finding 2."
node bin/cli.cjs sessions
```

> **Subagents:** a Claude Code worker may start its own subagents, which costs more tokens and is harder to audit. Pass `--no-subagents`, or set `"allowSubagents": false` on that provider in `config.json`, to deny Claude's subagent tool (`Task` / `Agent`). Codex and Copilot have no such switch: the kit prints `[SUBAGENT_WARN]` and runs them unchanged.

> **Host agent timeouts:** `run-cli delegate` can run up to 10 minutes and `review`/`ask` up to 5. Many agents' shell tools time out after ~2 minutes — the bundled skills instruct the agent to raise the timeout or run in the background.

## Extra API Request Fields (DeepSeek Thinking Mode)

An API provider can add fields to every request it sends: `requestBody` for `status`, `chat` and `batch`, and `reasonRequestBody` for `reason`. They are merged into the request, but never replace `model`, `messages`, the token limit or `temperature`. DeepSeek no longer has a separate reasoner model (`deepseek-chat` and `deepseek-reasoner` were retired on 2026-07-24); `deepseek-flash` thinks by default and turns it on or off with `thinking`, so the default `personal` profile uses:

```json
"deepseek": {
  "baseUrl": "https://api.deepseek.com",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "defaultModel": "deepseek-flash",
  "reasonModel": "deepseek-flash",
  "requestBody": { "thinking": { "type": "disabled" } },
  "reasonRequestBody": { "thinking": { "type": "enabled" } },
  "external": true
}
```

When a request asks for thinking (`thinking.type: "enabled"` or a `reasoning_effort`), `temperature` is left out and the longer reasoning timeout applies. An existing `config.json` is never rewritten: if yours still names `deepseek-chat` or `deepseek-reasoner`, change it as above. For deeper reasoning set `"reasonModel": "deepseek-v4-pro"` or add `"reasoning_effort": "max"` to `reasonRequestBody`.

## Run Log

Each `run-cli` / `run-api` call appends one line to `~/.config/ai-team-kit/runs.jsonl`: time, command, provider, model, exit code, duration, token usage and the project folder name. Prompts, file contents and answers are never written. View recent runs with `node bin/cli.cjs runs` (`--limit <n>`, default 20, `0` shows every run in the current file; `--json`). The file rolls over at 5 MB. Turn logging off with `"logRuns": false` at the top level of `config.json` or `AI_TEAM_NO_LOG=1`.

## Where a Worker Cannot Write

Headless workers cannot ask for approval, so a write their permission rules refuse simply does not happen. Claude Code treats everything under its own folder (`~/.claude/`, or `CLAUDE_CONFIG_DIR`) as sensitive and refuses to write there in headless mode.

- `run-cli delegate` with a Claude Code worker and `--cwd` inside that folder stops before the worker starts: `[WORKER_BLOCKED]`, exit `45`. Delegate in a copy outside it and copy the result back, write the files yourself, or use a Codex / Copilot worker. `--allow-protected-cwd` runs it anyway (for a Claude Code version that allows it).
- A `--scope` inside a project's `.claude/` folder prints `[WORKER_WARN]` and runs.
- After a Claude Code `delegate`, the kit reads the worker's session log. If writes were refused and the worker changed nothing in the project (nothing in `--scope`), the run ends with `[WORKER_BLOCKED]` (exit `45`, `blockedWrites` in `--json`) instead of success or `44`. Some writes refused but others done: `[WORKER_WARN]`.

## Follow-Up in the Same Worker Session

Each `review` / `ask` / `delegate` on a **Claude Code** or **Copilot** worker starts a session with an id the kit picks, prints `[SESSION] <id>` (`sessionId` in `--json`) and remembers it in `~/.config/ai-team-kit/sessions.jsonl` (id, provider, folder, time — no prompts or answers; the last 200 are kept). Continue it with `run-cli ask --resume <id|last>` or `run-cli delegate --resume <id|last>`: the worker still has the diff and its own findings, so a follow-up costs only the new question.

- `last` is the newest session started in the folder you are in (or `--cwd`); an id prefix of 8+ characters also works. `ai-team-kit sessions` lists them.
- The session's provider and folder are reused. A different `--provider` or `--cwd` is refused (exit `2`), because Claude Code keeps sessions per folder.
- Permissions are set per run, not per session: `ask --resume` is read-only and `delegate --resume` writes, with `--scope` checked as usual. Policies (`.ai-team.json`) are checked on every run.
- `review` always starts a fresh session. Codex workers cannot be resumed yet (their flags have not been verified); `--resume` on one exits `2`.

## Cross-Vendor Review

Each installed copy of the skills calls the CLI as `node ".../cli.cjs" --host <runtime>` (e.g. `--host claude` under `~/.claude/skills`). When the host's vendor is known (Claude Code → Anthropic, Codex → OpenAI, Gemini CLI → Google) and the default reviewer is from the same vendor, `run-cli review` switches to the first *installed* `cliProviders` entry from another vendor and prints `[CROSS_VENDOR]`. If none is configured or installed it refuses with `[SELF_REVIEW_BLOCKED]` and exit 2, naming any configured but missing CLI (such as `codex`). An explicit same-vendor `--provider` is refused the same way. `doctor` warns about configured CLIs that are not installed.

**Multi-model hosts** (Antigravity, Copilot, Cursor, Windsurf, Cline, OpenCode) can run models from any vendor, so the runtime alone says nothing. They pass the model they are running on, and the vendor comes from its name:

```bash
node bin/cli.cjs --host copilot run-cli review --host-model claude-sonnet-5.5 --path src/api
```

`AI_TEAM_HOST_MODEL` does the same. Without `--host-model` (or an explicit `--provider`) a review from such a host is refused, because nobody can tell whether it would be a self-review. `--allow-self-review` turns any of these refusals into a `[SELF_REVIEW_WARNING]` and continues: use it only when you knowingly accept a same-vendor review.

A provider's vendor is its `vendor` field, otherwise inferred from its model (needed for multi-model CLIs such as Copilot: `claude-*` → anthropic, `gpt-*`/`o*` → openai, `gemini-*` → google), otherwise from its `kind`. You can also set the host manually with `--host <runtime>` or `AI_TEAM_HOST`.

**Copilot model names** depend on the Copilot plan: a model your work plan offers may be missing from a personal plan, and the other way round. A run on an unavailable model fails with `[MODEL_UNAVAILABLE]`. `doctor` reminds you about every Copilot provider whose pinned model has not been checked on this account; after a successful run, set `"modelVerified": true` on that provider to silence it.

**Antigravity CLI (`agy`) as a reviewer.** The `personal` profile includes an `agy` provider pinned to a Gemini model, so with Claude Code as the host (and no Codex installed) `run-cli review` hands the diff to Antigravity. Install it with `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) and run `agy` once to sign in with Google. `agy` also offers Claude models: keep its `defaultModel` on a `gemini-*` slug (`agy models` lists them), or it is no longer a second vendor; `doctor` warns when it has no model. Runs use `agy -p` with `--mode plan` for `review` / `ask` and `--mode accept-edits` for `delegate`. agy has no hard read-only switch, so a `review` / `ask` run is audited with git afterwards: if any file changed, the run fails with `[SCOPE_VIOLATION]` (exit 44) and lists them. Nothing is reverted, because a change made during a minutes-long run may be your own edit; check the list with `git diff`. Headless agy denies shell commands and then exits 0 with no answer; the kit reports that as `[NO_OUTPUT]` (exit 1). A high-effort Gemini review can take several minutes, so the default `timeoutMs` for `agy` is 15 minutes.

## Project-Level Compliance Guardrail (`.ai-team.json`)

Place a `.ai-team.json` file at your company repository root — or once in a parent folder such as `~/work/` to cover every repository below it:

```json
{
  "allowExternalApi": false,
  "blockedProviders": ["deepseek"],
  "allowedProviders": ["company-proxy", "ollama"],
  "allowedHosts": ["llm-proxy.internal.example", "127.0.0.1:11434"]
}
```

| Key | Type | Meaning |
| :--- | :--- | :--- |
| `allowExternalApi` | boolean | `false` blocks every provider that is `external: true` or whose URL is not localhost / in `allowedHosts`. CLI providers (Claude Code / Codex / Copilot) are always treated as external: `"external": false` in the config is ignored for them. |
| `blockedProviders` | string[] | Providers that are always blocked. API providers match by name; CLI providers match by name **or** `kind` (`claude` / `codex` / `copilot` / `agy`), so a renamed CLI provider is still blocked. |
| `allowedProviders` | string[] | If present, only these providers may run. API providers match by name; CLI providers match by `kind` only (list `copilot` to allow `copilot-coder`, `copilot-reviewer`, …), so a CLI cannot borrow an allowed name. |
| `allowedHosts` | string[] | If present, API base URLs must match: `host` (any port) or `host:port` (exact). |
| `root` | boolean | `true` stops the upward search, so parent-folder policies no longer apply. |

How it is enforced:
- **Every** `.ai-team.json` from the working directory (and from every `--file` / `--context-file` / `--prompt-file`) up to the filesystem root is applied; all of them must allow the call. A linked `git worktree` also inherits the policies of its main checkout, so an uncommitted policy cannot be escaped by creating a worktree.
- **Subfolders too, for CLI workers**: a CLI agent can read everything under its working directory, so `run-cli` also applies every `.ai-team.json` in subfolders of `--cwd`, plus the policies around each `review --path`. Git-visible policies (committed or untracked) are always found; a folder walk also finds policies in non-git and git-ignored folders. The walk skips the contents of real `.git` / `node_modules` / `.ai` folders and stops after 20,000 entries; when it stops early, `[POLICY_SCAN_TRUNCATED]` is printed to stderr, and links or git-ignored policies past that point are not checked (use a narrower `--cwd`). `run-api` sends only the files you name, so a subfolder policy applies to it when a `--file` / `--context-file` is inside that folder. `ai-team-kit policy --cwd <dir>` lists both kinds.
- **Symlinks and junctions**: every path (the working directory, each referenced file, and symlinks/junctions inside a CLI worker's `--cwd`, skipping `.git` / `node_modules` / `.ai`) is checked both where it was given and at its real location, so a symlink or junction cannot route around a protected folder's policy. *(Hard links share the same inode and are not detected by `realpath`.)*
- **CLI identity**: a CLI provider whose `command` is a different known CLI than its `kind` (e.g. `kind: "codex"`, `command: "claude"`) is refused.
- **Fail closed**: invalid JSON, unknown keys (e.g. a `blockedProvider` typo) or wrong types (e.g. `"false"` as a string) block every call. Keys starting with `$` / `_` and `description` are allowed for comments.
- `--base-url` overrides are rejected while any policy is active.

Any blocked call exits with code `43` (`[POLICY_BLOCKED]`).

> **Profiles are not policies:** Switching to `work` or `work-copilot` only changes default providers (for example, `work` still includes the external `claude` CLI by default). To enforce hard blocking on company repositories, always pair it with `.ai-team.json`. Note also that `allowExternalApi: false` always blocks CLI providers even if they appear in `allowedProviders` — if a repo permits a specific external CLI, use `allowExternalApi: true` together with `allowedProviders` listing its kind (e.g. `["copilot", "company-proxy"]`).

> **API provider names are labels.** `allowedProviders` / `blockedProviders` match an API provider by the name in the user's config, which the user can change. To pin *where* data may go, set `allowedHosts` (or `allowExternalApi: false`): those check the actual URL.

> **It is a seatbelt, not a lock.** The policy stops the kit's own workers and tells agents to respect the block, but it cannot stop an agent (or a human) that pastes file contents into a prompt or calls an API with `curl`. Pair it with network-level controls if you need a hard security boundary.

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success |
| `1` | Error (for `batch`: at least one file failed) |
| `2` | Usage / configuration error (incl. oversized review diff) |
| `42` | `[QUOTA_EXCEEDED]` — quota, balance, or a rate limit that survived retries |
| `43` | `[POLICY_BLOCKED]` — refused by `.ai-team.json` |
| `44` | `[SCOPE_VIOLATION]` — `run-cli delegate --scope` detected out-of-scope file modifications. If the worker itself failed or timed out, its own code (`1`/`42`/`124`) is kept and the scope lines are still printed |
| `45` | `[WORKER_BLOCKED]` — a Claude Code `delegate` could not write: `--cwd` is inside `~/.claude/` (checked before the run), or every write the worker tried was refused and it changed nothing. Takes precedence over `44` |
| `124` | CLI worker timed out (raise with `--timeout-ms` or provider `timeoutMs`) |

## Development

```bash
npm test
```

Tests use only `node:test` and a local mock OpenAI-compatible HTTP server — no network, no API keys.

## License

MIT
