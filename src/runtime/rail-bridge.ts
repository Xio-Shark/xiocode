import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SegmentResult } from "./agent-loop-types.ts";
import type { ExtensionHost } from "./extension-host.ts";
import type { ImmunityRule } from "./immunity/types.ts";
import type { SessionUiSink } from "./session-ui.ts";
import type { DoneContract } from "./verify/done-contract.ts";

const RAIL_TIMEOUT_MS = 5_000;
const RAIL_MAX_BUFFER_BYTES = 1024 * 1024;
const CONTEXT_MARKER = "<!-- rail:context -->";

const SAFE_PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "RAIL_HOME",
  "RAIL_BIN",
  "RAIL_OFF",
] as const;

const ALLOWED_RAIL_SUBCOMMANDS = new Set([
  "status",
  "policy",
  "verify",
  "pause",
  "resume",
  "ls",
  "stats",
  "memory",
  "lesson",
]);

export type RailTaskPolicy = Readonly<{
  id: string;
  title: string;
  status: string;
  allow_paths?: readonly string[];
  deny_paths?: readonly string[];
  checks?: readonly string[];
  verified_tree?: string;
  verified_fresh: boolean;
  has_checkpoint: boolean;
  checkpoint_fresh: boolean;
}>;

export type RailCommitConfig = Readonly<{
  enabled?: boolean;
  style?: string;
  pattern?: string;
  scopes?: readonly string[];
  max_subject_length?: number;
  language?: string;
  forbidden_words?: readonly string[];
}>;

export type RailPolicy = Readonly<{
  root: string;
  onboarded: boolean;
  paused: boolean;
  auto_gate_file_threshold: number;
  protected_paths?: readonly string[];
  default_checks?: readonly string[];
  effective_checks?: readonly string[];
  commit: RailCommitConfig;
  workspace_fingerprint: string;
  is_git: boolean;
  dirty_files?: readonly string[];
  active_tasks?: readonly RailTaskPolicy[];
}>;

export type RailInstallation = Readonly<{
  bin: string;
  root: string;
}>;

export type RailPreToolOutcome =
  | Readonly<{ block: true; reason: string }>
  | Readonly<{ block: false; additionalContext?: string }>;

export type RailBridge = Readonly<{
  installation: RailInstallation;
  fetchPolicy: () => Promise<RailPolicy>;
  fetchContext: () => Promise<string>;
  resolveDoneContract: (progress: SegmentResult) => Promise<DoneContract | undefined>;
  recordImmunityLesson: (rule: ImmunityRule) => Promise<void>;
}>;

export type RegisterRailBridgeOptions = Readonly<{
  host: ExtensionHost;
  workspaceRoot: string;
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  childEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  sink?: SessionUiSink;
  railBin?: string;
}>;

/** Walk upward from startDir looking for a directory containing `.rail/config.json`. */
export function findRailRoot(startDir: string): string | undefined {
  let cur = path.resolve(startDir);
  for (;;) {
    if (isRegularFile(path.join(cur, ".rail", "config.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return undefined;
    }
    cur = parent;
  }
}

/** Resolve an executable `rail` binary from env override, PATH, or `~/.local/bin/rail`. */
export function resolveRailBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string | undefined {
  if (env.RAIL_OFF === "1") {
    return undefined;
  }
  const candidates: string[] = [];
  if (env.RAIL_BIN) {
    candidates.push(env.RAIL_BIN);
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, "rail"));
    }
  }
  candidates.push(path.join(homeDir, ".local", "bin", "rail"));

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Detect both `.rail/config.json` in workspaceRoot and an enabled `rail` executable. */
export function detectRail(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): RailInstallation | undefined {
  if (env.RAIL_OFF === "1") {
    return undefined;
  }
  const root = findRailRoot(workspaceRoot);
  if (!root) {
    return undefined;
  }
  const bin = resolveRailBinary(env, homeDir);
  if (!bin) {
    return undefined;
  }
  return { bin, root };
}

/** Fetch structured repository governance policy via `rail policy --json`. */
export async function fetchRailPolicy(
  inst: RailInstallation,
  env: NodeJS.ProcessEnv = process.env,
  childEnv?: NodeJS.ProcessEnv,
): Promise<RailPolicy> {
  const res = await execRail(inst.bin, ["policy", "--json"], {
    cwd: inst.root,
    env: buildRailEnv(childEnv, env),
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `rail policy failed (exit ${res.exitCode})`);
  }
  return JSON.parse(res.stdout) as RailPolicy;
}

/** Fetch startup context markdown via `rail context`. */
export async function fetchRailContext(
  inst: RailInstallation,
  env: NodeJS.ProcessEnv = process.env,
  childEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  const res = await execRail(inst.bin, ["context"], {
    cwd: inst.root,
    env: buildRailEnv(childEnv, env),
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `rail context failed (exit ${res.exitCode})`);
  }
  return res.stdout.trim();
}

/** Evaluate `rail hook pre-tool --format claude` for write/edit tool invocations. */
export async function runRailPreToolHook(
  inst: RailInstallation,
  input: Readonly<{
    sessionId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
  }>,
  env: NodeJS.ProcessEnv = process.env,
  childEnv?: NodeJS.ProcessEnv,
): Promise<RailPreToolOutcome> {
  const res = await execRail(inst.bin, ["hook", "pre-tool", "--format", "claude"], {
    cwd: inst.root,
    env: buildRailEnv(childEnv, env),
    stdin: JSON.stringify({
      session_id: input.sessionId,
      cwd: inst.root,
      tool_name: input.toolName,
      tool_input: input.toolInput,
    }),
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `rail hook pre-tool failed (exit ${res.exitCode})`);
  }
  const trimmed = res.stdout.trim();
  if (!trimmed) {
    return { block: false };
  }
  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  const hookOut = asRecord(parsed.hookSpecificOutput);
  if (hookOut?.permissionDecision === "deny") {
    const reason = typeof hookOut.permissionDecisionReason === "string" && hookOut.permissionDecisionReason.length > 0
      ? hookOut.permissionDecisionReason
      : "rail pre-tool denied";
    return { block: true, reason };
  }
  const additionalContext = typeof hookOut?.additionalContext === "string" && hookOut.additionalContext.trim().length > 0
    ? hookOut.additionalContext.trim()
    : undefined;
  return { block: false, ...(additionalContext ? { additionalContext } : {}) };
}

/** Mirror a distilled ImmunityRule into `.rail/archive/lessons.jsonl` via `rail lesson add`. */
export async function recordRailImmunityLesson(
  inst: RailInstallation,
  rule: ImmunityRule,
  env: NodeJS.ProcessEnv = process.env,
  childEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const summary = `[xiocode:${rule.trigger}] ${rule.lesson.replace(/\r?\n+/g, " ").trim()}`;
  const args = ["lesson", "add", "--task", "xiocode"];
  const seenGlobs = new Set<string>();
  for (const file of rule.affectedFiles ?? []) {
    const resolved = path.isAbsolute(file) ? file : path.resolve(inst.root, file);
    const rel = path.relative(inst.root, resolved);
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      continue;
    }
    const posixRel = rel.split(path.sep).join("/");
    if (!seenGlobs.has(posixRel)) {
      seenGlobs.add(posixRel);
      args.push("--glob", posixRel);
    }
  }
  args.push("--", summary);

  const res = await execRail(inst.bin, args, {
    cwd: inst.root,
    env: buildRailEnv(childEnv, env),
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `rail lesson add failed (exit ${res.exitCode})`);
  }
}

/**
 * Derive a dynamic DoneContract from `.rail` policy after mutating turns so `xiocode`
 * executes checks through `@xioflow/kernel` (`trackReads` + `XIOCODE_EVIDENCE`).
 */
export async function resolveRailDoneContract(
  inst: RailInstallation,
  progress: SegmentResult,
  env: NodeJS.ProcessEnv = process.env,
  childEnv?: NodeJS.ProcessEnv,
): Promise<DoneContract | undefined> {
  const hasMutation = progress.toolResults.some(
    (item) => !item.isError && (item.toolName === "write" || item.toolName === "edit" || item.toolName === "parallel_edit"),
  );
  if (!hasMutation) {
    return undefined;
  }

  const policy = await fetchRailPolicy(inst, env, childEnv);
  if (policy.paused || !policy.active_tasks?.length || !policy.effective_checks?.length) {
    return undefined;
  }
  if (policy.active_tasks.every((task) => task.verified_fresh)) {
    return undefined;
  }

  return {
    requireAllPass: true,
    commands: policy.effective_checks.map((cmd) => ({
      name: `rail:${cmd}`,
      argv: ["/bin/sh", "-c", cmd],
      cwd: inst.root,
    })),
  };
}

/**
 * Attach rail lifecycle integration (context injection, PreToolUse guard & recall,
 * dynamic verification bridge, lesson syncing, and `/rail` command) onto an ExtensionHost.
 */
export function registerRailBridge(options: RegisterRailBridgeOptions): RailBridge | undefined {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  let installation: RailInstallation | undefined;
  if (options.railBin) {
    const root = env.RAIL_OFF === "1" ? undefined : findRailRoot(options.workspaceRoot);
    if (root && isExecutableFile(options.railBin)) {
      installation = { bin: options.railBin, root };
    }
  } else {
    installation = detectRail(options.workspaceRoot, env, homeDir);
  }
  if (!installation) {
    return undefined;
  }

  const inst = installation;
  const pendingRecall = new Map<string, string>();
  const notifyWarning = (message: string): void => {
    options.sink?.notify?.(message, "warning");
  };
  const refreshStatus = (policy: RailPolicy): void => {
    options.sink?.setStatus?.("rail", formatRailStatusBadge(policy));
  };

  options.host.on("before_agent_start", async (payload, eventCtx) => {
    let policy: RailPolicy;
    let context: string;
    try {
      [policy, context] = await Promise.all([
        fetchRailPolicy(inst, env, options.childEnv),
        fetchRailContext(inst, env, options.childEnv),
      ]);
    } catch (error) {
      notifyWarning(`[rail] context load failed: ${errorMessage(error)}`);
      return undefined;
    }

    refreshStatus(policy);
    if (policy.paused || context.length === 0) {
      return undefined;
    }

    const event = asRecord(payload);
    const fromCtx = eventCtx?.getSystemPrompt?.();
    const base = fromCtx && fromCtx.length > 0
      ? fromCtx
      : (typeof event?.systemPrompt === "string" ? event.systemPrompt : "");
    if (base.includes(CONTEXT_MARKER)) {
      return undefined;
    }

    const systemPrompt = [base, `${CONTEXT_MARKER}\n${context}`]
      .filter((part) => part.length > 0)
      .join("\n\n");
    return { systemPrompt };
  });

  options.host.on("tool_call", async (payload) => {
    const record = asRecord(payload);
    const call = asRecord(record?.call);
    const toolName = typeof record?.toolName === "string"
      ? record.toolName
      : (typeof call?.name === "string" ? call.name : "");
    if (toolName !== "write" && toolName !== "edit") {
      return undefined;
    }

    const toolCallId = typeof record?.toolCallId === "string"
      ? record.toolCallId
      : (typeof call?.id === "string" ? call.id : undefined);
    const toolInput = asRecord(record?.input) ?? asRecord(call?.args) ?? {};

    try {
      const outcome = await runRailPreToolHook(
        inst,
        { sessionId: options.sessionId, toolName, toolInput },
        env,
        options.childEnv,
      );
      if (outcome.block) {
        return { block: true, reason: outcome.reason };
      }
      if (outcome.additionalContext && toolCallId) {
        pendingRecall.set(toolCallId, outcome.additionalContext);
      }
    } catch (error) {
      notifyWarning(`[rail] pre-tool check failed (continuing): ${errorMessage(error)}`);
    }
    return undefined;
  });

  options.host.on("tool_result", (payload) => {
    const record = asRecord(payload);
    const call = asRecord(record?.call);
    const toolCallId = typeof call?.id === "string" ? call.id : undefined;
    if (!toolCallId) {
      return undefined;
    }
    const recalled = pendingRecall.get(toolCallId);
    pendingRecall.delete(toolCallId);
    if (!recalled) {
      return undefined;
    }
    const result = asRecord(record?.result);
    if (!result || result.isError === true || !Array.isArray(result.content)) {
      return undefined;
    }
    return {
      content: [...result.content, { type: "text" as const, text: `\n\n${recalled}` }],
    };
  });

  options.host.on("agent_end", () => {
    pendingRecall.clear();
  });

  options.host.registerCommand("rail", {
    description: "Inspect or control rail workflow state (/rail [status|policy|verify|pause|resume|ls|stats|memory|lesson]).",
    group: "diagnostics",
    weight: 65,
    handler: async (args) => {
      const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0] ?? "status";
      if (!ALLOWED_RAIL_SUBCOMMANDS.has(sub)) {
        return "usage: /rail <status|policy|verify|pause|resume|ls|stats|memory|lesson> [args...]";
      }
      const cmdArgs = [sub, ...tokens.slice(1)];
      if (sub === "policy" && !cmdArgs.includes("--json")) {
        cmdArgs.push("--json");
      }

      const res = await execRail(inst.bin, cmdArgs, {
        cwd: inst.root,
        env: buildRailEnv(options.childEnv, env),
      });
      if (sub === "pause" || sub === "resume") {
        try {
          const policy = await fetchRailPolicy(inst, env, options.childEnv);
          refreshStatus(policy);
        } catch (error) {
          notifyWarning(`[rail] status refresh failed: ${errorMessage(error)}`);
        }
      }
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
      if (res.exitCode !== 0) {
        return combined || `rail ${sub} exited with code ${res.exitCode}`;
      }
      return combined || `rail ${sub}: ok`;
    },
  });

  return {
    installation: inst,
    fetchPolicy: () => fetchRailPolicy(inst, env, options.childEnv),
    fetchContext: () => fetchRailContext(inst, env, options.childEnv),
    resolveDoneContract: (progress) => resolveRailDoneContract(inst, progress, env, options.childEnv),
    recordImmunityLesson: (rule) => recordRailImmunityLesson(inst, rule, env, options.childEnv),
  };
}

function formatRailStatusBadge(policy: RailPolicy): string {
  if (policy.paused) return "rail:paused";
  if (!policy.onboarded) return "rail:onboard";
  const firstTask = policy.active_tasks?.[0];
  if (firstTask) return `rail:${firstTask.id}`;
  return "rail:idle";
}

function buildRailEnv(
  childEnv?: NodeJS.ProcessEnv,
  env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = childEnv ? { ...childEnv } : {};
  const source = env ?? process.env;
  for (const key of SAFE_PASSTHROUGH_ENV) {
    if (out[key] === undefined && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  for (const key of ["RAIL_HOME", "RAIL_BIN", "RAIL_OFF", "PATH", "HOME"] as const) {
    if (env?.[key] !== undefined) {
      out[key] = env[key];
    }
  }
  return out;
}

type ExecResult = Readonly<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

async function execRail(
  bin: string,
  args: readonly string[],
  options: Readonly<{
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs?: number;
  }>,
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? RAIL_TIMEOUT_MS;
  return await new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(bin, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    const finish = (err?: Error, exitCode?: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
        return;
      }
      resolve({
        exitCode: exitCode ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= RAIL_MAX_BUFFER_BYTES) return;
      const slice = chunk.subarray(0, RAIL_MAX_BUFFER_BYTES - stdoutBytes);
      stdoutBytes += slice.length;
      stdoutChunks.push(slice);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= RAIL_MAX_BUFFER_BYTES) return;
      const slice = chunk.subarray(0, RAIL_MAX_BUFFER_BYTES - stderrBytes);
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on("error", (error) => {
      finish(error);
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        finish(new Error(`rail ${args[0] ?? ""} timed out after ${timeoutMs}ms`));
        return;
      }
      finish(undefined, code ?? (signal ? 1 : 0));
    });

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
