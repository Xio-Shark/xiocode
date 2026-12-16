import { createCliStyle, shouldStyleCli } from "./cli-style.ts";
import { XIO_VERSION } from "./version.ts";

export type HelpFormatOptions = Readonly<{
  styled?: boolean;
  env?: NodeJS.ProcessEnv;
}>;

/** Shared --version / --help handling with no session/launch imports. */
export function handleXioFlag(
  args: readonly string[],
  write: (chunk: string) => void,
  options: HelpFormatOptions = {},
): boolean {
  if (args.length !== 1) {
    return false;
  }
  const [flag] = args;
  if (flag === "--version" || flag === "-v") {
    write(`XioCode ${XIO_VERSION}\n`);
    return true;
  }
  if (flag === "--help" || flag === "-h") {
    write(xioHelp(options));
    return true;
  }
  return false;
}

export function xioHelp(options: HelpFormatOptions = {}): string {
  const env = options.env ?? process.env;
  const s = createCliStyle({
    enabled: options.styled ?? shouldStyleCli({ env, hasCustomWriter: true }),
    env,
  });

  const section = (title: string): string => s.accent(title);
  const cmd = (lhs: string, rhs: string): string => `  ${s.bold(lhs.padEnd(34))}${rhs}`;

  return [
    `${s.brand("XioCode")} ${s.muted(`— local-first coding agent · v${XIO_VERSION}`)}`,
    s.muted(`Version: ${XIO_VERSION}  ·  Config: ~/.xiocode/config.toml`),
    "",
    section("Examples:"),
    cmd("xio", "Start the interactive Ink TUI"),
    cmd("xio \"explain this repo\"", "Run a one-shot prompt"),
    `  ${s.bold("xio -p \"fix build\" --output-format stream-json")}`,
    `  ${" ".repeat(34)}Emit NDJSON stream events`,
    cmd("xio web", "Launch Web Console (http://127.0.0.1:3080, next free port if busy)"),
    cmd("xio resume", "Resume last session"),
    "",
    section("Usage:"),
    `  ${s.bold("xio")} [command] [options] [prompt]`,
    "",
    section("Getting Started:"),
    cmd("xio", "Start the interactive Ink TUI"),
    cmd("xio init", "Create ~/.xiocode/config.toml if missing; print recommended CLI tools"),
    cmd("xio \"prompt\"", "Run a single prompt (same as -p)"),
    cmd("xio -p \"prompt\"", "Run a single prompt non-interactively (- reads stdin)"),
    cmd("xio exec \"prompt\"", "Non-interactive automation run (--full-auto, --output-schema, -o)"),
    cmd("xio review", "Code review uncommitted changes, --base <branch>, or --commit <sha>"),
    "",
    section("Sessions:"),
    cmd("xio resume", "Resume the most recent session for this repository"),
    cmd("xio resume <id>", "Resume a specific session"),
    cmd("xio resume --list", "Choose from saved sessions"),
    cmd("xio resume --delete <id>", "Delete a saved session"),
    cmd("xio resume --prune [--yes]", "List sessions that were never prompted; --yes deletes them"),
    cmd("xio --continue", "Resume the most recent session"),
    "",
    section("Web Console:"),
    cmd("xio web", "Launch the Web Console (default: http://127.0.0.1:3080; falls back to the next free port)"),
    cmd("xio web --port 0", "Let the OS pick a free port"),
    cmd("xio web --strict-port", "Fail instead of falling back when the default port is busy"),
    "",
    section("Diagnostics & System:"),
    cmd("xio doctor", "Self-check: Node / kernel / config / keys / connectivity (--offline skips probes)"),
    cmd("xio feedback", "Report a bug / request a feature (--bug, --feature, --no-open)"),
    cmd("xio models", "List provider/model ids, endpoint, offline models (--refresh updates saved lists)"),
    cmd("xio kernel", "Supervised OS kernel: status / arbiter / prune / adjudicate"),
    "",
    section("Options:"),
    cmd("-p, --prompt <prompt>", "Run a single prompt non-interactively (- reads stdin)"),
    cmd("-m, --model <model>", "Override model (provider/model or model id)"),
    cmd("--provider <name>", "Override provider id"),
    cmd("--effort <level>", "Thinking effort: off | low | high | max"),
    cmd("-C, --cd <dir>", "Set working directory before launch"),
    cmd("-i, --image <path>", "Attach an image file to the initial prompt (repeatable)"),
    cmd("-s, --sandbox <mode>", "Sandbox: read-only | workspace-write | danger-full-access"),
    cmd("-a, --ask-for-approval <p>", "Approval: untrusted | on-request | never"),
    cmd("--full-auto", "Run with workspace-write OS confinement and auto-approved dev checks"),
    cmd("--output-format <format>", "Output format: text | stream-json (alias --json)"),
    cmd("-o, --output-last-message <f>", "Write final assistant response to file"),
    cmd("--output-schema <file>", "Enforce JSON Schema on final non-interactive output"),
    cmd("--ephemeral", "Do not persist session history to ~/.xiocode/sessions"),
    cmd("--persistent", "Enable Persistent Mode (multi-round autonomous goal loop)"),
    cmd("--goal <text>", "Start an armed Persistent Mode goal with the given description"),
    cmd("--deadline <minutes>", "Wall-clock budget in minutes for Persistent Mode"),
    cmd("--max-rounds <n>", "Max continuation rounds for Persistent Mode"),
    cmd("--max-cost <usd>", "Cost budget in USD for Persistent Mode"),
    cmd("--continue", "Resume the most recent session"),
    cmd("--xio-fast", "Skip evolve/sandbox extensions"),
    cmd("--allow-dirty", "Allow worktree session when main tree is dirty"),
    cmd("--allow-high-risk", "Allow high risk operations"),
    cmd("-v, --version", "Show version number"),
    cmd("-h, --help", "Show help"),
    "",
    section("Notes:"),
    s.muted("  Default workspace: the directory you launch from (no worktree sandbox)."),
    s.muted("  Opt-in sandbox: set [worktree] enabled = true (requires git; uses ~/.xiocode/worktrees)."),
    s.muted("  With worktree on, dirty main trees are refused unless --allow-dirty or [worktree] allow_dirty = true."),
    s.muted("  Merge with /merge, or answer the prompt when the session ends (worktree mode only)."),
    s.muted("  MCP servers connect in the background after the prompt is ready."),
    s.muted("  Permission modes: /permission auto|full|strict (Shift+Tab cycles; default auto)."),
    "",
  ].join("\n");
}
