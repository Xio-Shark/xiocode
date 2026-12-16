import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { buildReviewPrompt, parseReviewArgs } from "./review.ts";
import type { PermissionMode } from "./permission-mode.ts";
import type { ExtensionHost } from "./extension-host.ts";

const execFileAsync = promisify(execFile);

const MAX_DIFF_PREVIEW_LINES = 160;
const MAX_DIFF_PREVIEW_CHARS = 8_000;

async function runGit(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", [...args], { cwd, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? err.message ?? "" };
  }
}

export async function formatWorkspaceDiff(cwd: string): Promise<string> {
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return `Not a git repository (${cwd}); /diff requires git.`;
  }
  const status = await runGit(cwd, ["status", "--short"]);
  const hasHead = (await runGit(cwd, ["rev-parse", "--verify", "HEAD"])).code === 0;
  const statRes = hasHead
    ? await runGit(cwd, ["diff", "--stat", "HEAD"])
    : await runGit(cwd, ["diff", "--stat", "--cached"]);
  const diffRes = hasHead
    ? await runGit(cwd, ["diff", "HEAD"])
    : await runGit(cwd, ["diff", "--cached"]);

  const statusText = status.stdout.trim();
  const statText = statRes.stdout.trim();
  const diffText = diffRes.stdout.trim();
  if (!statusText && !diffText) {
    return "Working tree is clean (no uncommitted changes).";
  }

  const lines: string[] = [];
  if (statusText) {
    lines.push("Status:", statusText);
  }
  if (statText) {
    lines.push("", "Diffstat:", statText);
  }
  if (diffText) {
    const rawLines = diffText.split("\n");
    let preview = rawLines.slice(0, MAX_DIFF_PREVIEW_LINES).join("\n");
    let truncated = rawLines.length > MAX_DIFF_PREVIEW_LINES;
    if (preview.length > MAX_DIFF_PREVIEW_CHARS) {
      preview = preview.slice(0, MAX_DIFF_PREVIEW_CHARS);
      truncated = true;
    }
    lines.push("", "Diff preview:", preview);
    if (truncated) {
      lines.push(`…[diff truncated; total ${rawLines.length} lines / ${diffText.length} chars]`);
    }
  }
  return lines.join("\n");
}

export function registerCodexInspectionCommands(options: Readonly<{
  host: ExtensionHost;
  getWorkspaceRoot: () => string;
  getPermissionMode: () => PermissionMode;
  setPermissionMode: (mode: PermissionMode) => PermissionMode;
  runPrompt: (prompt: string) => Promise<{ text: string; success: boolean }>;
}>): void {
  options.host.registerCommand("diff", {
    description: "Show git status, diffstat, and bounded uncommitted diff preview.",
    group: "session",
    weight: 75,
    handler: async () => formatWorkspaceDiff(options.getWorkspaceRoot()),
  });

  options.host.registerCommand("review", {
    description: "Run read-only Codex code review (/review [--uncommitted | --base <branch> | --commit <sha>] [focus]).",
    group: "session",
    weight: 74,
    handler: async (args) => {
      const tokens = typeof args === "string"
        ? args.trim().split(/\s+/).filter(Boolean)
        : [];
      const parsed = parseReviewArgs(tokens);
      const bundle = await buildReviewPrompt(
        options.getWorkspaceRoot(),
        parsed.target,
        parsed.customInstructions,
      );
      if (bundle.empty) {
        return `No changes to review (${bundle.label}).`;
      }
      const prevMode = options.getPermissionMode();
      if (prevMode !== "strict") {
        options.setPermissionMode("strict");
      }
      try {
        const res = await options.runPrompt(bundle.prompt);
        return res.text || (res.success ? `Review completed (${bundle.label}).` : `Review failed (${bundle.label}).`);
      } finally {
        if (options.getPermissionMode() !== prevMode) {
          options.setPermissionMode(prevMode);
        }
      }
    },
  });
}
