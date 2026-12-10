# ai-team-kit

Portable, zero-dependency multi-AI agent collaboration kit for **Antigravity**, **Claude Code**, **Codex**, **Cursor**, **OpenCode**, **Windsurf**, **Cline**, **GitHub Copilot**, and any runtime supporting the `~/.agents/skills/` Agent Skills standard.

## Key Features

- **Zero Dependencies & Cross-Platform**: Pure Node.js (>= 18), works on Windows (PowerShell 5.1+ / CMD), macOS, and Linux.
- **Config-Driven Profiles (`personal` / `work`)**: Decouples portable skills from machine-local CLIs, endpoints, and API keys (`~/.config/ai-team-kit/config.json`).
- **Enterprise Compliance Guardrails (`.ai-team.json`)**: Hard-blocks unapproved or external providers (`exit 43`, `[POLICY_BLOCKED]`) *before* any CLI spawn or HTTP call.
- **Token & Latency Optimizations**:
  - OpenAI-compatible `batch` mode with `--context-file` pinned to the `system` prefix to maximize **Prefix Caching** (e.g. DeepSeek Context Cache).
  - Scoped `review --path` for **cross-vendor review** (never self-review), automatic lockfile/minified bundle exclusion, and read-only `--max-turns` caps.
  - Fast Windows User environment variable lookup via `reg.exe` (~15ms vs ~400ms PowerShell startup).
- **Tier-Matched Quota Fallback (`exit 42`)**: Distinguishes rate/quota/balance limits (`429`/`402`) from transient `5xx` errors (auto-retried) and aborts immediately without burning retries.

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

This auto-detects installed agent runtimes on your machine (Antigravity, Claude Code, Codex, Cursor, OpenCode, Windsurf, Cline, Copilot, plus `~/.agents/skills`) and installs the three portable skills (`ai-team`, `cli-worker`, `api-worker`), initializing `~/.config/ai-team-kit/config.json` if not present.

## Common Commands

```bash
# Check detected CLIs, env vars, and active profile
node bin/cli.cjs status

# Switch between personal, work, and Copilot-only work profiles
node bin/cli.cjs profile list
node bin/cli.cjs profile use work
node bin/cli.cjs profile use work-copilot

# Inspect active project compliance policy (.ai-team.json)
node bin/cli.cjs policy --cwd /path/to/repo

# Test configured CLI worker & API worker
node bin/cli.cjs run-cli status
node bin/cli.cjs run-api status
```

## Project-Level Compliance Guardrail (`.ai-team.json`)

Place a `.ai-team.json` file at your company repository root to enforce hard provider boundaries:

```json
{
  "allowExternalApi": false,
  "blockedProviders": ["deepseek"],
  "allowedProviders": ["company-proxy", "ollama"]
}
```

Any attempt by an agent to invoke a blocked or external provider inside that repository will immediately exit with code `43` (`[POLICY_BLOCKED]`).

## License

MIT
