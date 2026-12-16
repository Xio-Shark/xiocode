import fs from "node:fs";
import path from "node:path";
import type { BackgroundJobs } from "../process/background-jobs.ts";
import type { KernelSession } from "../process/index.ts";
import type { GoalWaitRequest, GoalWaitResult } from "./types.ts";

const MAX_WAIT_MS = 60 * 60 * 1000;
const DEFAULT_WATCH_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 100;

export type ExecuteGoalWaitOptions = Readonly<{
  workspaceRoot: string;
  kernelSession?: KernelSession;
  backgroundJobs?: BackgroundJobs;
  preventIdleSleep?: boolean;
}>;

function clampWaitMs(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(MAX_WAIT_MS, Math.round(raw)));
}

function resolveInsideWorkspace(workspaceRoot: string, targetPath: string): string {
  const root = path.resolve(workspaceRoot);
  const abs = path.resolve(root, targetPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`sleep_wait file path escapes workspace: ${targetPath}`);
  }
  return abs;
}

function fileFingerprint(absPath: string): string {
  try {
    const st = fs.statSync(absPath);
    return `present:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

export async function executeGoalWait(
  req: GoalWaitRequest,
  options: ExecuteGoalWaitOptions,
): Promise<GoalWaitResult> {
  const releaseSleepGuard = options.preventIdleSleep === false
    ? () => {}
    : (options.kernelSession?.acquireIdleSleepGuard(`sleep_wait:${req.kind}`) ?? (() => {}));
  const startMs = Date.now();
  try {
    if (req.signal?.aborted) {
      return {
        status: "cancelled",
        kind: req.kind,
        durationMs: 0,
        detail: "Wait cancelled by abort signal",
      };
    }

    if (req.kind === "timer") {
      const durationMs = clampWaitMs(req.durationMs ?? req.timeoutMs, 1000);
      const outcome = await abortableSleep(durationMs, req.signal);
      return {
        status: outcome === "aborted" ? "cancelled" : "satisfied",
        kind: "timer",
        durationMs: Date.now() - startMs,
        detail: outcome === "aborted"
          ? "Timer wait cancelled"
          : `Slept for ${durationMs}ms${req.reason ? ` (${req.reason})` : ""}`,
      };
    }

    if (req.kind === "job") {
      const jobId = req.jobId?.trim();
      if (!jobId) {
        throw new Error("sleep_wait kind=\"job\" requires jobId");
      }
      const timeoutMs = clampWaitMs(req.timeoutMs ?? req.durationMs, DEFAULT_WATCH_TIMEOUT_MS);
      const deadline = startMs + timeoutMs;
      while (true) {
        if (req.signal?.aborted) {
          return {
            status: "cancelled",
            kind: "job",
            durationMs: Date.now() - startMs,
            detail: `Cancelled waiting for job ${jobId}`,
          };
        }
        const job = options.backgroundJobs?.get(jobId);
        if (!job) {
          return {
            status: "satisfied",
            kind: "job",
            durationMs: Date.now() - startMs,
            detail: `Job ${jobId} not found in running registry (may have already exited or never started)`,
          };
        }
        if (job.state !== "running") {
          return {
            status: "satisfied",
            kind: "job",
            durationMs: Date.now() - startMs,
            detail: `Job ${jobId} finished with state=${job.state} exitCode=${String(job.exit?.code ?? "null")}`,
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            status: "timeout",
            kind: "job",
            durationMs: Date.now() - startMs,
            detail: `Timed out after ${timeoutMs}ms waiting for job ${jobId}`,
          };
        }
        const step = await abortableSleep(Math.min(POLL_INTERVAL_MS, remaining), req.signal);
        if (step === "aborted") {
          return {
            status: "cancelled",
            kind: "job",
            durationMs: Date.now() - startMs,
            detail: `Cancelled waiting for job ${jobId}`,
          };
        }
      }
    }

    // kind === "file"
    const filePath = req.filePath?.trim();
    if (!filePath) {
      throw new Error("sleep_wait kind=\"file\" requires filePath");
    }
    const absPath = resolveInsideWorkspace(options.workspaceRoot, filePath);
    const baseline = fileFingerprint(absPath);
    const timeoutMs = clampWaitMs(req.timeoutMs ?? req.durationMs, DEFAULT_WATCH_TIMEOUT_MS);
    const deadline = startMs + timeoutMs;

    while (true) {
      if (req.signal?.aborted) {
        return {
          status: "cancelled",
          kind: "file",
          durationMs: Date.now() - startMs,
          detail: `Cancelled watching ${filePath}`,
        };
      }
      if (fileFingerprint(absPath) !== baseline) {
        return {
          status: "satisfied",
          kind: "file",
          durationMs: Date.now() - startMs,
          detail: `Observed file change at ${filePath}`,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          status: "timeout",
          kind: "file",
          durationMs: Date.now() - startMs,
          detail: `Timed out after ${timeoutMs}ms waiting for change at ${filePath}`,
        };
      }
      const step = await abortableSleep(Math.min(POLL_INTERVAL_MS, remaining), req.signal);
      if (step === "aborted") {
        return {
          status: "cancelled",
          kind: "file",
          durationMs: Date.now() - startMs,
          detail: `Cancelled watching ${filePath}`,
        };
      }
    }
  } finally {
    releaseSleepGuard();
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<"elapsed" | "aborted"> {
  if (signal?.aborted) return Promise.resolve("aborted");
  if (ms <= 0) return Promise.resolve("elapsed");
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "elapsed" | "aborted") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish("aborted");
    const timer = setTimeout(() => finish("elapsed"), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) finish("aborted");
  });
}
