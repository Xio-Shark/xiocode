/**
 * Bridge to `@xioflow/kernel` Kernel ABI v1 OS medium capabilities:
 * - Confinement driver probing & selection within the <=15 root symbol surface
 * - Native `xio-reaper/1` protocol & VFS tracing introspection
 * - Workspace-scoped UDS Micro-Arbiter (`xio-arbiter/1`) inspection & connection
 * - Bounded in-process `KernelMedium` opening with journal compaction & memory limits
 *
 * Imports `@xioflow/kernel` (`node:sqlite`); load dynamically from cold-boot paths.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  connectWorkspace,
  KernelMedium,
  LandlockConfinementDriver,
  ReaperPlatformDriver,
  WorkspaceArbiterClient,
  type ArbiterManifest,
  type AwaitSyscallRequest,
  type AwaitSyscallResult,
  type ConnectWorkspaceOptions,
  type ExecSyscallRequest,
  type ExecSyscallResult,
  type JournalCompactionOptions,
  type JournalCompactionResult,
  type KernelCompactionPolicy,
  type KernelMediumOptions,
  type KernelMemoryBounds,
  type KernelPruneOptions,
  type KernelPruneResult,
  type OsMedium,
  type VfsTxSyscallRequest,
  type VfsTxSyscallResult,
} from "@xioflow/kernel";

export type {
  AwaitSyscallRequest,
  AwaitSyscallResult,
  ExecSyscallRequest,
  ExecSyscallResult,
  JournalCompactionOptions,
  JournalCompactionResult,
  KernelCompactionPolicy,
  KernelMediumOptions,
  KernelMemoryBounds,
  KernelPruneOptions,
  KernelPruneResult,
  OsMedium,
  VfsTxSyscallRequest,
  VfsTxSyscallResult,
};

export type ConfinementDriverName = "sandbox-exec" | "landlock" | "bubblewrap" | "srt";

export type ReaperProtocolSummary = Readonly<{
  available: boolean;
  protocol?: string;
  platform?: "linux" | "darwin";
  treeScope?: "subreaper_tree" | "tracked_tree";
  landlockAbi?: number;
  features?: readonly string[];
  vfsTracing: boolean;
}>;

export type WorkspaceArbiterStatus = Readonly<
  | {
    state: "inactive";
    workspaceRoot: string;
    domainPath: string;
  }
  | {
    state: "stale";
    workspaceRoot: string;
    domainPath: string;
    pid: number;
    socketPath: string;
  }
  | {
    state: "live";
    workspaceRoot: string;
    domainPath: string;
    pid: number;
    socketPath: string;
    activeClients: number;
    epoch: number;
    startedAt: string;
  }
>;

let cachedReaperProtocol: Promise<ReaperProtocolSummary> | undefined;

function hasExecutableOnPath(binary: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathVar = env.PATH ?? "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, binary), fs.constants.X_OK);
      return true;
    } catch {
      // continue scanning PATH
    }
  }
  return false;
}

export function isSandboxExecAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    fs.accessSync("/usr/bin/sandbox-exec", fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes asynchronous kernel confinement prerequisites (Linux Landlock ABI via
 * native reaper helper) and returns all confinement drivers available on this host.
 */
export async function probePlatformConfinement(
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly ConfinementDriverName[]> {
  if (process.platform === "linux") {
    try {
      await LandlockConfinementDriver.probe();
    } catch {
      // Non-fatal: falls back to bubblewrap / srt check below.
    }
  }
  return detectAvailableConfinementDriverNames(env);
}

/**
 * Synchronous check of available confinement drivers in priority order matching
 * `@xioflow/kernel` `ProcessSupervisor`:
 *   sandbox-exec (macOS) → landlock (Linux >= 5.13) → bubblewrap → srt.
 */
export function detectAvailableConfinementDriverNames(
  env: NodeJS.ProcessEnv = process.env,
): readonly ConfinementDriverName[] {
  const found: ConfinementDriverName[] = [];
  if (isSandboxExecAvailable()) {
    found.push("sandbox-exec");
  }
  if (process.platform === "linux" && LandlockConfinementDriver.isAvailable()) {
    found.push("landlock");
  }
  if (process.platform === "linux" && hasExecutableOnPath("bwrap", env)) {
    found.push("bubblewrap");
  }
  if ((process.platform === "linux" || process.platform === "darwin") && hasExecutableOnPath("srt", env)) {
    found.push("srt");
  }
  return found;
}

export function selectPreferredConfinementDriver(
  env: NodeJS.ProcessEnv = process.env,
): ConfinementDriverName | undefined {
  return detectAvailableConfinementDriverNames(env)[0];
}

export function probeReaperProtocol(): Promise<ReaperProtocolSummary> {
  if (!cachedReaperProtocol) {
    cachedReaperProtocol = (async (): Promise<ReaperProtocolSummary> => {
      if (!ReaperPlatformDriver.isAvailable()) {
        return { available: false, vfsTracing: false };
      }
      try {
        const driver = new ReaperPlatformDriver();
        const info = await driver.getProtocolInfo();
        return {
          available: true,
          protocol: info.protocol,
          platform: info.platform,
          treeScope: info.treeScope,
          landlockAbi: info.landlockAbi,
          features: info.features,
          vfsTracing: Boolean(driver.capabilities.vfsTracing),
        };
      } catch {
        return { available: true, vfsTracing: false };
      }
    })();
  }
  return cachedReaperProtocol;
}

export function resolveSharedWorkspaceDomainPath(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  const hash = crypto.createHash("sha256").update(realRoot).digest("hex").slice(0, 16);
  const home = env.XIOFLOW_RUNTIME_HOME || path.join(env.HOME || os.homedir() || "/tmp", ".xioflow");
  return path.join(home, "domains", hash);
}

function readManifestIfValid(domainPath: string): ArbiterManifest | undefined {
  const manifestFile = path.join(domainPath, "arbiter.json");
  try {
    const st = fs.lstatSync(manifestFile);
    if (!st.isFile()) return undefined;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Partial<ArbiterManifest>;
    if (
      parsed.protocol !== "xio-arbiter/1"
      || typeof parsed.pid !== "number"
      || typeof parsed.socketPath !== "string"
      || typeof parsed.sessionKey !== "string"
      || typeof parsed.capabilityId !== "string"
      || typeof parsed.epoch !== "number"
      || typeof parsed.workspaceRoot !== "string"
      || typeof parsed.domainPath !== "string"
      || typeof parsed.startedAt !== "string"
    ) {
      return undefined;
    }
    return parsed as ArbiterManifest;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Non-intrusive probe of the workspace UDS Micro-Arbiter (`xio-arbiter/1`).
 * Never spawns a daemon if none is running.
 */
export async function inspectWorkspaceArbiter(
  workspaceRoot: string,
  options: Readonly<{ domainPath?: string; env?: NodeJS.ProcessEnv }> = {},
): Promise<WorkspaceArbiterStatus> {
  const realRoot = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : path.resolve(workspaceRoot);
  const domainPath = options.domainPath ?? resolveSharedWorkspaceDomainPath(realRoot, options.env);
  const manifest = readManifestIfValid(domainPath);
  if (!manifest) {
    return { state: "inactive", workspaceRoot: realRoot, domainPath };
  }
  if (!isPidAlive(manifest.pid)) {
    return {
      state: "stale",
      workspaceRoot: realRoot,
      domainPath,
      pid: manifest.pid,
      socketPath: manifest.socketPath,
    };
  }
  const probeClient = new WorkspaceArbiterClient(manifest, `probe-${process.pid}`);
  try {
    const pong = await probeClient.ping();
    if (!pong.ok) {
      return {
        state: "stale",
        workspaceRoot: realRoot,
        domainPath,
        pid: manifest.pid,
        socketPath: manifest.socketPath,
      };
    }
    return {
      state: "live",
      workspaceRoot: realRoot,
      domainPath,
      pid: pong.pid,
      socketPath: manifest.socketPath,
      activeClients: pong.activeClients,
      epoch: pong.epoch,
      startedAt: manifest.startedAt,
    };
  } catch {
    return {
      state: "stale",
      workspaceRoot: realRoot,
      domainPath,
      pid: manifest.pid,
      socketPath: manifest.socketPath,
    };
  }
}

/**
 * Connects to (or spawns on demand) the workspace-scoped UDS Micro-Arbiter.
 */
export async function connectWorkspaceMedium(
  workspaceRoot: string,
  options?: ConnectWorkspaceOptions,
): Promise<OsMedium> {
  return connectWorkspace(workspaceRoot, options);
}

/**
 * Opens an in-process `KernelMedium` directly (supporting Kernel ABI v1
 * `exec`, `await`, `vfs_tx` CAS writeback, `blob`, `observe`, `adjudicate`,
 * plus configurable `compaction` and `limits` memory bounds).
 */
export async function openWorkspaceMedium(
  workspaceRoot: string,
  options?: Omit<KernelMediumOptions, "workspaceRoot">,
): Promise<KernelMedium> {
  return KernelMedium.open(workspaceRoot, options);
}
