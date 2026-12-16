import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_REVIEW_DIFF_CHARS = 100_000;

export type ReviewTarget =
  | Readonly<{ kind: "uncommitted" }>
  | Readonly<{ kind: "base"; branch: string }>
  | Readonly<{ kind: "commit"; sha: string }>;

export type ReviewBundle = Readonly<{
  empty: boolean;
  label: string;
  prompt: string;
  diffChars: number;
  truncated: boolean;
}>;

async function runGit(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf8",
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
    };
  }
}

export function parseReviewArgs(rawArgs: readonly string[]): Readonly<{
  target: ReviewTarget;
  customInstructions?: string;
}> {
  let target: ReviewTarget | undefined;
  const textParts: string[] = [];

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]!;
    if (arg === "--uncommitted" || arg === "uncommitted") {
      target = { kind: "uncommitted" };
      continue;
    }
    if (arg === "--base" || arg === "base") {
      const branch = rawArgs[++i];
      if (!branch?.trim()) throw new Error("review --base requires a branch name");
      target = { kind: "base", branch: branch.trim() };
      continue;
    }
    if (arg.startsWith("--base=")) {
      const branch = arg.slice("--base=".length).trim();
      if (!branch) throw new Error("review --base requires a branch name");
      target = { kind: "base", branch };
      continue;
    }
    if (arg === "--commit" || arg === "commit") {
      const sha = rawArgs[++i];
      if (!sha?.trim()) throw new Error("review --commit requires a commit SHA/ref");
      target = { kind: "commit", sha: sha.trim() };
      continue;
    }
    if (arg.startsWith("--commit=")) {
      const sha = arg.slice("--commit=".length).trim();
      if (!sha) throw new Error("review --commit requires a commit SHA/ref");
      target = { kind: "commit", sha };
      continue;
    }
    textParts.push(arg);
  }

  const customInstructions = textParts.join(" ").trim();
  return {
    target: target ?? { kind: "uncommitted" },
    ...(customInstructions ? { customInstructions } : {}),
  };
}

export async function buildReviewPrompt(
  cwd: string,
  target: ReviewTarget,
  customInstructions?: string,
): Promise<ReviewBundle> {
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new Error(`review requires a git repository (cwd: ${cwd})`);
  }

  let label = "uncommitted changes";
  let diffText = "";
  let statusText = "";

  if (target.kind === "uncommitted") {
    const status = await runGit(cwd, ["status", "--short"]);
    statusText = status.stdout.trim();
    const headExists = (await runGit(cwd, ["rev-parse", "--verify", "HEAD"])).code === 0;
    const diff = headExists
      ? await runGit(cwd, ["diff", "HEAD"])
      : await runGit(cwd, ["diff", "--cached"]);
    diffText = diff.stdout.trim();
    if (!statusText && !diffText) {
      return { empty: true, label, prompt: "", diffChars: 0, truncated: false };
    }
  } else if (target.kind === "base") {
    label = `changes against base '${target.branch}'`;
    const statRes = await runGit(cwd, ["diff", "--stat", `${target.branch}...HEAD`]);
    if (statRes.code !== 0) {
      throw new Error(`git diff failed for base '${target.branch}': ${statRes.stderr.trim()}`);
    }
    statusText = statRes.stdout.trim();
    const diff = await runGit(cwd, ["diff", `${target.branch}...HEAD`]);
    diffText = diff.stdout.trim();
    if (!diffText && !statusText) {
      return { empty: true, label, prompt: "", diffChars: 0, truncated: false };
    }
  } else {
    label = `commit '${target.sha}'`;
    const show = await runGit(cwd, ["show", "--stat", "--patch", target.sha]);
    if (show.code !== 0) {
      throw new Error(`git show failed for '${target.sha}': ${show.stderr.trim()}`);
    }
    diffText = show.stdout.trim();
    if (!diffText) {
      return { empty: true, label, prompt: "", diffChars: 0, truncated: false };
    }
  }

  const rawCombined = [
    statusText ? `## Status / Diffstat\n\`\`\`\n${statusText}\n\`\`\`` : "",
    diffText ? `## Patch\n\`\`\`diff\n${diffText}\n\`\`\`` : "",
  ].filter(Boolean).join("\n\n");

  const truncated = rawCombined.length > MAX_REVIEW_DIFF_CHARS;
  const bounded = truncated
    ? `${rawCombined.slice(0, MAX_REVIEW_DIFF_CHARS)}\n\n[diff truncated at ${MAX_REVIEW_DIFF_CHARS} chars; use read/grep/glob to inspect remaining changed files]`
    : rawCombined;

  const prompt = [
    `Perform a strict Codex-style code review of ${label}.`,
    "You are in read-only review mode: do NOT modify files. Use read/grep/glob only if you need surrounding context.",
    "",
    "Review criteria:",
    "- Focus on real correctness bugs, edge cases, race/concurrency bugs, security/path-escape risks, error-handling gaps, and missing regression tests.",
    "- Order findings by severity ([P0] critical, [P1] major, [P2] minor). Cite exact file paths and line numbers.",
    "- Do not invent issues or praise formatting; if no actionable bugs exist, explicitly state 'No bugs found' plus any residual test gaps.",
    ...(customInstructions ? ["", `Additional review focus: ${customInstructions}`] : []),
    "",
    bounded,
  ].join("\n");

  return {
    empty: false,
    label,
    prompt,
    diffChars: rawCombined.length,
    truncated,
  };
}
