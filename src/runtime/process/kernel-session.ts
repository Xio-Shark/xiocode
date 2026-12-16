/**
 * One product session ↔ one kernel execution domain.
 *
 *   session → Task        turn → Run (`beginTurn` / `endTurn`)
 *   work outside a turn (MCP services, slash commands) → the launch Run
 *   one supervised command → one Operation
 *
 * The domain is opened once per launch. Recovery runs before any new Run is
 * created, so operations a crashed launch left behind are adjudicated and its
 * Runs converge instead of staying `running` forever.
 *
 * Writers share one lease, `workspace:write:<workspaceRoot>`: they queue FIFO
 * behind each other, and snapshot/rollback cannot run under them. Readers take
 * no lease. The domain is single-writer (one owning process), so the lease
 * arbitrates within a session; separate sessions get separate domains.
 *
 * The kernel imports `node:sqlite`; load this module with a dynamic `import()`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  ExecutionDomain,
  ProcessSupervisor,
  RecoveryEngine,
  ResourceConflictError,
  type AdjudicationRecord,
  type CommitOptions,
  type CommitResult,
  type EvidenceStatus,
  type JournalCompactionOptions,
  type JournalCompactionResult,
  type KernelRunStatus,
  type Operation,
  type PlatformDriver,
  type RollbackOperationResult,
  type ServiceHandle,
  type ServiceSpec,
  type SnapshotRef,
} from "@xioflow/kernel";

type DomainStatus = ReturnType<ExecutionDomain["getStatus"]>;
type RecoveryReport = Awaited<ReturnType<RecoveryEngine["recover"]>>;

import { OUTPUT_BUDGET_PRESETS } from "./output-collector.ts";
import type { KernelOperationRef, ProcessRunOptions, ProcessRunResult } from "./process-supervisor.ts";
import { resolveKernelDriver } from "./kernel-driver.ts";
import {
  probePlatformConfinement,
  probeReaperProtocol,
  selectPreferredConfinementDriver,
  type ReaperProtocolSummary,
} from "./kernel-medium-bridge.ts";
import { BackgroundJobs } from "./background-jobs.ts";
import { adjudicationHint } from "./kernel-hint.ts";
import {
  abortedBeforeStart,
  createLineProjection,
  leaseRefusedResult,
  resolveCleanupGuarantee,
  toProcessRunResult,
} from "./kernel-result.ts";

const DEFAULT_TERM_GRACE_MS = 500;
/** Journal fact linking a product key (tool call id) to the operation it started. */
const OPERATION_KEY_EVENT = "XIOCODE_TOOL_OPERATION";
/** How long a writer queues behind another writer before it is refused. */
const DEFAULT_WRITE_LEASE_WAIT_MS = 15 * 60_000;
/** Journal fact for turning write confinement on / off. */
const CONFINEMENT_EVENT = "XIOCODE_CONFINEMENT";
/** Confinement capabilities are re-issued before they expire. */
const CAPABILITY_TTL_MS = 12 * 60 * 60_000;
const CAPABILITY_RENEW_MARGIN_MS = 10 * 60_000;
/** What a sandbox denial looks like on stderr (sandbox-exec, bubblewrap). */
const CONFINEMENT_DENIAL = /Operation not permitted|EPERM|Read-only file system|EROFS/;

export type KernelConfinement = Readonly<{ enabled: false } | { enabled: true; driver: string }>;

export type KernelSessionOptions = Readonly<{
  sessionId: string;
  /** Canonical (realpath) workspace root; the write lease and snapshots are scoped to it. */
  workspaceRoot: string;
  domainPath: string;
  /** Test seam; defaults to `resolveKernelDriver()` (native reaper when available). */
  driver?: PlatformDriver;
  writeLeaseWaitMs?: number;
  /**
   * No product session behind it (tools used before binding, one-off CLIs):
   * a clean close deletes the domain instead of leaving one per launch. A
   * domain with unfinished or indeterminate work is kept for recovery.
   */
  ephemeral?: boolean;
}>;

export type KernelAcceptance = Readonly<{
  passed: boolean;
  summary: string;
  commands: readonly Readonly<{ name: string; exitCode: number; passed: boolean }>[];
}>;

export type KernelTurnOutcome = Readonly<{
  status: "succeeded" | "failed" | "cancelled";
  /** Done-contract verdict; a failed contract fails the Run even if the loop succeeded. */
  acceptance?: KernelAcceptance;
}>;

export type KernelRunEnd = Readonly<{ runId: string; status: KernelRunStatus }>;

export type KernelOperationFact = Readonly<{
  opId: string;
  status: Operation["status"];
  result?: Operation["result"];
}>;

export const GOAL_FACT_TYPE = "XIOCODE_GOAL" as const;

export type KernelSessionPruneOptions = Readonly<{
  maxAgeMs?: number;
  /** Also run crash-consistent SQLite journal & historical operation compaction + WAL checkpoint (default true). */
  compactJournal?: boolean;
  minRetainedOperations?: number;
  maxRetainedOperations?: number;
  vacuum?: boolean | "auto";
}>;

export type KernelSessionPruneResult = Readonly<{
  deletedArtifacts: number;
  deletedForks: number;
  deletedLogs: number;
  freedBytes: number;
  journalCompaction?: JournalCompactionResult;
}>;

const DEFAULT_ARTIFACT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_COMPACT_EVERY_OPS = 250;

export class KernelSession {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly domainPath: string;
  /** What recovery found from a previous owner of this domain; undefined when nothing was left. */
  readonly recoveryReport: RecoveryReport | undefined;
  /** The platform driver supervising processes, and why it was chosen. */
  readonly driver: Readonly<{ name: string; reason: string }>;
  /** Native `xio-reaper/1` protocol metadata when supervised by the reaper driver. */
  readonly reaperProtocol: ReaperProtocolSummary | undefined;
  /** Background commands (`bash` with `background: true`), stopped when the session ends. */
  readonly jobs: BackgroundJobs;

  readonly #domain: ExecutionDomain;
  readonly #supervisor: ProcessSupervisor;
  readonly #launchRunId: string;
  readonly #launchToken: string;
  readonly #writeLeaseWaitMs: number;
  readonly #ephemeral: boolean;
  #turnRunId: string | undefined;
  #sequence = 0;
  #opsSinceLastCompaction = 0;
  #closed = false;
  #confinement: { driver: string; capabilityId: string; expiresAt: number } | undefined;

  private constructor(
    options: KernelSessionOptions,
    domain: ExecutionDomain,
    supervisor: ProcessSupervisor,
    recoveryReport: RecoveryReport | undefined,
    driver: Readonly<{ name: string; reason: string }>,
    reaperProtocol: ReaperProtocolSummary | undefined,
  ) {
    this.driver = driver;
    this.reaperProtocol = reaperProtocol;
    this.sessionId = options.sessionId;
    this.workspaceRoot = options.workspaceRoot;
    this.domainPath = options.domainPath;
    this.recoveryReport = recoveryReport;
    this.#domain = domain;
    this.#supervisor = supervisor;
    this.#writeLeaseWaitMs = options.writeLeaseWaitMs ?? DEFAULT_WRITE_LEASE_WAIT_MS;
    this.#ephemeral = options.ephemeral === true;
    this.#launchToken = crypto.randomBytes(4).toString("hex");
    this.#launchRunId = `${this.taskId}-launch-${this.#launchToken}`;
    this.jobs = new BackgroundJobs({
      startService: (name, spec) => this.startService(name, spec),
      operationOutcome: (opId) => this.operationOutcome(opId),
      logDir: path.join(this.domainPath, "background"),
    });
  }

  /** Acquires the domain, adjudicates leftovers, then registers Task + launch Run. */
  static async open(options: KernelSessionOptions): Promise<KernelSession> {
    const domain = ExecutionDomain.acquire(options.domainPath, sanitizeId(options.sessionId));
    try {
      const choice = options.driver ? undefined : resolveKernelDriver();
      const driver = options.driver ?? choice!.create();
      const supervisor = new ProcessSupervisor(domain, driver);
      const [, reaperInfo, report] = await Promise.all([
        probePlatformConfinement(),
        driver.name === "reaper" ? probeReaperProtocol() : Promise.resolve(undefined),
        // Always recover: besides unfinished operations, this converges Runs a
        // crashed launch left `running`. It must happen before our own Runs exist.
        new RecoveryEngine(domain, driver).recover(),
      ]);
      const session = new KernelSession(
        options,
        domain,
        supervisor,
        report.recoveredOperations.length > 0 ? report : undefined,
        { name: driver.name, reason: choice?.reason ?? "injected" },
        reaperInfo,
      );
      session.#registerTaskAndLaunchRun();
      return session;
    } catch (error) {
      domain.close();
      throw error;
    }
  }

  get taskId(): string {
    return `session-${sanitizeId(this.sessionId)}`;
  }

  /** The Run new operations are attributed to: the open turn, else the launch Run. */
  get currentRunId(): string {
    return this.#turnRunId ?? this.#launchRunId;
  }

  get launchRunId(): string {
    return this.#launchRunId;
  }

  beginTurn(turnId: string): string {
    this.#assertOpen();
    if (this.#turnRunId) {
      throw new Error(`kernel session ${this.sessionId}: turn Run ${this.#turnRunId} is still open`);
    }
    const runId = `${this.taskId}-${sanitizeId(turnId)}`;
    this.#saveRun(runId);
    this.#turnRunId = runId;
    return runId;
  }

  /**
   * Reports the turn's Run through the kernel completion protocol. The kernel
   * refuses to succeed a Run with unfinished operations and downgrades one with
   * indeterminate operations; that refusal is thrown, never swallowed.
   */
  endTurn(outcome: KernelTurnOutcome): KernelRunEnd | undefined {
    const runId = this.#turnRunId;
    if (!runId) return undefined;
    this.#turnRunId = undefined;
    const store = this.#domain.getStore();
    if (outcome.acceptance) {
      this.recordFact("XIOCODE_ACCEPTANCE", { ...outcome.acceptance }, { runId });
    }
    const acceptanceFailed = outcome.acceptance?.passed === false;
    if (outcome.status === "cancelled") {
      this.#domain.reportRunCancelled(runId, "user_cancelled");
    } else if (outcome.status === "failed" || acceptanceFailed) {
      store.reportRunFailed(runId, "completed");
    } else {
      store.reportRunSucceeded(runId);
    }
    const endedStatus = store.getRun(runId)?.status ?? "failed";
    this.#maybeAutoCompact();
    return { runId, status: endedStatus };
  }

  /** Appends a product fact to the kernel journal, attributed to the current Run. */
  recordFact(
    type: `XIOCODE_${string}`,
    payload: Record<string, unknown>,
    options: Readonly<{ runId?: string; opId?: string }> = {},
  ): number {
    this.#assertOpen();
    return this.#domain.getStore().recordJournalEvent({
      domainId: this.#domain.domainId,
      runId: options.runId ?? this.currentRunId,
      operationId: options.opId,
      type,
      payload,
      timestamp: new Date().toISOString(),
    });
  }

  /** Product facts of one type, in journal order. */
  listFacts(type: `XIOCODE_${string}`): readonly Readonly<{ seq: number; timestamp: string; payload: Record<string, unknown> }>[] {
    return this.#domain.getStore().getJournalEvents(this.#domain.domainId)
      .filter((event) => event.type === type)
      .map(({ seq, timestamp, payload }) => ({ seq, timestamp, payload }));
  }

  /** Whether a result recorded with `trackReads` still describes the workspace (kernel README, "Evidence with dependencies"). */
  evidenceStatus(opId: string): EvidenceStatus {
    this.#assertOpen();
    return this.#supervisor.evidenceStatus(opId);
  }

  /**
   * What the kernel recorded for the latest operation submitted under `key`
   * (a tool call id). Undefined when nothing reached the kernel: the mapping
   * is journaled before the intent, so a crash in between also reads as
   * "never started".
   */
  getOperationByKey(key: string): KernelOperationFact | undefined {
    const store = this.#domain.getStore();
    const mapping = store.getJournalEvents(this.#domain.domainId)
      .filter((event) => event.type === OPERATION_KEY_EVENT && event.payload.key === key)
      .at(-1);
    const opId = typeof mapping?.payload.opId === "string" ? mapping.payload.opId : undefined;
    const op = opId ? store.getOperation(opId) : null;
    return op ? { opId: op.id, status: op.status, result: op.result } : undefined;
  }

  get confinement(): KernelConfinement {
    return this.#confinement ? { enabled: true, driver: this.#confinement.driver } : { enabled: false };
  }

  /**
   * Every later command runs under the platform's write-confinement driver,
   * bound to a capability that only covers the workspace. With nothing else
   * running unconfined, the kernel can then vouch for a rollback as
   * `complete`. Throws when the platform has no driver.
   */
  enableConfinement(actor: string): string {
    this.#assertOpen();
    if (this.#confinement) return this.#confinement.driver;
    const driverName = selectPreferredConfinementDriver();
    if (!driverName) {
      throw new Error("write confinement needs sandbox-exec (macOS) or landlock / bubblewrap / srt (Linux); none is available");
    }
    const capability = this.#issueWorkspaceCapability(actor);
    this.#confinement = { driver: driverName, capabilityId: capability.id, expiresAt: Date.parse(capability.expiresAt) };
    this.recordFact(CONFINEMENT_EVENT, { enabled: true, driver: driverName, capabilityId: capability.id, by: actor });
    return driverName;
  }

  disableConfinement(actor: string): void {
    this.#assertOpen();
    const current = this.#confinement;
    if (!current) return;
    this.#confinement = undefined;
    this.#domain.revokeCapability(current.capabilityId, actor);
    this.recordFact(CONFINEMENT_EVENT, { enabled: false, driver: current.driver, capabilityId: current.capabilityId, by: actor });
  }

  async run(options: ProcessRunOptions): Promise<ProcessRunResult> {
    const started = Date.now();
    const cleanupGuarantee = resolveCleanupGuarantee();
    if (options.signal?.aborted) {
      return abortedBeforeStart(started, cleanupGuarantee, "aborted before start");
    }
    this.#assertOpen();

    const budget = options.output ?? OUTPUT_BUDGET_PRESETS.bash;
    // Operation ids stay unique per execution. Tool call ids are not a safe
    // identity: some providers number them per response (`call_0`), and a
    // reused opId would make the kernel replay an earlier run's result.
    const opId = this.#oneOffOpId("proc");
    const ref: KernelOperationRef = { opId, domainPath: this.domainPath };
    const termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
    const leaseRoot = options.access === "read" ? undefined : this.#leaseRootFor(options.cwd);
    const resources = leaseRoot ? [writeLease(leaseRoot)] : [];

    const confined = this.#confinementFor(options.cwd);
    if (confined === "outside") {
      return leaseRefusedResult(
        `kernel: write confinement is on, so commands only run inside the workspace (${this.workspaceRoot}); `
          + "nothing was started. /confine off lifts it.",
        started,
        cleanupGuarantee,
        ref,
      );
    }
    const holder = leaseRoot ? this.#leaseHolder(writeLease(leaseRoot)) : undefined;
    if (holder?.indeterminate) {
      return leaseRefusedResult(
        `kernel: workspace is locked by indeterminate operation ${holder.opId} (${holder.name}); `
          + `nothing was started. ${adjudicationHint(holder.opId, this.domainPath)}.`,
        started,
        cleanupGuarantee,
        ref,
      );
    }

    if (options.operationKey) {
      this.recordFact(OPERATION_KEY_EVENT, { key: options.operationKey, opId }, { opId });
    }
    const projection = options.onOutput ? createLineProjection(options.onOutput, budget) : undefined;
    const pending = this.#supervisor.executeProcess({
      runId: this.currentRunId,
      opId,
      name: `process:${options.command}`,
      command: {
        execPath: options.command,
        args: [...(options.args ?? [])],
        cwd: options.cwd,
        stdin: options.stdin,
        // Product semantics: callers pass an explicit scrubbed env; never inherit.
        envWhiteList: { ...(options.env ?? {}) } as Record<string, string>,
        inheritEnv: false,
      },
      requiredResources: resources,
      ...(leaseRoot ? { mutationRoots: [leaseRoot], waitTimeoutMs: this.#writeLeaseWaitMs } : {}),
      timeoutMs: options.timeoutMs,
      maxOutputBytes: Math.max(budget.headBytes + budget.tailBytes, 1),
      // The drain window only elapses when a descendant keeps the pipes open;
      // after it, the kernel reaps the group and keeps the root's exit facts.
      drainTimeoutMs: Math.max(termGraceMs, 100),
      resourceBudget: budget.hardCapBytes > 0
        ? { maxOutputBytes: budget.hardCapBytes, enforcement: "soft" }
        : undefined,
      ...(projection ? { onStreamChunk: projection.push } : {}),
      ...(confined ? { capabilityId: confined.capabilityId, confinement: confined.driver } : {}),
      ...(options.trackReads
        ? {
          trackReads: {
            roots: [...options.trackReads.roots],
            mode: "auto" as const,
            ...(options.trackReads.statCaches ? { statCaches: options.trackReads.statCaches } : {}),
          },
        }
        : {}),
    });

    const onAbort = (): void => {
      this.#supervisor.cancelOperation(opId, termGraceMs).catch((err: unknown) => {
        // not_found / already_completed are normal races when cancelled late.
        if (isBenignCancelRace(err)) {
          return;
        }
        process.stderr.write(`xiocode: kernel cancelOperation failed for ${opId}: ${String(err)}\n`);
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const raw = toProcessRunResult(await pending, {
        budget, started, cleanupGuarantee, opId, domainPath: this.domainPath,
      });
      const result = (raw.kernel?.confined ?? Boolean(confined)) ? withConfinementNote(raw, this.workspaceRoot) : raw;
      return holder ? withQueueNote(result, holder) : result;
    } catch (err) {
      if (err instanceof ResourceConflictError) {
        return leaseRefusedResult(
          `kernel: gave up after ${Math.round(err.waitedDurationMs / 1000)}s waiting for ${err.resourceId}, `
            + `held by ${this.#describeOperation(err.existingOwnerOpId)}; nothing was started.`,
          started,
          cleanupGuarantee,
          ref,
        );
      }
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.#opsSinceLastCompaction += 1;
    }
  }

  async captureSnapshot(): Promise<SnapshotRef> {
    this.#assertOpen();
    const result = await this.#supervisor.captureSnapshot({
      runId: this.currentRunId,
      opId: this.#oneOffOpId("snap"),
      roots: [this.workspaceRoot],
      // Ignored files are outside the snapshot. Only under confinement can a
      // rollback be vouched for at all, so only then is the manifest (which
      // proves they did not change) worth its walk over them.
      ...(this.#confinement ? { trackIgnored: "manifest" as const } : {}),
    });
    if (result.status !== "succeeded" || !result.snapshot) {
      throw new Error(`kernel snapshot failed: ${result.errorMessage ?? "no snapshot recorded"}`);
    }
    return result.snapshot;
  }

  listSnapshotIds(): string[] {
    return this.#domain.getStore().listSnapshots(this.#domain.domainId).map((snapshot) => snapshot.id);
  }

  getSnapshot(snapshotId: string): SnapshotRef | undefined {
    return this.#domain.getStore().getSnapshot(snapshotId) ?? undefined;
  }

  /** Tree id of the workspace as it is now, measured the way `snapshot` was taken (for diffs). */
  async currentTreeAgainst(snapshot: SnapshotRef): Promise<string> {
    return this.#supervisor.getSnapshotDriver().fingerprint(snapshot.roots, { against: snapshot });
  }

  async rollback(snapshotId: string): Promise<RollbackOperationResult> {
    this.#assertOpen();
    return this.#supervisor.rollback({
      runId: this.currentRunId,
      opId: this.#oneOffOpId("rollback"),
      snapshotId,
    });
  }

  async pruneSnapshots(snapshotIds: readonly string[]): Promise<string[]> {
    if (snapshotIds.length === 0) return [];
    return this.#supervisor.pruneSnapshots([...snapshotIds], { runId: this.currentRunId });
  }

  /**
   * Runs crash-consistent, epoch-fenced SQLite journal & historical operation compaction
   * (`ExecutionDomain.compactJournal`), preserving active runs, unadjudicated indeterminate
   * operations/leases, unsettled `TX_COMMITTING` barriers, live snapshots, and the `opId`
   * replay retention window.
   */
  compactJournal(options?: JournalCompactionOptions): JournalCompactionResult {
    this.#assertOpen();
    const protectedOpIds = new Set(options?.protectedOpIds ?? []);
    for (const job of this.jobs.list()) {
      protectedOpIds.add(job.opId);
    }
    const protectedArtifactPaths = new Set(options?.protectedArtifactPaths ?? []);
    for (const job of this.jobs.list()) {
      protectedArtifactPaths.add(realpathOr(path.resolve(job.logPath)));
    }
    const preserveLatestEventTypes = new Set(options?.preserveLatestEventTypes ?? []);
    preserveLatestEventTypes.add(GOAL_FACT_TYPE);
    this.#opsSinceLastCompaction = 0;
    return this.#domain.compactJournal({
      ...options,
      protectedOpIds,
      protectedArtifactPaths,
      preserveLatestEventTypes,
    });
  }

  /**
   * Acquires a reference-counted OS idle-sleep prevention guard backed by the
   * active kernel domain. Unclosed guards automatically release when the session closes.
   */
  acquireIdleSleepGuard(reason?: string): () => void {
    if (this.#closed || this.#domain.isClosed()) {
      return () => {};
    }
    return this.#domain.acquireIdleSleepGuard(reason);
  }

  /**
   * Prune expired artifacts, ended/expired fork directories, and unretained expired
   * background job logs inside this session domain, and run safe SQLite journal
   * compaction + WAL checkpoint by default.
   */
  pruneArtifacts(options?: KernelSessionPruneOptions): KernelSessionPruneResult {
    this.#assertOpen();
    const jobs = this.jobs.list();
    const protectedLogPaths = new Set(jobs.map((job) => path.resolve(job.logPath)));
    const protectedOpIds = new Set(jobs.map((job) => job.opId));
    const result = pruneDomainStorage({
      domain: this.#domain,
      domainPath: this.domainPath,
      maxAgeMs: options?.maxAgeMs,
      compactJournal: options?.compactJournal,
      minRetainedOperations: options?.minRetainedOperations,
      maxRetainedOperations: options?.maxRetainedOperations,
      vacuum: options?.vacuum,
      activeRunIds: [this.#launchRunId, this.#turnRunId],
      protectedOpIds,
      protectedLogPaths,
    });
    if (result.journalCompaction) {
      this.#opsSinceLastCompaction = 0;
    }
    return result;
  }

  /**
   * Opens a workspace transaction: the kernel snapshots the workspace and
   * forks it (a detached worktree under the domain), and an agent works in
   * `forkRoot`. Commit validates its reads and writes against transactions
   * committed since and against direct writes to the workspace.
   */
  async beginTransaction(
    name: string,
    options?: Readonly<{ baseSnapshotId?: string }>,
  ): Promise<Readonly<{ txId: string; forkRoot: string; baseSnapshotId: string }>> {
    this.#assertOpen();
    const txId = this.#oneOffOpId(`tx-${sanitizeId(name).slice(0, 24)}`);
    const tx = await this.#supervisor.beginWorkspaceTransaction({
      txId,
      runId: this.currentRunId,
      root: this.workspaceRoot,
      forkPath: path.join(this.domainPath, "forks", txId),
      ...(options?.baseSnapshotId ? { baseSnapshotId: options.baseSnapshotId } : {}),
    });
    return { txId: tx.txId, forkRoot: tx.forkRoot, baseSnapshotId: tx.baseSnapshotId };
  }

  /**
   * Applies the fork's changes when nothing they read or wrote changed meanwhile; the fork is removed.
   * With `observations`, a change to a file the transaction only read is not a conflict when replaying
   * the log on the current workspace gives the same results (the kernel decides; ARCHITECTURE §3.9).
   */
  async commitTransaction(
    txId: string,
    baseSnapshotId: string,
    options?: CommitOptions,
    keepBaseSnapshot?: boolean,
  ): Promise<CommitResult> {
    this.#assertOpen();
    const result = await this.#supervisor.commitWorkspaceTransaction(txId, options);
    if (result.status === "committed" && keepBaseSnapshot !== true) await this.pruneSnapshots([baseSnapshotId]);
    return result;
  }

  async abortTransaction(
    txId: string,
    baseSnapshotId: string,
    reason: string,
    keepBaseSnapshot?: boolean,
    options?: Readonly<{ preserveFork?: boolean }>,
  ): Promise<void> {
    this.#assertOpen();
    await this.#supervisor.abortWorkspaceTransaction(txId, reason, options);
    if (keepBaseSnapshot !== true) await this.pruneSnapshots([baseSnapshotId]);
  }

  /**
   * Long-running services (MCP stdio servers) belong to the launch Run: they
   * outlive turns. Service ids are made unique per launch because instance
   * operation ids (`<serviceId>#<n>`) are unique across the whole domain.
   */
  async startService(
    name: string,
    spec: Omit<ServiceSpec, "runId" | "artifactsDir" | "serviceId">,
  ): Promise<ServiceHandle> {
    this.#assertOpen();
    return this.#supervisor.startService({
      ...spec,
      serviceId: `svc-${this.#launchToken}-${sanitizeId(name)}-${++this.#sequence}`,
      runId: this.#launchRunId,
      artifactsDir: path.join(this.domainPath, "artifacts"),
    });
  }

  status(): DomainStatus {
    return this.#domain.getStatus();
  }

  describeOperation(opId: string): string {
    return this.#describeOperation(opId);
  }

  /** Final result status the kernel recorded for an operation (`succeeded`, `indeterminate`, …); undefined while it has none. */
  operationOutcome(opId: string): string | undefined {
    const op = this.#domain.getStore().getOperation(opId);
    return op?.status === "done" ? (op.result as { status?: string } | undefined)?.status : undefined;
  }

  async adjudicate(
    opId: string,
    verdict: "confirmed_stopped" | "abandon_with_residuals",
    actor: string,
    note?: string,
  ): Promise<AdjudicationRecord> {
    this.#assertOpen();
    return this.#domain.adjudicate(opId, verdict, actor, note);
  }

  /**
   * Ends the launch Run and releases the domain. A Run the kernel refuses to
   * close (work still unfinished) is left for the next launch's recovery, and
   * the refusal is returned so the caller can say so.
   */
  close(): Error | undefined {
    if (this.#closed) return undefined;
    this.#closed = true;
    let refusal: Error | undefined;
    let disposable = false;
    try {
      const store = this.#domain.getStore();
      for (const runId of [this.#turnRunId, this.#launchRunId]) {
        if (runId && store.getRun(runId)?.status === "running") {
          store.reportRunSucceeded(runId);
        }
      }
      disposable = this.#ephemeral && store.getAllOperations(this.#domain.domainId)
        .every((op) => op.status === "done" && op.result?.status !== "indeterminate");
    } catch (error) {
      refusal = error instanceof Error ? error : new Error(String(error));
    } finally {
      this.#turnRunId = undefined;
      this.#domain.close();
    }
    if (disposable) {
      fs.rmSync(this.domainPath, { recursive: true, force: true });
    }
    return refusal;
  }

  /** Capability + driver for a command under confinement; "outside" when its cwd leaves the workspace. */
  #confinementFor(cwd: string): Readonly<{ capabilityId: string; driver: string }> | "outside" | undefined {
    const current = this.#confinement;
    if (!current) return undefined;
    if (this.#leaseRootFor(cwd) !== this.workspaceRoot) return "outside";
    if (current.expiresAt - Date.now() < CAPABILITY_RENEW_MARGIN_MS) {
      const renewed = this.#issueWorkspaceCapability("xiocode");
      this.#domain.revokeCapability(current.capabilityId, "xiocode");
      current.capabilityId = renewed.id;
      current.expiresAt = Date.parse(renewed.expiresAt);
    }
    return { capabilityId: current.capabilityId, driver: current.driver };
  }

  #issueWorkspaceCapability(actor: string): Readonly<{ id: string; expiresAt: string }> {
    return this.#domain.issueCapability(
      { write: [this.workspaceRoot], exclusive: [writeLease(this.workspaceRoot)] },
      actor,
      CAPABILITY_TTL_MS,
    );
  }

  #registerTaskAndLaunchRun(): void {
    const store = this.#domain.getStore();
    if (!store.getTask(this.taskId)) {
      store.saveTask({
        id: this.taskId,
        domainId: this.#domain.domainId,
        name: `session ${this.sessionId}`,
        createdAt: new Date().toISOString(),
        meta: { workspaceRoot: this.workspaceRoot },
      });
    }
    this.#saveRun(this.#launchRunId);
  }

  #saveRun(runId: string): void {
    this.#domain.getStore().saveRun({
      id: runId,
      taskId: this.taskId,
      domainId: this.#domain.domainId,
      owner: this.sessionId,
      status: "running",
      startedAt: new Date().toISOString(),
    });
  }

  #oneOffOpId(kind: string): string {
    return `op-${sanitizeId(this.sessionId)}-${this.#launchToken}-${kind}-${++this.#sequence}`;
  }

  #leaseRootFor(cwd: string): string {
    const resolved = realpathOr(path.resolve(cwd));
    const inside = resolved === this.workspaceRoot
      || resolved.startsWith(`${this.workspaceRoot}${path.sep}`);
    return inside ? this.workspaceRoot : resolved;
  }

  #leaseHolder(resource: string): LeaseHolder | undefined {
    const opId = this.#domain.getResourceOwner(resource)
      ?? this.#domain.getStore().getPersistedResourceLeases(this.#domain.domainId)
        .find((lease) => lease.resourceId === resource)?.operationId;
    if (!opId) return undefined;
    const op = this.#domain.getStore().getOperation(opId);
    return {
      opId,
      name: op?.name ?? "unknown operation",
      indeterminate: op?.result?.status === "indeterminate",
    };
  }

  #describeOperation(opId: string): string {
    const op = this.#domain.getStore().getOperation(opId);
    return op ? `${opId} (${op.name})` : opId;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error(`kernel session ${this.sessionId} is closed`);
    }
  }

  #maybeAutoCompact(): void {
    if (this.#closed || this.#opsSinceLastCompaction < AUTO_COMPACT_EVERY_OPS) return;
    if (this.#domain.isClosed() || this.#domain.isDomainFenced()) return;
    try {
      this.compactJournal({ vacuum: "auto", pruneEvictedArtifacts: true });
    } catch {
      // Auto-compaction is best-effort housekeeping; never fail a completed turn.
    }
  }
}

type LeaseHolder = Readonly<{ opId: string; name: string; indeterminate: boolean }>;

function writeLease(root: string): string {
  return `workspace:write:${root}`;
}

/** A failure that looks like a sandbox denial gets the reason spelled out (the failure itself stands). */
function withConfinementNote(result: ProcessRunResult, workspaceRoot: string): ProcessRunResult {
  if (result.code === 0 || !CONFINEMENT_DENIAL.test(result.stderr)) return result;
  const note = `[kernel] write confinement is on: writes outside ${workspaceRoot} are denied, which may be why this failed. `
    + "/confine off lifts it.";
  return { ...result, stderr: `${result.stderr}\n${note}` };
}

function withQueueNote(result: ProcessRunResult, holder: LeaseHolder): ProcessRunResult {
  const note = `[kernel] queued behind ${holder.opId} (${holder.name}) for the workspace write lease`;
  return { ...result, stderr: result.stderr.length > 0 ? `${note}\n${result.stderr}` : note };
}

function isBenignCancelRace(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { name?: unknown; reason?: unknown };
  return record.name === "OperationNotActiveError"
    && (record.reason === "not_found" || record.reason === "already_completed");
}

function realpathOr(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

export function sanitizeId(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized.slice(0, 64) : "session";
}

/**
 * Shared storage reaper for XioCode session domains (live session or closed offline prune).
 * Reaps domain-owned expired artifacts plus finished/expired fork trees and unretained background logs,
 * while strictly preserving unsettled `TX_COMMITTING` crash barriers, lease-holding forks, and live runs,
 * then runs crash-consistent SQLite journal compaction + WAL checkpoint (`ExecutionDomain.compactJournal`).
 */
export function pruneDomainStorage(input: Readonly<{
  domain: ExecutionDomain;
  domainPath: string;
  maxAgeMs?: number;
  nowMs?: number;
  activeRunIds?: readonly (string | undefined)[];
  protectedOpIds?: ReadonlySet<string>;
  protectedLogPaths?: ReadonlySet<string>;
  compactJournal?: boolean;
  minRetainedOperations?: number;
  maxRetainedOperations?: number;
  vacuum?: boolean | "auto";
}>): KernelSessionPruneResult {
  const maxAgeMs = Math.max(0, input.maxAgeMs ?? DEFAULT_ARTIFACT_MAX_AGE_MS);
  const now = input.nowMs ?? Date.now();
  let freedBytes = 0;

  const artifactsDir = path.join(input.domainPath, "artifacts");
  const artifactSizes = new Map<string, number>();
  if (fs.existsSync(artifactsDir)) {
    for (const entry of fs.readdirSync(artifactsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.resolve(artifactsDir, entry.name);
      try {
        artifactSizes.set(fullPath, fs.lstatSync(fullPath).size);
      } catch {}
    }
  }

  const artRes = input.domain.pruneArtifacts({ olderThanMs: maxAgeMs, nowMs: now });
  for (const deletedPath of artRes.deleted) {
    freedBytes += artifactSizes.get(path.resolve(deletedPath)) ?? 0;
  }

  let deletedForks = 0;
  const forksDir = path.join(input.domainPath, "forks");
  if (fs.existsSync(forksDir)) {
    const store = input.domain.getStore();
    const activeRuns = new Set(
      (input.activeRunIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    // Protect forkPath / forkRoot / redo sourceRoot for any unsettled TX_COMMITTING barrier
    // as well as any fork directory currently holding an active or indeterminate resource lease.
    const protectedForkRoots = new Set<string>();
    const txBegunDirs = new Map<string, string[]>();
    const pendingTxDirs = new Map<string, string[]>();
    for (const ev of store.getJournalEvents(input.domain.domainId, 0, Number.MAX_SAFE_INTEGER, [
      "TX_BEGUN",
      "TX_COMMITTING",
      "TX_COMMITTED",
      "TX_ABORTED",
    ])) {
      const txId = typeof ev.payload.txId === "string" ? ev.payload.txId : undefined;
      if (!txId) continue;
      if (ev.type === "TX_BEGUN") {
        const dirs: string[] = [];
        if (typeof ev.payload.forkPath === "string") dirs.push(realpathOr(path.resolve(ev.payload.forkPath)));
        if (typeof ev.payload.forkRoot === "string") dirs.push(realpathOr(path.resolve(ev.payload.forkRoot)));
        txBegunDirs.set(txId, dirs);
      } else if (ev.type === "TX_COMMITTING") {
        const dirs = [...(txBegunDirs.get(txId) ?? [])];
        if (typeof ev.payload.sourceRoot === "string") dirs.push(realpathOr(path.resolve(ev.payload.sourceRoot)));
        pendingTxDirs.set(txId, dirs);
      } else if (ev.type === "TX_COMMITTED" || ev.type === "TX_ABORTED") {
        pendingTxDirs.delete(txId);
      }
    }
    for (const dirs of pendingTxDirs.values()) {
      for (const d of dirs) protectedForkRoots.add(d);
    }
    for (const resource of input.domain.getAllocatedResources().keys()) {
      if (resource.startsWith("workspace:write:")) {
        protectedForkRoots.add(realpathOr(path.resolve(resource.slice("workspace:write:".length))));
      } else if (resource.startsWith("workspace:service:")) {
        protectedForkRoots.add(realpathOr(path.resolve(resource.slice("workspace:service:".length))));
      }
    }

    for (const entry of fs.readdirSync(forksDir, { withFileTypes: true })) {
      const forkPath = path.join(forksDir, entry.name);
      const resolvedForkPath = realpathOr(path.resolve(forkPath));
      try {
        let protectedByBarrierOrLease = false;
        for (const protectedRoot of protectedForkRoots) {
          if (
            protectedRoot === resolvedForkPath
            || protectedRoot.startsWith(`${resolvedForkPath}${path.sep}`)
            || resolvedForkPath.startsWith(`${protectedRoot}${path.sep}`)
          ) {
            protectedByBarrierOrLease = true;
            break;
          }
        }
        if (protectedByBarrierOrLease) continue;

        const st = fs.lstatSync(forkPath);
        const events = store.getTransactionEvents(input.domain.domainId, entry.name);
        const beginEvt = events.find((e) => e.type === "TX_BEGUN");
        const hasEnded = events.some((e) => e.type === "TX_COMMITTED" || e.type === "TX_ABORTED");
        const hasUnfinishedCommit = !hasEnded && events.some((e) => e.type === "TX_COMMITTING");
        if (hasUnfinishedCommit) continue;
        const isCurrentRun = beginEvt?.runId !== undefined && activeRuns.has(beginEvt.runId);
        const orphaned = hasEnded || (!isCurrentRun && (maxAgeMs === 0 || now - st.mtimeMs >= maxAgeMs));
        if (!orphaned) continue;
        freedBytes += pathSizeBytes(forkPath);
        fs.rmSync(forkPath, { recursive: true, force: true });
        deletedForks += 1;
      } catch {}
    }
  }

  let deletedLogs = 0;
  const bgDir = path.join(input.domainPath, "background");
  if (fs.existsSync(bgDir)) {
    for (const entry of fs.readdirSync(bgDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.resolve(bgDir, entry.name);
      if (input.protectedLogPaths?.has(fullPath)) continue;
      try {
        const st = fs.lstatSync(fullPath);
        if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
        fs.rmSync(fullPath, { force: true });
        deletedLogs += 1;
        freedBytes += st.size;
      } catch {}
    }
  }

  let journalCompaction: JournalCompactionResult | undefined;
  if (input.compactJournal !== false && !input.domain.isClosed() && !input.domain.isDomainFenced()) {
    const protectedArtifactPaths = input.protectedLogPaths
      ? new Set([...input.protectedLogPaths].map((p) => realpathOr(path.resolve(p))))
      : undefined;
    journalCompaction = input.domain.compactJournal({
      maxAgeMs,
      nowMs: now,
      ...(input.minRetainedOperations !== undefined ? { minRetainedOperations: input.minRetainedOperations } : {}),
      ...(input.maxRetainedOperations !== undefined ? { maxRetainedOperations: input.maxRetainedOperations } : {}),
      ...(input.vacuum !== undefined ? { vacuum: input.vacuum } : {}),
      ...(input.protectedOpIds ? { protectedOpIds: input.protectedOpIds } : {}),
      ...(protectedArtifactPaths ? { protectedArtifactPaths } : {}),
      preserveLatestEventTypes: [GOAL_FACT_TYPE],
      pruneEvictedArtifacts: true,
    });
    const dbBefore = journalCompaction.dbSizeBeforeBytes + journalCompaction.walSizeBeforeBytes;
    const dbAfter = journalCompaction.dbSizeAfterBytes + journalCompaction.walSizeAfterBytes;
    if (dbBefore > dbAfter) {
      freedBytes += dbBefore - dbAfter;
    }
  }

  return {
    deletedArtifacts: artRes.deleted.length,
    deletedForks,
    deletedLogs,
    freedBytes,
    ...(journalCompaction ? { journalCompaction } : {}),
  };
}

function pathSizeBytes(targetPath: string): number {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isFile() || st.isSymbolicLink()) return st.size;
    if (!st.isDirectory()) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += pathSizeBytes(path.join(targetPath, entry.name));
    }
    return total;
  } catch {
    return 0;
  }
}
