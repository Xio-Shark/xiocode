import { parseResumeRequest } from "./session-resume.ts";
import { parseThinkingLevel } from "../runtime/thinking.ts";
import {
  parseApprovalPolicy,
  parseSandboxMode,
  type CodexApprovalPolicy,
  type CodexSandboxMode,
} from "../runtime/sandbox-policy.ts";
import type { ReviewTarget } from "../runtime/review.ts";
import type { ThinkingLevel } from "../runtime/types.ts";

import type { ResumeRequest } from "./session-resume.ts";

export type OutputFormat = "text" | "stream-json";

export class CliUsageError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = exitCode;
  }
}

export const KNOWN_FLAGS = [
  "--help",
  "-h",
  "--version",
  "-v",
  "--prompt",
  "-p",
  "--output-format",
  "--json",
  "--continue",
  "--allow-dirty",
  "--allow-high-risk",
  "--xio-fast",
  "--persistent",
  "--goal",
  "--deadline",
  "--max-rounds",
  "--max-cost",
  "-m",
  "--model",
  "--provider",
  "--effort",
  "--thinking",
  "-C",
  "--cd",
  "-i",
  "--image",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "--full-auto",
  "-o",
  "--output-last-message",
  "--output-schema",
  "--ephemeral",
] as const;

export const KNOWN_SUBCOMMANDS = [
  "init",
  "doctor",
  "feedback",
  "models",
  "web",
  "kernel",
  "resume",
  "exec",
  "review",
] as const;

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const row = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) {
    row[j] = j;
  }

  for (let i = 1; i <= a.length; i += 1) {
    let prev = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(row[j]! + 1, prev + 1, row[j - 1]! + cost);
      row[j - 1] = prev;
      prev = val;
    }
    row[b.length] = prev;
  }

  return row[b.length]!;
}

export function findClosestOption(target: string, candidates: readonly string[]): string | undefined {
  let closest: string | undefined;
  let minScore = Infinity;

  const targetClean = target.replace(/^-+/, "");

  for (const candidate of candidates) {
    const candClean = candidate.replace(/^-+/, "");
    let dist = levenshteinDistance(target, candidate);

    // Prioritize prefix, suffix, and substring containment over raw substitution distance
    if (candClean.length > 0 && targetClean.length > 0) {
      if (candClean === targetClean) {
        dist = 0;
      } else if (candClean.startsWith(targetClean) || candClean.endsWith(targetClean)) {
        dist = Math.min(dist, 1);
      } else if (candClean.includes(targetClean)) {
        dist = Math.min(dist, 2);
      }
    }

    if (dist < minScore) {
      minScore = dist;
      closest = candidate;
    }
  }

  const threshold = Math.max(5, Math.floor(target.length * 0.8));
  return minScore <= threshold ? closest : undefined;
}

export type XioArgs = Readonly<{
  passthrough: readonly string[];
  runtimeExtensionEnabled: boolean;
  allowDirty: boolean;
  allowHighRisk: boolean;
  promptOnce?: string;
  /** True when `-p -` / `exec -` requests reading the prompt from stdin. */
  promptFromStdin?: boolean;
  /** stdout shape for `-p` / non-interactive runs. Default text. */
  outputFormat: OutputFormat;
  resume?: ResumeRequest;
  persistent?: boolean;
  goal?: string;
  deadlineMinutes?: number;
  maxRounds?: number;
  maxCostUsd?: number;
  model?: string;
  provider?: string;
  thinkingLevel?: ThinkingLevel;
  cwdOverride?: string;
  images?: readonly string[];
  sandboxMode?: CodexSandboxMode;
  approvalPolicy?: CodexApprovalPolicy;
  fullAuto?: boolean;
  outputLastMessage?: string;
  outputSchema?: string;
  ephemeral?: boolean;
  subcommand?: "exec" | "review";
  reviewTarget?: ReviewTarget;
}>;

export function parseXioArgs(args: readonly string[]): XioArgs {
  if (args[0] === "exec") {
    return parseExecSubcommandArgs(args.slice(1));
  }
  if (args[0] === "review") {
    return parseReviewSubcommandArgs(args.slice(1));
  }
  return parseSharedFlags(args);
}

function parseExecSubcommandArgs(args: readonly string[]): XioArgs {
  const parsed = parseSharedFlags(args, { allowDashPrompt: true });
  return {
    ...parsed,
    subcommand: "exec",
    ...(parsed.promptOnce === "-" ? { promptOnce: undefined, promptFromStdin: true } : {}),
  };
}

function parseReviewSubcommandArgs(args: readonly string[]): XioArgs {
  let reviewTarget: ReviewTarget | undefined;
  const forwarded: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--uncommitted") {
      reviewTarget = { kind: "uncommitted" };
      continue;
    }
    if (arg === "--base" || arg.startsWith("--base=")) {
      const value = arg.startsWith("--base=") ? arg.slice("--base=".length) : args[++i];
      if (!value?.trim()) throw new CliUsageError("Option '--base' requires a branch name", 2);
      reviewTarget = { kind: "base", branch: value.trim() };
      continue;
    }
    if (arg === "--commit" || arg.startsWith("--commit=")) {
      const value = arg.startsWith("--commit=") ? arg.slice("--commit=".length) : args[++i];
      if (!value?.trim()) throw new CliUsageError("Option '--commit' requires a commit SHA/ref", 2);
      reviewTarget = { kind: "commit", sha: value.trim() };
      continue;
    }
    forwarded.push(arg);
  }

  const parsed = parseSharedFlags(forwarded);
  return {
    ...parsed,
    subcommand: "review",
    reviewTarget: reviewTarget ?? { kind: "uncommitted" },
    sandboxMode: parsed.sandboxMode ?? "read-only",
  };
}

function parseSharedFlags(
  args: readonly string[],
  options: Readonly<{ allowDashPrompt?: boolean }> = {},
): XioArgs {
  const runtimeExtensionEnabled = !args.includes("--xio-fast");
  const allowDirty = args.includes("--allow-dirty");
  const allowHighRisk = args.includes("--allow-high-risk");
  const persistentFlag = args.includes("--persistent");
  const fullAuto = args.includes("--full-auto");
  const ephemeral = args.includes("--ephemeral");
  const jsonFlag = args.includes("--json");
  const withoutFlags = args.filter(
    (arg) =>
      arg !== "--xio-fast"
      && arg !== "--allow-dirty"
      && arg !== "--allow-high-risk"
      && arg !== "--persistent"
      && arg !== "--full-auto"
      && arg !== "--ephemeral"
      && arg !== "--json",
  );
  const parsedResume = parseResumeRequest(withoutFlags);
  const remaining = parsedResume.remaining;
  let promptOnce: string | undefined;
  let promptFromStdin = false;
  let outputFormat: OutputFormat = jsonFlag ? "stream-json" : "text";
  let goal: string | undefined;
  let deadlineMinutes: number | undefined;
  let maxRounds: number | undefined;
  let maxCostUsd: number | undefined;
  let model: string | undefined;
  let provider: string | undefined;
  let thinkingLevel: ThinkingLevel | undefined;
  let cwdOverride: string | undefined;
  const images: string[] = [];
  let sandboxMode: CodexSandboxMode | undefined;
  let approvalPolicy: CodexApprovalPolicy | undefined;
  let outputLastMessage: string | undefined;
  let outputSchema: string | undefined;
  const passthrough: string[] = [];
  const positionals: string[] = [];

  const takeValue = (arg: string, flag: string, nextIndex: () => string | undefined, hint: string): string => {
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      return arg.slice(eqIndex + 1);
    }
    const next = nextIndex();
    if (next === undefined) {
      throw new CliUsageError(`Option '${flag}' requires an argument.\n${hint}`, 2);
    }
    return next;
  };

  for (let index = 0; index < remaining.length; index += 1) {
    const arg = remaining[index];
    if (arg === undefined) continue;
    const consumeNext = () => {
      index += 1;
      return remaining[index];
    };

    if (arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, 'Usage: xio -p "<prompt>"');
      if (val === "-") {
        promptFromStdin = true;
      } else {
        promptOnce = val;
      }
      continue;
    }
    if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      outputFormat = parseOutputFormat(
        takeValue(arg, "--output-format", consumeNext, 'Expected "text" or "stream-json"'),
        "--output-format",
      );
      continue;
    }
    if (arg === "--goal" || arg.startsWith("--goal=")) {
      const val = takeValue(arg, "--goal", consumeNext, "Option '--goal' requires a non-empty description").trim();
      if (!val) throw new CliUsageError("Option '--goal' requires a non-empty description", 2);
      goal = val;
      continue;
    }
    if (arg === "--deadline" || arg.startsWith("--deadline=")) {
      deadlineMinutes = parsePositiveNumber(
        takeValue(arg, "--deadline", consumeNext, "Usage: --deadline <minutes>"),
        "--deadline",
      );
      continue;
    }
    if (arg === "--max-rounds" || arg.startsWith("--max-rounds=")) {
      maxRounds = parsePositiveInt(
        takeValue(arg, "--max-rounds", consumeNext, "Usage: --max-rounds <n>"),
        "--max-rounds",
      );
      continue;
    }
    if (arg === "--max-cost" || arg.startsWith("--max-cost=")) {
      maxCostUsd = parsePositiveNumber(
        takeValue(arg, "--max-cost", consumeNext, "Usage: --max-cost <usd>"),
        "--max-cost",
      );
      continue;
    }
    if (arg === "-m" || arg === "--model" || arg.startsWith("--model=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -m <provider/model | model>").trim();
      if (!val) throw new CliUsageError("Option '--model' requires a model id", 2);
      model = val;
      continue;
    }
    if (arg === "--provider" || arg.startsWith("--provider=")) {
      const val = takeValue(arg, "--provider", consumeNext, "Usage: --provider <name>").trim();
      if (!val) throw new CliUsageError("Option '--provider' requires a provider name", 2);
      provider = val;
      continue;
    }
    if (
      arg === "--effort"
      || arg.startsWith("--effort=")
      || arg === "--thinking"
      || arg.startsWith("--thinking=")
    ) {
      const flag = arg.startsWith("--thinking") ? "--thinking" : "--effort";
      const val = takeValue(arg, flag, consumeNext, "Usage: --effort <off|low|high|max>");
      const level = parseThinkingLevel(val);
      if (!level) {
        throw new CliUsageError(`${flag} must be off, low, high, or max (got ${val})`, 2);
      }
      thinkingLevel = level;
      continue;
    }
    if (arg === "-C" || arg === "--cd" || arg.startsWith("--cd=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -C <directory>").trim();
      if (!val) throw new CliUsageError("Option '--cd' requires a directory path", 2);
      cwdOverride = val;
      continue;
    }
    if (arg === "-i" || arg === "--image" || arg.startsWith("--image=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -i <image-path>").trim();
      if (!val) throw new CliUsageError("Option '--image' requires a file path", 2);
      images.push(val);
      continue;
    }
    if (arg === "-s" || arg === "--sandbox" || arg.startsWith("--sandbox=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -s <read-only|workspace-write|danger-full-access>");
      const parsedSandbox = parseSandboxMode(val);
      if (!parsedSandbox) {
        throw new CliUsageError(`--sandbox must be read-only, workspace-write, or danger-full-access (got ${val})`, 2);
      }
      sandboxMode = parsedSandbox;
      continue;
    }
    if (arg === "-a" || arg === "--ask-for-approval" || arg.startsWith("--ask-for-approval=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -a <untrusted|on-request|never>");
      const parsedApproval = parseApprovalPolicy(val);
      if (!parsedApproval) {
        throw new CliUsageError(`--ask-for-approval must be untrusted, on-request, or never (got ${val})`, 2);
      }
      approvalPolicy = parsedApproval;
      continue;
    }
    if (arg === "-o" || arg === "--output-last-message" || arg.startsWith("--output-last-message=")) {
      const val = takeValue(arg, arg.split("=")[0]!, consumeNext, "Usage: -o <file>").trim();
      if (!val) throw new CliUsageError("Option '--output-last-message' requires a file path", 2);
      outputLastMessage = val;
      continue;
    }
    if (arg === "--output-schema" || arg.startsWith("--output-schema=")) {
      const val = takeValue(arg, "--output-schema", consumeNext, "Usage: --output-schema <schema.json>").trim();
      if (!val) throw new CliUsageError("Option '--output-schema' requires a JSON schema file path", 2);
      outputSchema = val;
      continue;
    }
    if (arg === "-h" || arg === "--help" || arg === "-v" || arg === "--version") {
      passthrough.push(arg);
      continue;
    }
    if (arg === "-" && options.allowDashPrompt) {
      promptFromStdin = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }

    const closest = findClosestOption(arg, KNOWN_FLAGS);
    const suggestion = closest ? ` Did you mean "${closest}"?` : "";
    throw new CliUsageError(
      `Unknown option / unexpected flag '${arg}'.${suggestion}\nSee 'xio --help' for available options.`,
      2,
    );
  }

  const positionalPrompt = positionals.join(" ").trim();
  if (positionalPrompt.length > 0) {
    if (promptOnce !== undefined || promptFromStdin) {
      throw new CliUsageError(
        `cannot combine a positional prompt with -p/--prompt (got "${positionalPrompt}" and "${promptOnce ?? "-"}")`,
        2,
      );
    }
    if (passthrough.length > 0) {
      throw new CliUsageError(
        `unexpected flag(s) alongside a positional prompt: ${passthrough.join(" ")} (see xio --help)`,
        2,
      );
    }
    promptOnce = positionalPrompt;
  }

  const persistent = persistentFlag || goal !== undefined ? true : undefined;
  return {
    passthrough,
    runtimeExtensionEnabled,
    allowDirty,
    allowHighRisk,
    promptOnce,
    ...(promptFromStdin ? { promptFromStdin: true } : {}),
    outputFormat,
    ...(parsedResume.request ? { resume: parsedResume.request } : {}),
    ...(persistent ? { persistent: true } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(deadlineMinutes !== undefined ? { deadlineMinutes } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(cwdOverride !== undefined ? { cwdOverride } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
    ...(fullAuto ? { fullAuto: true } : {}),
    ...(outputLastMessage !== undefined ? { outputLastMessage } : {}),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
  };
}

function parsePositiveNumber(value: string | undefined, flag: string): number {
  const num = value !== undefined ? Number(value) : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliUsageError(`${flag} must be a positive number (got ${value ?? "missing"})`, 2);
  }
  return num;
}

function parsePositiveInt(value: string | undefined, flag: string): number {
  const num = value !== undefined ? Number(value) : Number.NaN;
  if (!Number.isInteger(num) || num < 1) {
    throw new CliUsageError(`${flag} must be a positive integer (got ${value ?? "missing"})`, 2);
  }
  return num;
}

function parseOutputFormat(value: string | undefined, flag: string): OutputFormat {
  if (value === "text" || value === "stream-json") {
    return value;
  }
  throw new CliUsageError(`${flag} must be "text" or "stream-json" (got ${value ?? "missing"})`, 2);
}

/**
 * Prefer Ink for interactive sessions on a TTY.
 * Force Ink when measuring boot (`XIO_PERF_BOOT_EXIT` / `XIO_FORCE_INK`) so
 * headless benches still exercise the interactive boot shell path.
 */
export function shouldUseInk(
  args: Pick<XioArgs, "promptOnce" | "promptFromStdin" | "subcommand">,
  streams: Readonly<{ stdinIsTTY?: boolean; stdoutIsTTY?: boolean }> = {
    stdinIsTTY: process.stdin.isTTY,
    stdoutIsTTY: process.stdout.isTTY,
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    args.promptOnce !== undefined
    || args.promptFromStdin === true
    || args.subcommand === "exec"
    || args.subcommand === "review"
  ) {
    return false;
  }
  if (env.XIO_PERF_BOOT_EXIT === "1" || env.XIO_FORCE_INK === "1") {
    return true;
  }
  return streams.stdinIsTTY === true && streams.stdoutIsTTY === true;
}
