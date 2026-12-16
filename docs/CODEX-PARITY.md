# XioCode Codex Alignment Overview

Summary of Codex CLI–aligned capabilities shipped across `src/runtime/`, `src/cli/`, and `extensions/xio-hygiene/`:

## 1. Atomic Patching & Responses Wire Fidelity
- **`apply_patch` (`src/runtime/tools/apply-patch.ts`)**: Codex `*** Begin Patch` / `*** End Patch` multi-file atomic patching (`Add File`, `Delete File`, `Update File`, `Move to`, `@@` anchors, `*** End of File`, fuzzy whitespace/unicode line matching, preflight validation before disk mutation, `FileWriteQueue` + `FileReadSet` + `WorkspacePathPolicy` integration).
- **OpenAI Responses Wire (`src/runtime/providers/openai-responses.ts`)**:
  - Ignores trailing `data: [DONE]` SSE sentinel after `response.completed`.
  - Attaches session `prompt_cache_key` when `identity.sessionId` is present.
  - Extracts `function_call` / `output_text` fallbacks from `response.output_item.done` and `response.completed`.
  - Supports native `input_image` parts in both `user` messages and `function_call_output` items.

## 2. Multimodal Image Input
- **`view_image` + `read` auto-detection (`src/runtime/tools/image-input.ts`)**: Reads workspace PNG/JPEG/WebP/GIF images (magic-byte + MIME verified, 5 MiB cap) inside `WorkspacePathPolicy`.
- **CLI `-i / --image <path>`**: Attaches local images to the initial user prompt; degrades cleanly to a text notice when the active model's `input` capability omits `"image"`.

## 3. CLI Automation & Subcommands (`src/cli/cli-args.ts`, `src/cli/codex-commands.ts`)
- **CLI flags**: `-m/--model`, `--provider`, `--effort/--thinking`, `-C/--cd`, `-i/--image`, `-s/--sandbox`, `-a/--ask-for-approval`, `--full-auto`, `--json` (`stream-json`), `-o/--output-last-message`, `--output-schema`, `--ephemeral`, and stdin (`-p -` / `exec -`).
- **`xio exec`**: Non-interactive automation runner with optional JSON Schema validation + 1-turn repair retry (`src/runtime/json-schema.ts`).
- **`xio review`**: Read-only git diff reviewer (`--uncommitted`, `--base <branch>`, `--commit <sha>`) shared with `/review`.

## 4. Sandbox × Kernel OS Confinement (`src/runtime/sandbox-policy.ts`, `src/runtime/command-risk.ts`)
- Unified Codex profiles (`read-only` / `workspace-write` / `danger-full-access`) and approvals (`untrusted` / `on-request` / `never`).
- Under `--full-auto` (or `workspace-write` + `full` permission) **when `@xioflow/kernel` OS write confinement is genuinely active (`sandbox-exec` / `landlock` / `bubblewrap`)**, `classifyConfinedCommandExecution` allows non-destructive workspace dev/test commands (`node`, `npm`, `pnpm`, `vitest`, `tsc`, `pytest`, `cargo`, `go`, read-only `git`) while continuing to block known catastrophic commands and complex shell injections. Without active kernel confinement, existing fail-closed command gating stays unchanged.

## 5. Interactive Commands & Hierarchical `AGENTS.md`
- **Slash commands**: `/diff` (git status/diff preview), `/review` (read-only code review), `/context` (estimated token breakdown across system/AGENTS/tools/goal/history), `/mcp` (MCP server statuses + tools), `/approvals`, and unified `/sandbox`.
- **`AGENTS.override.md` & directory hierarchy (`extensions/xio-hygiene/src/agents-md.ts`)**: Walks from git/project root down to `cwd`, preferring `AGENTS.override.md` over `AGENTS.md` at each level within `WorkspacePathPolicy`.

## 6. Subagent Collaboration (`src/runtime/agents/`)
- **`spawn_agent` / `send_input` / `wait_agent` / `close_agent`**: Concurrent depth-1 subagents (`explorer`, `reviewer`, `worker`) with isolated conversation histories, non-recursive tool sets (no `bash` / `spawn_agent`), strict/untrusted write guards for `worker`, and automatic shutdown on session close.
