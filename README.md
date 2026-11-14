# XioCode 🦈

> A local-first terminal coding agent engineered for safety, recoverability, and cost transparency.  
> Direct official LLM endpoints, turn-by-turn file rollbacks, and crash-resilient session persistence.

[English](./README.md) | [简体中文](./README.zh-CN.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node.js-22.13%2B-green.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.0-informational.svg)](./package.json)
[![CI](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml)

---

## Features

- **Granular Workspace Rollbacks**: Automatically captures lightweight workspace snapshots before edits. Revert changes turn-by-turn (`/rollback turn`) or to the session baseline (`/rollback`) without disturbing unrelated uncommitted local diffs.
- **Project Immunity Engine**: Turns a `/rollback` or a `! hard steer` into a persisted project-level constraint that is injected into later turns, so a rejected approach is not repeated.
- **Blast Radius Probe**: After each edit, extracts the changed exported symbols using per-language patterns and searches the workspace for downstream references, reporting callers that may need updating.
- **Speculative Worktree Racing (experimental)**: Runs candidate solutions in isolated Git worktrees and arbitrates between them by minimal diff, fastest pass, or highest score. The engine is exported as a library and is not yet reachable from the default agent loop.
- **Crash-Resilient State Persistence**: Conversations, task graphs, and execution states are incrementally journaled locally. Resume any interrupted session seamlessly via `xio resume`.
- **Native Multi-Model Integration**: Connects directly to official provider APIs including DeepSeek, Qwen (Aliyun DashScope), SiliconFlow, Zhipu AI (GLM), Anthropic Claude, OpenAI, and Google Gemini. No proxy servers required.
- **Real-Time Token & Cost Metering**: Turn-by-turn expenditure calculation based on actual token usage and versioned pricing tables (with config.toml override support), displayed in the status bar and web console.
- **Dual Interface Modes**: Full-featured terminal TUI with syntax highlighting, fuzzy search, and command palette, alongside a zero-dependency local Web console (`xio web`) for visual timeline inspections.
- **Built-in Execution Guardrails**: Intercepts destructive shell commands and unsafe file mutations, requiring explicit user authorization before execution.
- **Ordered Browser Actions over MCP**: MCP browser tools from one driver (e.g. Playwright) share a serial queue, so a whole `navigate → click → type` sequence runs in one model round trip instead of racing in parallel. Setup, measured costs, and the extension-bridge login path: [docs/browser-mcp.md](./docs/browser-mcp.md).
- **Kernel-Backed Process Layer (xioflow v2 Medium)**: supervised commands run on the embeddable [`@xioflow/kernel`](https://github.com/Xio-Shark/xioflow) v2 LLM-OS Medium — process intent recorded before spawn, stop confirmed by the driver before leases are released, per-stream truncation with spill artifacts, crash-recovery adjudication, and optional workspace UDS Micro-Arbiter (`connectWorkspace` / `xio-arbiter/1`) with `xio-reaper/1` protocol introspection. `SessionView` (`FileReadSet`) adds causal stale-read protection and AST symbol-slice Early Cutoff across `read` / `edit` / `write` / `bash`, done-contract checks reuse `trackReads` (`mode: "auto"`) evidence, OS write confinement probes `sandbox-exec` (macOS) and `landlock` → `bubblewrap` → `srt` (Linux), direct-mode `/rollback` uses kernel snapshots, and approvals are journaled (see [ARCHITECTURE.md](./ARCHITECTURE.md)). Set `XIOCODE_PROCESS_KERNEL=0` to execute commands on the built-in supervisor instead. Processes a command leaves running are stopped when it ends; dev servers and watchers run as kernel-supervised background jobs (`bash` with `background: true`, managed with the `jobs` tool).

---

## Requirements

- **Node.js**: 22.13.0 or higher
- **OS**: macOS, Linux, Windows (WSL)

The kernel store uses `node:sqlite`, which is why Node.js 22.13+ is required. `XIOCODE_PROCESS_KERNEL=0` switches command execution to the built-in supervisor; rollback, recovery and the journal stay on the kernel.

```bash
# Recommended: Automated installer
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash

# Or install globally via npm
npm install -g @xioshark/xiocode
```

Pin a specific version:
```bash
export XIO_INSTALL_VERSION=1.6.0
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash
```

Once installed, use either `xio` or `xiocode`.

---

## Quickstart

### 1. Launch a Session
Run inside any project directory:
```bash
xio
```

### 2. Connect Your Provider
On first launch, run:
```text
/connect
```
Select your provider and input your API key. Credentials are encrypted and stored locally under `~/.xiocode/`—never transmitted to third-party relays.

### 3. Assign Tasks
Describe your requirements directly in the prompt:
```text
> Implement a JWT authentication middleware with refresh token rotation and write comprehensive unit tests.
```

**Workflow Tips**:
- **Interrupt & Steer**: Press Enter or prefix with `!message` during generation to adjust instructions mid-flight.
- **Context Pinning**: Type `@` to fuzzy-search and inject relevant files into context.
- **Help Sheet**: Press `?` on an empty line to view keybindings.

---

## Core Workflows

### Reverting Changes (Rollback)
| Command | Scope | Description |
| :--- | :--- | :--- |
| `/rollback turn` | Single Turn | Reverts only files modified in the latest prompt, preserving existing local diffs |
| `/rollback` | Entire Session | Reverts all files modified throughout the session back to the initial baseline |

### Resuming Work (Resume)
If a session terminates unexpectedly due to battery drain, terminal closure, or `SIGINT`:
```bash
xio resume        # Restores the session with full context, task lists, and history
```

### Local Web Console
```bash
xio web           # Launches the lightweight visual console at http://localhost:3080
```
Inspect model interactions, tool call arguments, execution output, and timeline progression.
If 3080 is taken, `xio web` scans up to ten ports and reports the one it used; pass
`--strict-port` to fail instead, or `--port 0` to let the OS choose.

### Language and Theme
The terminal UI and the web console share one copy table and one colour palette:
```toml
[ui]
language = "zh"   # "zh" (default) or "en"; the web console re-reads it on reload
theme = "light"   # groknight | light | claude | minimal | nord; written by /theme
```
Without a saved theme, `xio` asks the terminal for its background colour at start and picks `light` or the dark default; `xio doctor` shows what it detected. `XIO_THEME` overrides both. `NO_COLOR` turns colour off for both front ends; the boot splash is opt-in with `XIO_SPLASH=1`.

Approvals list their choices (allow once, allow for the session where it is safe, deny, deny and tell the model why); Esc always declines.

---

## Command Reference

### CLI Commands
| Command | Description |
| :--- | :--- |
| `xio` | Launch the interactive terminal coding environment |
| `xio "task description"` | Execute a one-shot task and exit upon completion |
| `xio resume` | Resume the most recent active or interrupted session |
| `xio resume --prune` | Preview old sessions without a prompt; add `--yes` to delete, skipping worktrees and active sessions |
| `xio web` | Launch the local ink/paper/ember web run-log console (`http://localhost:3080`; next free port if busy, `--strict-port` to refuse; live model/effort switching, archive toggle, and kernel badge) |
| `xio doctor` | Diagnose Node, `@xioflow/kernel` driver & confinement, configuration, terminal theme, and API connectivity (`--offline` skips probes) |
| `xio models` | Display provider/model ids, unit pricing, the endpoint each model is called on, configuration status, and models the provider no longer lists (`[offline]`; `--refresh` updates the saved lists) |
| `xio kernel` | Inspect execution domains (`status [--all]`), manage the workspace UDS Micro-Arbiter (`arbiter [--ensure\|--shutdown]`), or adjudicate indeterminate operations (`adjudicate <opId>`) |

### In-Session Slash Commands
| Command | Description |
| :--- | :--- |
| `/connect` | Configure or switch provider API credentials |
| `/model` | Change active model on the fly |
| `/rollback turn` | Undo file changes made during the latest turn |
| `/rollback` | Undo all file changes made in the current session |
| `/immunity` | View or clear distilled negative project constraints (`/immunity [clear]`) |
| `/race` | Show experimental worktree racing engine status (not wired into the default loop) |
| `/compact` | Compress conversation history to optimize context window |
| `/theme` | Show or switch the colour theme (saved to `[ui] theme`) |
| `/clear` | Clear screen buffer and redraw active turn |
| `/help` | Display shortcuts and command manual |

---

## Security & Privacy

1. **Local-First Architecture**: API requests are dispatched directly from your machine to official provider endpoints. There are no proprietary relays or intermediary gateways.
2. **Zero Telemetry**: We do not collect or transmit source code, prompts, or interaction telemetry. All states remain strictly in `~/.xiocode/`.
3. **Execution Guardrails**: Unsafe file modifications and destructive shell commands (e.g., recursive removals) are paused for explicit human-in-the-loop approval.

---

## License

Distributed under the [MIT License](./LICENSE). All code generated using XioCode belongs entirely to you.
