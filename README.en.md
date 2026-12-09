# XioCode 🦈

A local-first terminal coding agent that connects directly to official LLM endpoints, backed by kernel process supervision, turn-by-turn file rollbacks, and crash recovery.

[简体中文](./README.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node.js-22.13%2B-green.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.0-informational.svg)](./package.json)
[![CI](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml)

## Key Features

- **Kernel-Backed Process Supervision (xioflow Kernel ABI v1)**: Supervised commands and MCP servers run on [`@xioflow/kernel`](https://github.com/Xio-Shark/xioflow). Operation intents are persisted before spawn, stops wait for driver confirmation and finalization before releasing leases, crashes are reconciled honestly on restart, and `xio kernel prune` / `/kernel prune` safely compacts SQLite journals and WAL files. See [ARCHITECTURE.md](./ARCHITECTURE.md).
- **Turn-by-Turn Snapshots and Rollbacks**: Automatically captures lightweight snapshots before edits. Revert the latest turn with `/rollback turn` or restore the session baseline with `/rollback` without touching unrelated uncommitted changes. Enable OS write confinement with `/confine on` (`sandbox-exec` on macOS; `landlock` / `bubblewrap` / `srt` on Linux).
- **Causal Stale-Read Guard and Parallel Edits**: Built-in `read`, `edit`, `write`, and `bash` track observed file revisions through `SessionView`. Stale edits are blocked with compact diffs, while unrelated comment or symbol changes pass through via Early Cutoff. Independent tasks can run concurrently in isolated forks via `parallel_edit`.
- **Managed Background Services and Local Arbiter**: Start dev servers and watchers via `bash` (`background: true`), inspect output or stop them with `jobs`, and clean them up automatically on exit. Manage the workspace UDS Micro-Arbiter with `xio kernel arbiter`.
- **Project Constraints and Caller Checks**: `/rollback` and `!` hard steers distill rejected approaches into persisted project rules so they are not repeated. After edits, modified exported symbols are scanned across the workspace to surface downstream callers.
- **Crash-Resilient Resume**: Conversations, tool calls, and kernel ledgers persist incrementally. Run `xio resume` to pick up after terminal closure or interruption, with interrupted tool calls annotated from kernel facts.
- **Direct Official Providers and Live Cost Tracking**: Connects directly to DeepSeek, Qwen (DashScope), SiliconFlow, Zhipu GLM, Anthropic Claude, OpenAI, and Google Gemini. Tracks real token costs against versioned pricing tables (overridable in `config.toml`) in both the TUI and Web console.
- **Terminal TUI and Local Web Console**: Fast terminal UI with syntax highlighting, `@` file mentions, command palette, and search, paired with a zero-dependency local Web console (`xio web`) for inspecting runs, diffs, and timelines.
- **Ordered Browser MCP Actions**: Browser tools from the same MCP driver (such as Playwright) share a serial queue so `navigate → click → type` completes in order within one model turn. See [docs/browser-mcp.md](./docs/browser-mcp.md).

## Installation

Requires **Node.js 22.13 or newer** (using built-in `node:sqlite`) on macOS, Linux, or Windows (WSL).

```bash
# Automated installer
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash

# Or install globally via npm
npm install -g @xioshark/xiocode
```

Pin a specific version:

```bash
export XIO_INSTALL_VERSION=1.6.0
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash
```

Once installed, run `xio` or `xiocode`. Set `XIOCODE_PROCESS_KERNEL=0` to run commands on the built-in supervisor instead of the kernel.

## Quickstart

Launch inside any project directory:

```bash
xio
```

Run `/connect` to pick a provider and save your API key locally under `~/.xiocode/`, then enter your task:

```text
> Add JWT refresh token rotation to the auth middleware and write unit tests.
```

Useful shortcuts:

- **Steer mid-flight**: Press Enter to add context while running, or prefix with `!message` to interrupt and redirect.
- **Pin files**: Type `@` to fuzzy-search and attach repository files.
- **Keybindings**: Press `?` on an empty line.

### Common Workflows

```bash
xio resume        # Resume the last interrupted session
xio web           # Open the local Web console (default http://127.0.0.1:3080)
xio doctor        # Check Node, @xioflow/kernel driver, confinement, config, and API connectivity
xio kernel prune  # Reap expired artifacts and forks and compact SQLite journals
```

### Language and Theme

The TUI and Web console share one configuration in `~/.xiocode/config.toml`:

```toml
[ui]
language = "zh"   # "zh" (default) or "en"
theme = "light"   # groknight | light | claude | minimal | nord (or switch via /theme)
```

Without a saved theme, startup detects your terminal background and picks light or dark. `XIO_THEME` overrides the theme, `NO_COLOR` disables colour, and `XIO_SPLASH=1` shows the boot graphic.

## Command Reference

### CLI Commands

| Command | Description |
| :--- | :--- |
| `xio` | Start the interactive terminal UI |
| `xio "task"` | Run a single task non-interactively (same as `xio -p "task"`) |
| `xio resume` | Resume the most recent session (`--list`, `--prune --yes`, `--delete <id>`) |
| `xio web` | Launch the local Web console (`--port 0`, `--strict-port`) |
| `xio doctor` | Diagnose Node, `@xioflow/kernel` driver & confinement, config, theme, and API connectivity (`--offline`) |
| `xio models` | List configured models, unit pricing, and endpoints (`--refresh`) |
| `xio kernel` | Inspect domains (`status [--all]`), manage the UDS Micro-Arbiter (`arbiter [--ensure\|--shutdown]`), prune & compact SQLite journals (`prune [--max-age-hours <n>] [--keep-ops <n>] [--no-compact] [--vacuum]`), or adjudicate indeterminate operations (`adjudicate <opId>`) |

### In-Session Slash Commands

| Command | Description |
| :--- | :--- |
| `/connect` | Configure or switch provider API keys |
| `/model` | Switch the active model mid-session |
| `/rollback [turn]` | Revert the latest turn (`turn`) or the entire session |
| `/rewind` | Rewind files, conversation, or both to an earlier turn (`Esc Esc`) |
| `/kernel [prune\|adjudicate]` | Inspect kernel domain status, compact journals, or adjudicate an operation |
| `/confine on\|off` | Toggle OS-level write confinement inside the workspace |
| `/permission auto\|full\|strict` | Change tool approval mode (`Shift+Tab` cycles) |
| `/immunity [clear]` | View or clear saved project rules |
| `/compact` | Compact conversation history |
| `/theme` | Show or switch colour themes |
| `/help` | Show shortcuts and command manual |

## Security and Privacy

- Requests go straight to the official provider endpoints you configure, with no relay servers.
- Zero telemetry: source code, prompts, and session state stay in `~/.xiocode/`.
- Destructive shell commands and high-risk writes pause for explicit confirmation (allow once, allow for session, or deny with reason).

## License

[MIT License](./LICENSE).
