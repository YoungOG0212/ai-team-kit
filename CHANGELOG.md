# Changelog

All notable changes to `ai-team-kit` are documented in this file.

## [2.3.2] - 2026-12-13

### Fixed
- **`delegate --revert-out-of-scope` no longer deletes files.** In a real run the host agent wrote a new file in the same tree while a delegate ran; the audit counted it as the worker's out-of-scope edit and deleted it, although the worker had written nothing. A revert now first moves new files, and copies changed tracked files, to `.ai/scope-backup/<time>/` (kept out of `git status`), and prints `[SCOPE_BACKUP]` (`backupDir` in `--json`). A file that cannot be backed up is left as is.
- **Changes the worker did not make are left alone.** After a Claude Code `delegate`, the kit reads the worker's own session log (`~/.claude/projects/*/<session>.jsonl`). An out-of-scope change to a file the worker never wrote, in a run where it ran no shell, MCP or subagent tool, is reported as `[SCOPE_WARN] Changed during the run, but not by the worker` (`foreignChanges` in `--json`), is not reverted and does not cause exit 44. Without a log (other CLIs), or after a shell command, every change still counts as possibly the worker's.
- **A worker that could not write is reported as blocked (new exit `45`, `[WORKER_BLOCKED]`).** Headless Claude Code refuses every write under `~/.claude/` as a sensitive location and cannot ask for approval, so a delegate there produced nothing and ended with exit 0 or 44. `delegate` with a Claude Code worker now stops before the run when `--cwd` is inside `~/.claude/` (or `CLAUDE_CONFIG_DIR`); `--allow-protected-cwd` overrides. After a run, refused writes are listed (`blockedWrites` in `--json`), and the run exits 45 when the worker changed nothing in the project. A `--scope` inside a project `.claude/` folder prints `[WORKER_WARN]`.
- Skills and README: the host must not write in the delegate's tree during a run; where a worker cannot write.

## [2.3.1] - 2026-12-12

### Fixed
- **An Antigravity host is now a multi-model host, so it can no longer get a same-vendor review.** The Antigravity app runs Claude models as well as Gemini, but `--host antigravity` used to mean "Google": with a Claude model running there, `run-cli review` could hand Claude-written code to a Claude reviewer. Antigravity now joins Copilot, Cursor and the other multi-model hosts: a review must pass `--host-model <the model in use>` (or `--provider`), or it is refused with `[SELF_REVIEW_BLOCKED]`. The skills tell the host agent to add it. Gemini CLI (`--host gemini`) still counts as Google.
- **Model names with `fable` are recognized as Anthropic**, so a host on a Claude Fable model is known to be Claude.
- **`--model` now counts when the reviewer is switched.** With `--model claude-*` from a Claude host, the kit used to switch to `agy` (pinned to Gemini) and then run it on the Claude model: a self-review. The reviewer is now judged by the model it will actually run, so this is refused. For `agy` and Copilot, `--model` wins even over a configured `vendor`, also when `kind` is left out and comes from the provider's name. `--host agy` is also treated as a multi-model host.
- **An unrecognized `--host-model` plus `--provider` is no longer refused.** The refusal told the user to pass `--provider`, but doing so still failed; an explicit reviewer now goes through, as it already did on multi-model hosts without a model. An unrecognized `--host-model` (such as `auto`) also no longer erases the vendor of a single-vendor host: `--host claude` stays Anthropic.
- **OpenAI models are recognized with a prefix or in a display name** (`openai/gpt-5.4` from OpenRouter, `us.openai.gpt-oss-120b-1:0` from Bedrock, "OpenAI GPT-OSS 120B"); `openai/` in front of another vendor's model keeps that vendor, instead of being refused as an unknown vendor.

Found by two rounds of cross-vendor review of this change (Antigravity CLI on Gemini, run through `run-cli review` from a Claude Code host).

## [2.3.0] - 2026-12-12

### Added
- **Antigravity CLI (`agy`) as a CLI worker.** New `kind: "agy"`, run as `agy -p ... --output-format text` with `--mode plan` for `review` / `ask` and `--mode accept-edits` for `delegate`; review diffs and long prompts go through a staged `.ai/` file. The `personal` profile gains an `agy` provider pinned to `gemini-4-neon-high` (15-minute timeout), so a Claude Code host with no Codex installed now gets a Gemini reviewer instead of `[SELF_REVIEW_BLOCKED]`. `agy` is a multi-model CLI (it also offers Claude models): its vendor comes from its model, and `doctor` warns when it has none and reminds you to verify a pinned one, as for Copilot. Policy files treat `agy` as a known CLI kind.
- **Read-only audit for CLIs without a hard read-only switch (`agy`).** `review` and `ask` snapshot git before the run and compare afterwards; any change fails the run with `[SCOPE_VIOLATION] Files changed during a read-only ... run` (exit 44). Nothing is reverted: during a run of several minutes the change may be the user's own (seen in a real run). A repository that cannot be snapshotted fails the run before it starts; outside a git repository the kit prints `[READ_ONLY_WARN]` and runs unguarded.
- **`[NO_OUTPUT]`:** headless agy exits 0 with no answer when it was denied a tool; that now fails with exit 1 (or 42 when stderr reports a quota).
- **`requestBody` / `reasonRequestBody` on API providers**: extra request fields, the first for `status`/`chat`/`batch` and the second for `reason`. They never replace `model`, `messages`, the token limit or `temperature`, and a request that asks for thinking (`thinking.type: "enabled"` or `reasoning_effort`) sends no `temperature` and gets the reasoning timeout. A value that is not a JSON object exits `2` before any request.

### Changed (default config for new installs; an existing `config.json` is not rewritten)
- **DeepSeek**: `deepseek-chat` / `deepseek-reasoner` were retired by DeepSeek on 2026-07-24. The `personal` profile now uses `deepseek-flash` for both, with thinking off for chat/batch/status and on for `reason`.
- **`work` profile**: `gpt-4o-mini` (shutdown 2027-01-14) → `gpt-6-luna`; `o3-mini` (shut down 2026-10-23) → `gpt-5.6-sol`, the replacements OpenAI names.
- **`work-copilot` profile**: models Copilot has retired are replaced: `copilot-coder` `claude-sonnet-4.5` → `claude-sonnet-5.5`, `copilot-reviewer` `gpt-5` → `gpt-6.1-sol`, `copilot-light` `gpt-4.1` → `gpt-6-luna`. As before, `doctor` reminds you to confirm each pinned Copilot model on your own plan.

### Fixed
- **`run-api`: GPT-6 and later models are sent as reasoning models.** `gpt-6-*` (and any later `gpt-N`, but not Azure's `gpt-35-turbo`) now get `max_completion_tokens` instead of `max_tokens`, no `temperature`, and the longer reasoning timeout, as `gpt-5*` and `o*` already did. OpenAI names `gpt-6-luna` and `gpt-6.2-sol` as replacements for `gpt-4o-mini` and `gpt-5`, so a config switched to them would otherwise send parameters those models reject.

### CI
- `actions/checkout` and `actions/setup-node` moved from v4 to v7 (both now run on Node 24 on the runner; the v5–v7 breaking changes cover npm caching with `packageManager` and `NODE_AUTH_TOKEN` with `registry-url`, neither of which this workflow uses).
- Tests also run on Node 24 and Node 26, the current LTS lines. Node 18 and 20 stay in the matrix because `engines` still promises `>=18`, although both have reached end of life upstream.

### Changed
- **`run-cli` and `run-api` are split into small modules; behavior is unchanged.** `lib/run-cli.cjs` (1,044 lines) and `lib/run-api.cjs` (895 lines) are now short entry points (168 and 119 lines) that load the config and run the shared checks; each job lives in its own file under `lib/cli/` (arguments, provider commands, reviewer selection, sessions, staging, diff, worker, and one file per mode) and `lib/api/` (arguments, HTTP client, text helpers, status/chat, batch). The largest file is now 272 lines. Old and new code were compared on 1,761 generated inputs (provider commands, worker results, API bodies, usage lines) and give identical results.
- **Less repeated code.** Per-CLI command tables replace three copies of almost the same argument lists; review, ask and delegate share one `runWorker`; API modes share one `callProvider`; `.ai/` staging reuses `locateGit`.
- **The CLI loads only what a command needs** (for example `run-api` no longer loads the CLI worker), so each command starts 5–13 ms sooner.

## [2.2.3] - 2026-12-11

### Fixed
- **`run-api`: embedded HTTP status codes (`429` / `402`) in error bodies are handled consistently.** Gateways returning HTTP `200` or `503` with `{ "error": { "code": 429 } }` (or `"status": 429`) now back off and retry before exiting `42`; embedded `402` aborts immediately with `exit 42`; non-HTTP vendor codes (e.g. `1302` on HTTP `429`) no longer mask the outer HTTP status; and non-200 bodies with `{ "error": null }` fall back to the response text.
- **`run-api`: only text content parts are joined, and refusals say so.** `thinking`, `reasoning`, and `refusal` parts in multimodal arrays are no longer concatenated into answers, and refusal-only replies report `Model refused the request: ...` instead of generic empty content.
- **`run-cli`: scope violations (`exit 44`) no longer overwrite `--out`.** Writing `--out` now happens in `finishResult` after the post-run scope audit passes, keeping `classifyWorkerResult` pure.
- **`run-cli status`: signal-killed and timed-out probes explain why** (`stopped by SIGTERM` / `timed out`) in both text and `--json` output.

## [2.2.2] - 2026-12-11

### Fixed
- **`run-api`: an HTTP 200 must carry a real answer.** A body with `error` (some gateways and proxies report a rate limit this way), without `choices`, or with non-text content now fails instead of counting as an empty success. A rate limit or quota reported like this exits `42`.
- **`run-api chat` / `reason` refuse empty or cut-off answers**, as `batch` already did: an empty reply or `finish_reason` other than `stop` (for example `length`) exits `1` and writes no `--out` file. Content sent as text parts (`[{ type: 'text', text }]`) is joined.
- **`run-cli`: a failed worker no longer overwrites `--out`.** Only a successful answer is written, so a review that hits a quota keeps the earlier good `review.md`.
- **`run-cli`: a worker killed by a signal says so** (`CLI provider "x" was stopped by SIGTERM before it finished`) instead of failing with no message.

### Docs
- Corrected the 2.0.0 note about HTTP 200 bodies: `null` used to fail with a `TypeError`, not succeed.

## [2.2.1] - 2026-12-11

### Changed
- `run-cli review` sends staged and unstaged changes as **one net diff against `HEAD`**. A file staged and then edited again now shows only its current state, not also an intermediate version, so the reviewer reads less and is not misled. Repositories without a commit still get their staged files.
- Faster on Windows, with fewer processes spawned (best of 6 runs): `status` 322 → 249 ms, `doctor` 415 → 337 ms, `run-cli review` 527 → 452 ms, `run-cli delegate --scope` 975 → 704 ms (before the worker's own time).
  - API keys saved in the Windows registry are read with one `reg.exe` call per hive, cached, instead of two per variable.
  - The `--scope` audit finds the repository with one `git rev-parse` and reuses that location after the worker ran, so a worker also cannot redirect the audit to another repository.

### Fixed
- A worker run that fails (for example on an unavailable model) no longer prints `[SESSION]` or saves a session id that `--resume` could not continue.

### Removed
- Unused internal helpers `findProjectPolicy` and `isGitRepo`.

## [2.2.0] - 2026-12-11

### Changed (breaking for scripts that relied on the warning)
- **Self-review is now refused, not just warned about.** `run-cli review` exits 2 with `[SELF_REVIEW_BLOCKED]` when the reviewer would be from the same vendor as the host: no installed other-vendor reviewer, or an explicit same-vendor `--provider`, or a reviewer whose vendor cannot be told (such as Copilot on model `auto`). `--allow-self-review` restores the old behavior (warn and continue).

### Added
- **`--host-model <model>`** (or `AI_TEAM_HOST_MODEL`) tells the kit which model a multi-model host is running, so Copilot, Cursor, Windsurf, Cline and OpenCode get the same automatic cross-vendor reviewer as Claude Code or Antigravity. A review from such a host without `--host-model` or `--provider` is refused, because nobody can tell whether it would be a self-review.
- **`[MODEL_UNAVAILABLE]`**: a worker run on a model the account does not offer (for example Copilot `Model "gpt-5" is not available`) now says so and points at `defaultModel`.
- `doctor` reminds you about every Copilot provider whose pinned model has not been checked on this account; set `"modelVerified": true` on it after a successful run.
- `status --json` reports `hostModel`.

## [2.1.0] - 2026-12-11

### Added
- **Follow-up in the same worker session (`--resume`)**: `run-cli review` / `ask` / `delegate` on Claude Code and Copilot workers now start a session with an id the kit picks (`--session-id`), print `[SESSION] <id>` (`sessionId` / `resumed` in `--json`) and remember it in `sessions.jsonl` (no prompts or answers, last 200 kept). `run-cli ask|delegate --resume <id|last>` continues that session, so a follow-up does not resend the diff. The session's provider and folder are reused; a different `--provider` / `--cwd` is refused. Verified against Claude Code 2.1.341 and Copilot CLI 1.0.107. Codex is not supported yet.
- **`ai-team-kit sessions`** lists resumable worker sessions (`--limit`, `--json`).
- The run log records the session id of each worker run.

### Fixed
- **`run-cli review` from a Claude Code host failed when Codex was not installed**: the default `personal` profile lists `codex` as a reviewer, so a Claude Code host switched to it and stopped with "not found in PATH". The cross-vendor switch now only picks reviewers whose CLI is installed; when none is, it keeps the default reviewer and prints `[SELF_REVIEW_WARNING]` naming the configured but missing CLIs. An explicit `--provider` that is not installed still exits `2`.
- **`doctor`** now warns about every CLI provider in the active profile whose executable is missing, not only the default one.

## [2.0.0] - 2026-12-11

This is the major release that should have carried the `eval` removal: 1.4.1 removed a command, which semver treats as a breaking change. If you are on 1.4.1, nothing else breaks when you upgrade.

### Changed
- **BREAKING** (shipped in 1.4.1, released properly here): `ai-team-kit eval` is gone. Running it now prints a clear "has been removed" message and exits `2` instead of `Unknown command`.
- `ai-team-kit runs` no longer has a `tag` column and `AI_TEAM_RUN_TAG` is no longer recorded; both only existed for `eval`. A failed run now always shows `exit <code>`.
- `run-cli` and `run-api` are split into focused helpers and one function per mode (`status`, `review`, `ask`/`delegate`, `chat`/`reason`, `batch`, plus `prepareCliRun`, `finishResult`, and `callOpenAICompatible`). Behaviour, output and exit codes are unchanged.
- `run-api` now rejects HTTP 200 responses whose JSON body is not an object: arrays, strings and numbers used to return empty output with exit `0`, and `null` now fails with a clear message instead of a `TypeError`.
- Added npm package metadata (`files` whitelist, `repository`, `homepage`, `bugs`) in `package.json` for clean tarball publishing.

### Documentation
- Added a real cross-vendor review walkthrough to both English and Traditional Chinese READMEs.
- `runs --limit 0` lists every run in the current log file (README, both languages, and `--help`).

## [1.4.1] - 2026-12-11

### Removed
- **BREAKING**: Removed `ai-team-kit eval` (`lib/eval.cjs`) to keep the toolkit focused on multi-AI delegation, cross-vendor review, and compliance guardrails. `runs.jsonl` and `ai-team-kit runs` remain for lightweight local execution history.

### Fixed
- Registered all 5 test files explicitly in `package.json` `scripts.test` for Node 18/20/22 compatibility and added a meta-test guard in `tests/kit.test.cjs` so future test files cannot be silently skipped by CI.

## [1.4.0] - 2026-12-10

### Added
- **Run log (`runs.jsonl`)**: every `run-cli` / `run-api` call appends one line to `<configDir>/runs.jsonl` with command, provider, model, exit code, duration, token usage and project folder name. Prompts, file contents and answers are never written. Rolls over at 5 MB. Off with `"logRuns": false` or `AI_TEAM_NO_LOG=1`.
- **`ai-team-kit runs`**: shows the last runs from the log (`--limit`, `--json`). `doctor` now also shows where the log is, whether it is on and how many runs it holds.
- **`ai-team-kit eval`**: runs a JSON suite of your own test cases against one or more targets (`api:<name>` / `cli:<name>`) through the normal worker path (policies apply, read-only modes only), checks `contains` / `notContains` / `regex` / `json` / `maxDurationMs`, prints a pass/fail table per model, logs one line per case and saves every answer with `--out`. Suites are validated strictly.
- **`--no-subagents` / `"allowSubagents": false`**: denies Claude Code's subagent tool (`Task` / `Agent`) for a worker. Codex and Copilot have no equivalent; the kit prints `[SUBAGENT_WARN]`.
- **README "Your First 5 Minutes"** (English and Traditional Chinese).

## [1.3.1] - 2026-12-10

### Fixed
- **`--revert-out-of-scope` could wipe unrelated files**: file names were passed to git as globs, so reverting `app/[id]/page.tsx` also restored `app/i/page.tsx` and destroyed the user's uncommitted edits there. Every git call in the scope audit now uses `--literal-pathspecs`.
- **Planted git filters could run during the audit**: `.git/config`, hooks and `info/attributes` are now compared *before* the post-run `git status`; if they changed, the audit stops, reports exit `44` and reverts nothing.
- **Scope results were hidden when the worker failed or timed out**: `[SCOPE_VIOLATION]`, `[SCOPE_REVERTED]` and `[SCOPE_WARN]` are now always printed; the worker's own exit code is kept.
- **Edits to git-ignored files (e.g. `.env`) were invisible**: individually ignored files are now part of the snapshot and reported as out of scope; they are never auto-reverted. Changes inside ignored folders remain out of reach and are documented.

## [1.3.0] - 2026-12-10

### Added
- **`ai-team-kit doctor`**: One-command environment health check verifying Node.js version, config validity, default CLI/API readiness, installed skill version drift across all detected agent runtimes, runtime presence, and active `.ai-team.json` policies.
- **Hard Scope Enforcement for `run-cli delegate` (`--scope`, `--revert-out-of-scope`, exit `44`)**: Snapshots git state (with SHA-256 hashes) before and after delegation, flags any out-of-scope file changes with `[SCOPE_VIOLATION]` (exit `44`), and optionally reverts newly created or previously clean out-of-scope edits while preserving pre-existing user changes.
- **Structured `--json` Output**: Added `--json` to `status`, `policy`, `doctor`, `run-cli`, and `run-api` for deterministic machine-readable envelopes without log clutter or daemons.
- **Verified GitHub Copilot CLI 1.0.x Headless Flags**: Added `-s` (`--silent`), `--no-ask-user`, and `--no-color` (verified directly against GitHub Copilot CLI `1.0.107`), plus opt-in `trustFolder: true` per provider config.
- **Runtime Version Preservation**: `install` now copies `package.json` into `~/.config/ai-team-kit/runtime/` so `doctor` accurately reports installed runtime version.

## [1.2.1] - 2026-12-10

### Fixed
- Subfolder policy scan now checks non-git and git-ignored folders during the folder walk (not only symlink targets).
- Emits `[POLICY_SCAN_TRUNCATED]` warning on stderr when the 20,000-entry walk cap is reached.

## [1.2.0] - 2026-12-10

### Fixed
- Resolved symlinks and Windows junctions before policy lookup (including chained links, non-git linked trees, symlinked `node_modules`/`.ai`, POSIX mid-path `link/..`, dangling `.ai-team.json` fail-closed, and `root: true` walk termination across macOS `/private/var` and Windows 8.3 short paths).
- Matched CLI providers by `kind` (and rejected `command`/`kind` spoofing) so renaming a CLI provider cannot bypass `blockedProviders` or spoof `allowedProviders`.
- Included `review --path` and nested subfolder policies in CLI policy checks.

## [1.1.1] - 2026-12-10

### Fixed
- Treated CLI providers as always external under `allowExternalApi: false` (ignoring `"external": false` in user config).
- Aligned bilingual README and Skill docs with actual cross-vendor review, retry, and profile behavior.

## [1.1.0] - 2026-12-10

### Added
- Strict `.ai-team.json` schema validation (fail-closed on typos/wrong types), ancestor walk to filesystem root (`root: true` opt-out), linked `git worktree` policy inheritance, and `allowedHosts` bare-host / `host:port` matching.
- Automatic `429` retry with `Retry-After`, batch Prefix Cache warm-up, and `--skip-existing` resume.
- Per-runtime `--host` injection for auto-preferred cross-vendor review, 256 KB diff cap, `uninstall` command, install markers, and 9-matrix GitHub Actions CI.

## [1.0.0] - 2026-12-10

### Added
- Initial portable zero-dependency release: `run-cli` (Claude Code, Codex, Copilot CLI), `run-api` (OpenAI-compatible providers with Prefix Cache batching), multi-profile config (`personal` / `work` / `work-copilot`), cross-agent installer, and bilingual README.
