import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DomainLockedError,
  ExecutionDomain,
  KernelMedium,
  type JournalCompactionResult,
  type KernelPruneOptions,
  type WorkspaceArbiterClient,
} from "@xioflow/kernel";

import {
  connectWorkspaceMedium,
  detectAvailableConfinementDriverNames,
  inspectWorkspaceArbiter,
  probePlatformConfinement,
  probeReaperProtocol,
  resolveSharedWorkspaceDomainPath,
} from "../runtime/process/kernel-medium-bridge.ts";
import { kernelDomainRoot } from "../runtime/process/kernel-process.ts";
import { pruneDomainStorage } from "../runtime/process/kernel-session.ts";
import { createCliStyle, shouldStyleCli, type CliStyle } from "./cli-style.ts";

export type KernelCliOptions = Readonly<{
  write?: (chunk: string) => void;
  writeErr?: (chunk: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}>;

type Verdict = "confirmed_stopped" | "abandon_with_residuals";

export async function runKernelCli(
  args: readonly string[],
  options: KernelCliOptions = {},
): Promise<number> {
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.writeErr ?? ((chunk: string) => process.stderr.write(chunk));
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const s = createCliStyle({
    enabled: shouldStyleCli({ env, hasCustomWriter: options.write !== undefined || options.writeErr !== undefined }),
    env,
  });

  const subCommand = args[0];

  if (!subCommand || args.includes("--help") || args.includes("-h") || subCommand === "help") {
    write(kernelHelp(env, s));
    return 0;
  }

  if (subCommand === "adjudicate") {
    return handleAdjudicate(args.slice(1), env, write, writeErr, s);
  }
  if (subCommand === "status") {
    return handleStatus(args.slice(1), env, write, s);
  }
  if (subCommand === "arbiter") {
    return handleArbiter(args.slice(1), cwd, env, write, writeErr, s);
  }
  if (subCommand === "prune") {
    return handlePrune(args.slice(1), cwd, env, write, writeErr, s);
  }

  writeErr(`Unknown kernel subcommand: "${subCommand}"\n\n${kernelHelp(env, s)}`);
  return 1;
}

async function handleAdjudicate(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  write: (chunk: string) => void,
  writeErr: (chunk: string) => void,
  s: CliStyle,
): Promise<number> {
  const parsed = parseAdjudicateArgs(args);
  if (!parsed.opId) {
    writeErr("Error: Missing required <opId> for adjudication.\n\nUsage: xio kernel adjudicate <opId> [--domain <path>] [--verdict <confirmed_stopped|abandon_with_residuals>] [--note <note>]\n");
    return 1;
  }

  const domainPath = parsed.domainPath ?? findDomainForOperation(parsed.opId, env);
  if (!domainPath) {
    writeErr(
      `Error: no execution domain under ${kernelDomainRoot(env)} contains operation "${parsed.opId}". `
        + "Pass --domain <path> (the path is printed next to the operation id).\n",
    );
    return 1;
  }

  const opDomainId = readOperationDomainId(path.join(domainPath, "domain.db"), parsed.opId);
  if (!opDomainId) {
    writeErr(`Error: operation "${parsed.opId}" is not recorded in ${domainPath}.\n`);
    return 1;
  }

  const actor = actorName(env);
  const verdict = parsed.verdict ?? "confirmed_stopped";
  let domain: ExecutionDomain | undefined;
  try {
    domain = ExecutionDomain.acquire(domainPath, opDomainId);
    const record = await domain.adjudicate(parsed.opId, verdict, actor, parsed.note);

    write(`${s.success("✔ Adjudication recorded")}\n`);
    write(`  ${s.muted("Operation ID:".padEnd(20))}${record.operationId}\n`);
    write(`  ${s.muted("Verdict:".padEnd(20))}${record.verdict}\n`);
    write(`  ${s.muted("Actor:".padEnd(20))}${record.actor}\n`);
    write(`  ${s.muted("Decided At:".padEnd(20))}${record.decidedAt}\n`);
    if (record.residualPids && record.residualPids.length > 0) {
      write(`  ${s.muted("Residual PIDs:".padEnd(20))}${record.residualPids.join(", ")}\n`);
    }
    if (record.note) {
      write(`  ${s.muted("Note:".padEnd(20))}${record.note}\n`);
    }
    return 0;
  } catch (err) {
    if (err instanceof DomainLockedError) {
      writeErr(
        `${s.danger(`✖ The domain is owned by a running XioCode session (pid ${err.ownerPid}).`)}\n`
          + `  Adjudicate from inside that session: /kernel adjudicate ${parsed.opId}\n`,
      );
      return 1;
    }
    writeErr(`${s.danger("✖ Adjudication failed:")} ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    domain?.close();
  }
}

type DomainSummary = Readonly<{
  domainPath: string;
  owner: "none" | "live" | "crashed";
  ownerPid?: number;
  unfinished: number;
  indeterminate: readonly Readonly<{ id: string; name: string }>[];
}>;

/** `xio kernel status [--all]`: domains that need attention (or all of them). */
function handleStatus(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  write: (chunk: string) => void,
  s: CliStyle,
): number {
  const root = kernelDomainRoot(env);
  const all = args.includes("--all");
  const summaries = listDomains(root).map(summarizeDomain);
  const shown = all
    ? summaries
    : summaries.filter((entry) => entry.owner === "crashed" || entry.unfinished > 0 || entry.indeterminate.length > 0);
  write(`${s.brand(`kernel domains: ${root}`)} ${s.muted(`(${summaries.length} total)`)}\n`);
  if (shown.length === 0) {
    write(
      all
        ? `  ${s.muted("(none)")}\n`
        : `  ${s.success("✔")} nothing needs attention — no crashed owners, unfinished or indeterminate operations\n`,
    );
    return 0;
  }
  for (const summary of shown) {
    const owner = summary.owner === "live"
      ? s.accent(`live session pid ${summary.ownerPid}`)
      : summary.owner === "crashed"
        ? s.warn(`crashed owner pid ${summary.ownerPid} (recovered on next launch in this workspace)`)
        : s.muted("closed");
    write(
      `\n  ${s.bold(path.basename(summary.domainPath))}\n`
        + `    owner: ${owner}\n`
        + `    unfinished operations: ${summary.unfinished}\n`,
    );
    for (const op of summary.indeterminate) {
      const how = summary.owner === "live"
        ? `/kernel adjudicate ${op.id}  (in that session)`
        : `xio kernel adjudicate ${op.id} --domain ${summary.domainPath}`;
      write(`    ${s.warn("indeterminate:")} ${op.id} (${op.name}) → ${how}\n`);
    }
  }
  return 0;
}

/** `xio kernel arbiter [--workspace <dir>] [--domain <path>] [--ensure] [--shutdown]`. */
async function handleArbiter(
  args: readonly string[],
  defaultCwd: string,
  env: NodeJS.ProcessEnv,
  write: (chunk: string) => void,
  writeErr: (chunk: string) => void,
  s: CliStyle,
): Promise<number> {
  let workspace = defaultCwd;
  let explicitDomain: string | undefined;
  let ensure = false;
  let shutdown = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace" && i + 1 < args.length) {
      workspace = path.resolve(args[++i]!);
    } else if (arg === "--domain" && i + 1 < args.length) {
      explicitDomain = path.resolve(args[++i]!);
    } else if (arg === "--ensure") {
      ensure = true;
    } else if (arg === "--shutdown") {
      shutdown = true;
    }
  }

  if (ensure && shutdown) {
    writeErr("Error: --ensure and --shutdown cannot be combined.\n");
    return 1;
  }

  try {
    await probePlatformConfinement(env);
    const reaper = await probeReaperProtocol();
    const confinement = detectAvailableConfinementDriverNames(env);
    const domainPath = explicitDomain ?? resolveSharedWorkspaceDomainPath(workspace, env);

    if (shutdown) {
      const current = await inspectWorkspaceArbiter(workspace, { domainPath, env });
      if (current.state !== "live") {
        write(`arbiter: inactive for ${current.workspaceRoot}\n`);
        return 0;
      }
      const client = await connectWorkspaceMedium(workspace, { domainPath, mode: "arbiter" });
      try {
        if ("shutdownArbiter" in client && typeof client.shutdownArbiter === "function") {
          await client.shutdownArbiter();
        }
      } finally {
        await client.close();
      }
      write(`${s.success("✔")} arbiter stopped (was pid ${current.pid})\n`);
      return 0;
    }

    if (ensure) {
      const medium = await connectWorkspaceMedium(workspace, { domainPath, mode: "arbiter" });
      await medium.observe();
      await medium.close();
    }

    const status = await inspectWorkspaceArbiter(workspace, { domainPath, env });
    write(`${s.brand("workspace:")} ${status.workspaceRoot}\n`);
    write(`${s.muted("domain:")}    ${status.domainPath}\n`);
    write(
      `${s.muted("reaper:")}    ${
        reaper.available
          ? `${reaper.protocol ?? "xio-reaper/1"} (scope=${reaper.treeScope ?? "tracked_tree"}, vfs=${reaper.vfsTracing ? "shim" : "atime"})`
          : "unavailable (Node fallback)"
      }\n`,
    );
    write(`${s.muted("confine:")}   ${confinement.length > 0 ? confinement.join(", ") : "none"}\n`);

    if (status.state === "live") {
      write(
        `${s.muted("arbiter:")}   ${s.success("live")} (pid ${status.pid}, clients=${status.activeClients}, epoch=${status.epoch}, socket=${status.socketPath})\n`,
      );
    } else if (status.state === "stale") {
      write(`${s.muted("arbiter:")}   ${s.warn(`stale manifest (pid ${status.pid}; auto-cleaned on next connect)`)}\n`);
    } else {
      write(`${s.muted("arbiter:")}   on-demand (idle — spawns automatically when shared medium connects)\n`);
    }
    return 0;
  } catch (err) {
    writeErr(`${s.danger("✖ Arbiter command failed:")} ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

type PruneCounts = Readonly<{
  deletedArtifacts: number;
  deletedBlobs: number;
  deletedForks: number;
  deletedLogs: number;
  freedBytes: number;
  journalCompaction?: JournalCompactionResult;
}>;

/**
 * `xio kernel prune [--workspace <dir>] [--domain <path>] [--max-age-hours <n>] [--keep-ops <n>] [--no-compact] [--vacuum] [--all] [--json]`.
 * Reaps expired artifacts, blobs, forks, and logs and runs crash-consistent SQLite journal
 * compaction + WAL checkpoint without stealing live session locks.
 */
async function handlePrune(
  args: readonly string[],
  defaultCwd: string,
  env: NodeJS.ProcessEnv,
  write: (chunk: string) => void,
  writeErr: (chunk: string) => void,
  s: CliStyle,
): Promise<number> {
  let workspace = defaultCwd;
  let explicitDomain: string | undefined;
  let maxAgeHours = 24;
  let keepOps: number | undefined;
  let compactJournal = true;
  let vacuum: boolean | "auto" = "auto";
  let scanAllSessions = false;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--workspace" && i + 1 < args.length) {
      workspace = path.resolve(args[++i]!);
    } else if (arg === "--domain" && i + 1 < args.length) {
      explicitDomain = path.resolve(args[++i]!);
    } else if (arg === "--max-age-hours" && i + 1 < args.length) {
      maxAgeHours = Number(args[++i]!);
    } else if (arg.startsWith("--max-age-hours=")) {
      maxAgeHours = Number(arg.slice("--max-age-hours=".length));
    } else if (arg === "--keep-ops" && i + 1 < args.length) {
      keepOps = Number(args[++i]!);
    } else if (arg.startsWith("--keep-ops=")) {
      keepOps = Number(arg.slice("--keep-ops=".length));
    } else if (arg === "--no-compact") {
      compactJournal = false;
    } else if (arg === "--vacuum") {
      vacuum = true;
    } else if (arg === "--all") {
      scanAllSessions = true;
    } else if (arg === "--json") {
      asJson = true;
    } else {
      writeErr(`Unknown prune option: "${arg}"\n\n${kernelHelp(env, s)}`);
      return 1;
    }
  }

  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0) {
    writeErr("Error: --max-age-hours must be a non-negative number.\n");
    return 1;
  }
  if (keepOps !== undefined && (!Number.isFinite(keepOps) || keepOps < 0 || !Number.isInteger(keepOps))) {
    writeErr("Error: --keep-ops must be a non-negative integer.\n");
    return 1;
  }
  const maxAgeMs = Math.round(maxAgeHours * 60 * 60 * 1000);
  const pruneOptions: KernelPruneOptions = {
    maxAgeMs,
    compactJournal,
    vacuum,
    ...(keepOps !== undefined ? { minRetainedOperations: keepOps, maxRetainedOperations: keepOps } : {}),
  };

  let totals = {
    deletedArtifacts: 0,
    deletedBlobs: 0,
    deletedForks: 0,
    deletedLogs: 0,
    freedBytes: 0,
    compactedOperations: 0,
    compactedJournalEvents: 0,
    walCheckpointedDomains: 0,
    vacuumedDomains: 0,
  };
  let prunedDomains = 0;
  let skippedLiveDomains = 0;
  const details: Array<Record<string, unknown>> = [];

  const accumulate = (part: Partial<PruneCounts>): void => {
    totals.deletedArtifacts += part.deletedArtifacts ?? 0;
    totals.deletedBlobs += part.deletedBlobs ?? 0;
    totals.deletedForks += part.deletedForks ?? 0;
    totals.deletedLogs += part.deletedLogs ?? 0;
    totals.freedBytes += part.freedBytes ?? 0;
    if (part.journalCompaction) {
      totals.compactedOperations += part.journalCompaction.deletedOperations;
      totals.compactedJournalEvents += part.journalCompaction.deletedJournalEvents;
      if (part.journalCompaction.walCheckpointed) totals.walCheckpointedDomains += 1;
      if (part.journalCompaction.vacuumed) totals.vacuumedDomains += 1;
    }
  };

  try {
    if (explicitDomain) {
      const isMedium = fs.existsSync(path.join(explicitDomain, "arbiter.json"))
        || fs.existsSync(path.join(explicitDomain, "blobs"));
      if (isMedium) {
        const res = await pruneSharedMediumDomain(workspace, explicitDomain, pruneOptions, env);
        if (!res.skipped) prunedDomains += 1;
        accumulate(res);
        details.push({ domainPath: explicitDomain, kind: "medium", ...res });
      } else {
        const res = pruneClosedSessionDomain(explicitDomain, pruneOptions);
        if (res.skippedLive) {
          skippedLiveDomains += 1;
        } else if (!res.skipped) {
          prunedDomains += 1;
        }
        accumulate(res);
        details.push({ domainPath: explicitDomain, kind: "session", ...res });
      }
    } else {
      const sharedDomainPath = resolveSharedWorkspaceDomainPath(workspace, env);
      const mediumRes = await pruneSharedMediumDomain(workspace, sharedDomainPath, pruneOptions, env);
      if (!mediumRes.skipped) prunedDomains += 1;
      accumulate(mediumRes);
      if (!mediumRes.skipped) {
        details.push({ domainPath: sharedDomainPath, kind: "medium", ...mediumRes });
      }

      const root = kernelDomainRoot(env);
      const wsBase = path.basename(realpathOr(workspace)).replace(/[^A-Za-z0-9._-]+/g, "-") || "workspace";
      const candidates = listDomains(root).filter((domainPath) =>
        scanAllSessions || path.basename(domainPath).startsWith(`${wsBase}-`),
      );
      for (const domainPath of candidates) {
        const res = pruneClosedSessionDomain(domainPath, pruneOptions);
        if (res.skippedLive) {
          skippedLiveDomains += 1;
        } else if (!res.skipped) {
          prunedDomains += 1;
        }
        accumulate(res);
        details.push({ domainPath, kind: "session", ...res });
      }
    }

    const report = {
      workspaceRoot: workspace,
      maxAgeHours,
      compactJournal,
      prunedDomains,
      skippedLiveDomains,
      ...totals,
      domains: details,
    };

    if (asJson) {
      write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const compactSummary = compactJournal
        ? `, compacted ${totals.compactedOperations} ops / ${totals.compactedJournalEvents} events`
        : "";
      write(
        `${s.success("✔")} pruned ${prunedDomains} domain(s)`
          + `${skippedLiveDomains > 0 ? `, skipped ${skippedLiveDomains} live domain(s)` : ""}: `
          + `${totals.deletedArtifacts} artifacts, ${totals.deletedBlobs} blobs, `
          + `${totals.deletedForks} forks, ${totals.deletedLogs} logs${compactSummary} (${totals.freedBytes} bytes freed)\n`,
      );
    }
    return 0;
  } catch (err) {
    writeErr(`${s.danger("✖ Prune failed:")} ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function pruneSharedMediumDomain(
  workspace: string,
  domainPath: string,
  pruneOptions: KernelPruneOptions,
  env: NodeJS.ProcessEnv,
): Promise<{
  skipped?: boolean;
  deletedArtifacts: number;
  deletedBlobs: number;
  deletedForks: number;
  freedBytes: number;
  journalCompaction?: JournalCompactionResult;
}> {
  const status = await inspectWorkspaceArbiter(workspace, { domainPath, env });
  const dbExists = fs.existsSync(path.join(domainPath, "domain.db"));
  if (status.state === "live") {
    const medium = await connectWorkspaceMedium(workspace, { domainPath, mode: "arbiter" });
    try {
      const res = await (medium as WorkspaceArbiterClient).prune(pruneOptions);
      return res;
    } finally {
      await medium.close();
    }
  }
  if (!dbExists) {
    return { skipped: true, deletedArtifacts: 0, deletedBlobs: 0, deletedForks: 0, freedBytes: 0 };
  }
  const medium = await KernelMedium.open(workspace, { domainPath });
  try {
    return medium.prune(pruneOptions);
  } finally {
    await medium.close();
  }
}

function pruneClosedSessionDomain(
  domainPath: string,
  pruneOptions: KernelPruneOptions,
): PruneCounts & Readonly<{ skipped?: boolean; skippedLive?: boolean }> {
  const dbPath = path.join(domainPath, "domain.db");
  if (!fs.existsSync(dbPath)) {
    return { skipped: true, deletedArtifacts: 0, deletedBlobs: 0, deletedForks: 0, deletedLogs: 0, freedBytes: 0 };
  }
  const lock = readLock(domainPath);
  if (lock && isAlive(lock.ownerPid)) {
    return { skippedLive: true, deletedArtifacts: 0, deletedBlobs: 0, deletedForks: 0, deletedLogs: 0, freedBytes: 0 };
  }
  const domainId = readAnyDomainId(dbPath) ?? path.basename(domainPath);
  let domain: ExecutionDomain;
  try {
    domain = ExecutionDomain.acquire(domainPath, domainId);
  } catch (err) {
    if (err instanceof DomainLockedError) {
      return { skippedLive: true, deletedArtifacts: 0, deletedBlobs: 0, deletedForks: 0, deletedLogs: 0, freedBytes: 0 };
    }
    throw err;
  }
  try {
    const res = pruneDomainStorage({
      domain,
      domainPath,
      maxAgeMs: pruneOptions.maxAgeMs,
      compactJournal: pruneOptions.compactJournal,
      minRetainedOperations: pruneOptions.minRetainedOperations,
      maxRetainedOperations: pruneOptions.maxRetainedOperations,
      vacuum: pruneOptions.vacuum,
    });
    return { ...res, deletedBlobs: 0 };
  } finally {
    domain.close();
  }
}

function readAnyDomainId(dbPath: string): string | undefined {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const table of ["tasks", "runs", "operations"] as const) {
        const row = db.prepare(`SELECT domain_id FROM ${table} LIMIT 1`).get() as { domain_id?: string } | undefined;
        if (row?.domain_id) return row.domain_id;
      }
      return undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function realpathOr(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function listDomains(root: string): string[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, "domain.db")))
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

function summarizeDomain(domainPath: string): DomainSummary {
  const lock = readLock(domainPath);
  const owner = !lock ? "none" : isAlive(lock.ownerPid) ? "live" : "crashed";
  const base = { domainPath, owner, ...(lock ? { ownerPid: lock.ownerPid } : {}) } as const;
  try {
    const db = new DatabaseSync(path.join(domainPath, "domain.db"), { readOnly: true });
    try {
      const unfinished = db.prepare("SELECT COUNT(*) AS n FROM operations WHERE status != 'done'").get() as { n: number };
      const rows = db.prepare("SELECT id, name, result FROM operations WHERE status = 'done' AND result IS NOT NULL")
        .all() as { id: string; name: string; result: string }[];
      const indeterminate = rows
        .filter((row) => parseStatus(row.result) === "indeterminate")
        .map(({ id, name }) => ({ id, name }));
      return { ...base, unfinished: Number(unfinished.n), indeterminate };
    } finally {
      db.close();
    }
  } catch {
    return { ...base, unfinished: 0, indeterminate: [] };
  }
}

function parseStatus(result: string): string | undefined {
  try {
    const parsed = JSON.parse(result) as { status?: unknown };
    return typeof parsed.status === "string" ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}

function parseAdjudicateArgs(args: readonly string[]): {
  opId?: string;
  domainPath?: string;
  verdict?: Verdict;
  note?: string;
} {
  let opId: string | undefined;
  let domainPath: string | undefined;
  let verdict: Verdict | undefined;
  let note: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === "--domain" && i + 1 < args.length) {
      domainPath = args[++i];
    } else if (arg === "--verdict" && i + 1 < args.length) {
      const v = args[++i];
      if (v === "confirmed_stopped" || v === "abandon_with_residuals") {
        verdict = v;
      }
    } else if (arg === "--note" && i + 1 < args.length) {
      note = args[++i];
    } else if (!arg.startsWith("-") && !opId) {
      opId = arg;
    }
  }

  return { opId, domainPath, verdict, note };
}

/** Searches the configured domain root (XIOCODE_KERNEL_DOMAIN_ROOT, else <XIO_HOME>/kernel). */
function findDomainForOperation(opId: string, env: NodeJS.ProcessEnv): string | undefined {
  return listDomains(kernelDomainRoot(env))
    .find((domainPath) => readOperationDomainId(path.join(domainPath, "domain.db"), opId) !== undefined);
}

function readOperationDomainId(dbPath: string, opId: string): string | undefined {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT domain_id FROM operations WHERE id = ?").get(opId) as { domain_id?: string } | undefined;
      return row?.domain_id;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function readLock(domainPath: string): { ownerPid: number } | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(domainPath, "domain.lock"), "utf8")) as { ownerPid?: unknown };
    return typeof meta.ownerPid === "number" ? { ownerPid: meta.ownerPid } : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function actorName(env: NodeJS.ProcessEnv): string {
  try {
    return os.userInfo().username;
  } catch {
    return env.USER || env.USERNAME || "operator";
  }
}

function kernelHelp(env: NodeJS.ProcessEnv, s: CliStyle): string {
  return [
    `${s.brand("xio kernel")} ${s.muted("— supervised OS execution kernel")}`,
    "",
    s.muted(`Domains live under ${kernelDomainRoot(env)} (XIOCODE_KERNEL_DOMAIN_ROOT or <XIO_HOME>/kernel).`),
    "",
    s.accent("Commands:"),
    `  ${s.bold("xio kernel status [--all]")}`,
    "    Domains that need attention: crashed owners, unfinished or indeterminate",
    "    operations (--all lists every domain).",
    "",
    `  ${s.bold("xio kernel arbiter [--workspace <dir>] [--ensure] [--shutdown]")}`,
    "    Inspect or manage the workspace UDS Micro-Arbiter (xio-arbiter/1), native",
    "    xio-reaper/1 protocol scope, and available OS write-confinement drivers.",
    "",
    `  ${s.bold("xio kernel prune [--workspace <dir>] [--domain <path>] [--max-age-hours <n>] [--keep-ops <n>] [--no-compact] [--vacuum] [--all] [--json]")}`,
    "    Reap expired artifacts, blobs, orphaned transaction forks, and unretained logs,",
    "    and run crash-consistent SQLite journal compaction + WAL checkpoint by default.",
    "",
    `  ${s.bold("xio kernel adjudicate <opId> [options]")}`,
    "    Resolve an indeterminate operation, releasing its retained leases under an",
    "    audited journal record. Inside a running session use /kernel adjudicate.",
    "",
    s.accent("Options (adjudicate):"),
    "  --domain <path>     Domain directory (default: search the domain root)",
    "  --verdict <type>    confirmed_stopped (default) or abandon_with_residuals",
    "  --note <text>       Audit note for this adjudication",
    "",
  ].join("\n");
}
