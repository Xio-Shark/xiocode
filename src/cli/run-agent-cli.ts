import path from "node:path";
import { lstat, stat } from "node:fs/promises";

import { WorktreeSandbox } from "../../extensions/xio-sandbox/src/worktree-sandbox.ts";
import { refreshPriceCatalog } from "../runtime/pricing-catalog.ts";
import { runSession } from "../runtime/session.ts";
import { resolveCodexPolicy } from "../runtime/sandbox-policy.ts";
import { buildReviewPrompt } from "../runtime/review.ts";
import { loadCliImageFile } from "../runtime/tools/image-input.ts";
import {
  migrateSensitiveLocalState,
  resolveSensitiveLocalStatePaths,
} from "../runtime/private-fs.ts";
import { CliUsageError, shouldUseInk } from "./cli-args.ts";
import { resolveCliModelOverride, runSessionWithCodexOptions } from "./codex-commands.ts";
import { prepareLaunch } from "./launch.ts";
import { createSessionStore, resolveResume } from "./session-resume.ts";
import { recoverStoredSession } from "../runtime/session-recovery.ts";
import { createTimelineRecorder } from "../runtime/session-timeline.ts";

import type { SessionOptions } from "../runtime/session.ts";
import type { SessionMetadata, SessionStore, StoredSession } from "../runtime/session-store.ts";
import { SessionLeaseConflictError } from "../runtime/session-store.ts";
import type { XioArgs } from "./cli-args.ts";
import type { LaunchPlan } from "./launch.ts";

export type RunAgentCliOptions = Readonly<{
  /**
   * Early interactive boot (no Ink) started from entry so first_frame can land
   * before session/sandbox imports. Handed off to the Ink shell in runInkSession.
   */
  earlyBoot?: import("../tui/early-boot.ts").EarlyBootHandle;
  /** Background npm update check started from entry (never blocks first_frame). */
  updateNotice?: Promise<string | null>;
}>;

export async function runAgentCli(
  xioArgs: XioArgs,
  write: (chunk: string) => void,
  options: RunAgentCliOptions = {},
): Promise<number> {
  await migrateSensitiveLocalState(resolveSensitiveLocalStatePaths(process.env));
  const store = createSessionStore(process.env);
  if (xioArgs.resume?.action === "delete") {
    options.earlyBoot?.unmount();
    const releaseLease = await store.acquireLease(xioArgs.resume.id);
    try {
      await deleteStoredSession(store, xioArgs.resume.id);
    } finally {
      await releaseLease();
    }
    write(`Deleted session ${xioArgs.resume.id}\n`);
    return 0;
  }
  if (xioArgs.resume?.action === "prune") {
    options.earlyBoot?.unmount();
    return pruneUnusedSessions(store, { apply: xioArgs.resume.apply, write });
  }

  let cwd = process.cwd();
  if (xioArgs.cwdOverride) {
    cwd = path.resolve(cwd, xioArgs.cwdOverride);
    const info = await stat(cwd).catch(() => undefined);
    if (!info?.isDirectory()) {
      throw new CliUsageError(`--cd directory does not exist or is not a directory: ${xioArgs.cwdOverride}`, 2);
    }
  }
  const wantInk = shouldUseInk(
    xioArgs,
    {
      stdinIsTTY: process.stdin.isTTY,
      stdoutIsTTY: process.stdout.isTTY,
    },
    process.env,
  );
  // Prefer entry-started early boot; otherwise start now (still before prepareLaunch).
  let earlyBoot = options.earlyBoot;
  if (wantInk && xioArgs.resume?.action !== "list" && !earlyBoot) {
    const { startEarlyBoot } = await import("../tui/early-boot.ts");
    earlyBoot = startEarlyBoot({ cwd, env: process.env });
    await earlyBoot.firstFrameReady();
  }
  earlyBoot?.setStatus("loading session…");

  try {
    // Resolve git root once for resume lookup + prepareLaunch (no duplicate provenance git).
    const gitRoot = await WorktreeSandbox.tryResolveMainRoot(cwd);
    const mainRoot = gitRoot ?? path.resolve(cwd);
    const stored = await loadRequestedSession({ xioArgs, mainRoot, store });
    if (xioArgs.resume?.action === "list" && !stored) {
      earlyBoot?.unmount();
      return 0;
    }
    const recovered = recoverStoredSession(stored);
    const sessionId = stored?.metadata.id ?? store.createId();
    const releaseLease = await store.acquireLease(sessionId);
    try {
      earlyBoot?.setStatus("preparing workspace…");
      const launch = await launchStoredSession({
        cwd,
        env: process.env,
        sessionId,
        recovered,
        gitRoot,
        runtimeExtensionEnabled: xioArgs.runtimeExtensionEnabled,
        allowDirty: xioArgs.allowDirty,
      });
      const exitCode = await runPreparedLaunch({
        xioArgs,
        launch,
        store,
        stored,
        recovered,
        sessionId,
        earlyBoot,
        updateNotice: options.updateNotice,
      });
      if (!stored) await discardUnusedSession(store, sessionId);
      return exitCode;
    } finally {
      await releaseLease();
    }
  } catch (error) {
    earlyBoot?.unmount();
    throw error;
  }
}

async function loadRequestedSession(input: Readonly<{
  xioArgs: XioArgs;
  mainRoot: string;
  store: SessionStore;
}>): Promise<StoredSession | undefined> {
  return resolveResume({
    store: input.store,
    request: input.xioArgs.resume,
    mainRoot: input.mainRoot,
    select: async (sessions) => (await import("../tui/session-picker.ts")).runSessionPicker(sessions),
  });
}

/**
 * Prepares the workspace for a (possibly resumed) session: reattaches a
 * recoverable worktree and validates its checkpoint. Shared by the CLI and
 * the web console so both start sessions the same way.
 */
export async function launchStoredSession(input: Readonly<{
  cwd: string;
  env: NodeJS.ProcessEnv;
  sessionId: string;
  recovered?: ReturnType<typeof recoverStoredSession>;
  gitRoot?: string | null;
  runtimeExtensionEnabled?: boolean;
  allowDirty?: boolean;
}>): Promise<LaunchPlan> {
  const { recovered } = input;
  // Prices are reference data for the cost readout; never block the first frame on them.
  void refreshPriceCatalog({ env: input.env });
  const launch = await prepareLaunch(input.cwd, input.env, {
    runtimeExtensionEnabled: input.runtimeExtensionEnabled,
    allowDirty: input.allowDirty,
    sessionId: recovered && !recovered.filesRecoverable ? undefined : input.sessionId,
    resumeWorkspace: recovered?.filesRecoverable ? recovered.workspace : undefined,
    gitRoot: input.gitRoot,
  });
  if (launch.worktree && recovered?.filesRecoverable && recovered.execution?.checkpoint) {
    await WorktreeSandbox.validateCheckpoint(launch.worktree, recovered.execution.checkpoint);
  }
  return launch;
}

async function runPreparedLaunch(input: Readonly<{
  xioArgs: XioArgs;
  launch: LaunchPlan;
  store: SessionStore;
  stored?: StoredSession;
  recovered?: ReturnType<typeof recoverStoredSession>;
  sessionId: string;
  earlyBoot?: import("../tui/early-boot.ts").EarlyBootHandle;
  updateNotice?: Promise<string | null>;
}>): Promise<number> {
  let effectivePrompt = input.xioArgs.promptOnce ?? (
    input.xioArgs.goal && !shouldUseInk(input.xioArgs, undefined, input.launch.env ?? process.env)
      ? input.xioArgs.goal
      : undefined
  );

  if (input.xioArgs.subcommand === "review") {
    const bundle = await buildReviewPrompt(
      input.launch.cwd,
      input.xioArgs.reviewTarget ?? { kind: "uncommitted" },
      effectivePrompt,
    );
    if (bundle.empty) {
      input.earlyBoot?.unmount();
      if (input.xioArgs.outputLastMessage) {
        const { writeOutputLastMessageFile } = await import("./codex-commands.ts");
        await writeOutputLastMessageFile(input.launch.cwd, input.xioArgs.outputLastMessage, "No changes to review.\n");
      }
      process.stdout.write(`No changes to review (${bundle.label}).\n`);
      return 0;
    }
    effectivePrompt = bundle.prompt;
  }

  const promptImages = input.xioArgs.images && input.xioArgs.images.length > 0
    ? await Promise.all(input.xioArgs.images.map((p) => loadCliImageFile(input.launch.cwd, p)))
    : undefined;

  const codexPolicy = resolveCodexPolicy({
    sandboxMode: input.xioArgs.sandboxMode,
    approvalPolicy: input.xioArgs.approvalPolicy,
    fullAuto: input.xioArgs.fullAuto,
    allowHighRisk: input.xioArgs.allowHighRisk,
    configuredAllowHighRisk: input.launch.runtimeConfig.permissions?.allowHighRisk,
  });

  const modelOverride = resolveCliModelOverride(
    input.launch.runtimeConfig,
    restoredModel(input.stored),
    input.xioArgs.model,
    input.xioArgs.provider,
  );

  const sessionOptions = createLaunchSessionOptions({
    launch: input.launch,
    store: input.store,
    stored: input.stored,
    recovered: input.recovered,
    sessionId: input.sessionId,
    promptOnce: effectivePrompt,
    promptImages,
    modelOverride,
    thinkingLevel: input.xioArgs.thinkingLevel,
    sandboxMode: input.xioArgs.sandboxMode ?? (input.xioArgs.fullAuto ? "workspace-write" : undefined),
    permissionMode: (input.xioArgs.sandboxMode || input.xioArgs.approvalPolicy || input.xioArgs.fullAuto)
      ? codexPolicy.permissionMode
      : undefined,
    autoAllowConfined: codexPolicy.autoAllowConfined,
    ephemeral: input.xioArgs.ephemeral,
    outputFormat: input.xioArgs.outputFormat,
    allowHighRisk: input.xioArgs.allowHighRisk || codexPolicy.allowHighRisk,
    persistentGoal: (input.xioArgs.persistent || input.xioArgs.goal)
      ? {
          enabled: true,
          ...(input.xioArgs.goal ? { title: input.xioArgs.goal, description: input.xioArgs.goal } : {}),
          ...(input.xioArgs.maxRounds !== undefined ? { maxRounds: input.xioArgs.maxRounds } : {}),
          ...(input.xioArgs.deadlineMinutes !== undefined ? { deadlineMinutes: input.xioArgs.deadlineMinutes } : {}),
          ...(input.xioArgs.maxCostUsd !== undefined ? { maxCostUsd: input.xioArgs.maxCostUsd } : {}),
        }
      : undefined,
  });
  const inkEnv = input.launch.env ?? process.env;
  if (shouldUseInk(
    input.xioArgs,
    {
      stdinIsTTY: process.stdin.isTTY,
      stdoutIsTTY: process.stdout.isTTY,
    },
    inkEnv,
  )) {
    const recentSessions = input.stored
      ? undefined
      : import("../tui/welcome.ts").then(({ loadRecentSessions }) => loadRecentSessions(input.store, {
        mainRoot: input.launch.mainRoot,
        currentId: input.sessionId,
      }));
    return (await import("../tui/run-ink-session.ts")).runInkSession({
      ...sessionOptions,
      earlyBoot: input.earlyBoot,
      updateNotice: input.updateNotice,
      recentSessions,
    });
  }
  input.earlyBoot?.unmount();
  void deliverUpdateNotice(input.updateNotice, (message) => {
    process.stderr.write(`${message}\n`);
  });
  if (input.xioArgs.outputSchema || input.xioArgs.outputLastMessage) {
    return runSessionWithCodexOptions(sessionOptions, {
      cwd: input.launch.cwd,
      ...(input.xioArgs.outputSchema ? { outputSchemaPath: input.xioArgs.outputSchema } : {}),
      ...(input.xioArgs.outputLastMessage ? { outputLastMessagePath: input.xioArgs.outputLastMessage } : {}),
    });
  }
  return runSession(sessionOptions);
}

/** Session options for a prepared launch: persistence, recovery state and extensions. */
export function createLaunchSessionOptions(input: Readonly<{
  launch: LaunchPlan;
  store: SessionStore;
  stored?: StoredSession;
  recovered?: ReturnType<typeof recoverStoredSession>;
  sessionId: string;
  promptOnce?: string;
  promptImages?: SessionOptions["promptImages"];
  modelOverride?: SessionOptions["model"];
  thinkingLevel?: SessionOptions["thinkingLevel"];
  sandboxMode?: SessionOptions["sandboxMode"];
  permissionMode?: SessionOptions["permissionMode"];
  autoAllowConfined?: boolean;
  ephemeral?: boolean;
  outputFormat?: SessionOptions["outputFormat"];
  allowHighRisk?: boolean;
  persistentGoal?: SessionOptions["persistentGoal"];
}>): SessionOptions {
  return {
    cwd: input.launch.cwd,
    workspaceRoot: input.launch.cwd,
    runtimeConfig: input.launch.runtimeConfig,
    env: input.launch.env,
    secretEnvironment: input.launch.secretEnvironment,
    promptOnce: input.promptOnce,
    ...(input.promptImages ? { promptImages: input.promptImages } : {}),
    outputFormat: input.outputFormat,
    sessionId: input.sessionId,
    // Direct mode snapshots the repository (git root); worktree mode its worktree.
    kernelWorkspaceRoot: input.launch.worktree ? input.launch.cwd : input.launch.mainRoot,
    allowHighRisk: input.allowHighRisk,
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
    ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(input.autoAllowConfined ? { autoAllowConfined: true } : {}),
    sessionStart: input.launch.sessionStart,
    initialMessages: input.recovered?.messages ?? input.stored?.messages,
    initialExecution: input.recovered?.execution,
    initialGoal: input.recovered?.goal ?? input.stored?.goal,
    ...(input.persistentGoal ? { persistentGoal: input.persistentGoal } : {}),
    model: input.modelOverride ?? restoredModel(input.stored),
    onRuntimeEvent: input.ephemeral ? undefined : createTimelineRecorder(input.store, input.sessionId),
    onSessionSnapshot: input.ephemeral
      ? undefined
      : (snapshot) => input.store.save({
          id: input.sessionId,
          model: snapshot.model,
          cwd: input.launch.cwd,
          mainRoot: input.launch.mainRoot,
          worktreePath: input.launch.worktree?.worktreePath,
          messages: snapshot.messages,
          workspace: input.launch.worktree ? {
            mode: "worktree",
            lifecycle: snapshot.workspaceLifecycle ?? "active",
            main_root: input.launch.worktree.mainRoot,
            worktree_path: input.launch.worktree.worktreePath,
            branch: input.launch.worktree.branch,
            base_ref: input.launch.worktree.baseRef,
            baseline_tree: input.launch.worktree.baselineTree,
            repo_id: input.launch.worktree.repoId,
            session_id: input.launch.worktree.sessionId,
            epoch: input.recovered?.workspace?.epoch ?? 0,
          } : {
            mode: "main",
            lifecycle: snapshot.workspaceLifecycle ?? "active",
            main_root: input.launch.mainRoot,
            epoch: input.recovered?.workspace?.epoch ?? 0,
          },
          execution: snapshot.execution,
          createdAt: input.stored?.metadata.created_at,
          durability: snapshot.durability ?? "snapshot",
          ...(snapshot.goal !== undefined ? { goal: snapshot.goal } : {}),
          ...(snapshot.compaction ? { compaction: snapshot.compaction } : {}),
        }).then(() => undefined),
    registerExtensions: createExtensionRegistrar(input.launch),
  };
}

function deliverUpdateNotice(
  notice: Promise<string | null> | undefined,
  deliver: (message: string) => void,
): void {
  if (!notice) return;
  void notice.then((message) => {
    if (message) deliver(message);
  }).catch(() => undefined);
}

function restoredModel(stored: StoredSession | undefined): SessionOptions["model"] {
  if (!stored) return undefined;
  return {
    provider: stored.metadata.model.provider,
    id: stored.metadata.model.id,
    name: stored.metadata.model.id,
  };
}

/** Worktree lifecycles in which the worktree is already gone, so deleting the session loses nothing. */
const WORKTREE_GONE: ReadonlySet<string> = new Set(["merged", "discarded", "clean_removed"]);

/**
 * Deletes a new session that ended without a single prompt. Sessions are saved as
 * soon as they start, so quitting right away used to leave an empty entry in every
 * session list (and its kernel domain on disk). A worktree that still exists —
 * active or retained — is kept with its session: it may hold work.
 */
export async function discardUnusedSession(store: SessionStore, id: string): Promise<boolean> {
  const saved = await store.loadIfPresent(id);
  if (!saved || !isUnusedSession(saved)) return false;
  await deleteStoredSession(store, id);
  return true;
}

/** Never prompted, and no worktree left that could hold work. */
function isUnusedSession(saved: StoredSession): boolean {
  if (saved.messages.some((message) => message.role === "user")) return false;
  const workspace = saved.workspace;
  return !(workspace?.mode === "worktree" && !WORKTREE_GONE.has(workspace.lifecycle));
}

/**
 * `xio resume --prune`: the sessions older versions left behind without a prompt
 * (new ones are discarded on exit). Lists them; with `apply`, deletes each one
 * through deleteStoredSession under its lease. A session open in another process
 * is skipped, and so is any session with a worktree that still exists.
 */
export async function pruneUnusedSessions(
  store: SessionStore,
  options: Readonly<{ apply: boolean; write: (chunk: string) => void }>,
): Promise<number> {
  const candidates: SessionMetadata[] = [];
  for (const metadata of await store.list()) {
    const saved = await store.loadIfPresent(metadata.id);
    if (saved && isUnusedSession(saved)) candidates.push(metadata);
  }
  if (candidates.length === 0) {
    options.write("No sessions without a prompt.\n");
    return 0;
  }
  options.write(`${candidates.length} session(s) were never prompted:\n`);
  let deleted = 0;
  let failed = 0;
  for (const session of candidates) {
    const line = `  ${session.id}  ${session.created_at}  ${session.main_root}`;
    let releaseLease: () => Promise<void>;
    try {
      releaseLease = await store.acquireLease(session.id);
    } catch (error) {
      if (!(error instanceof SessionLeaseConflictError)) throw error;
      options.write(`${line}  skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      continue;
    }
    try {
      // Eligibility is checked under the lease: another turn may have finished
      // after the listing, and legacy metadata may still point to a worktree.
      const saved = await store.loadIfPresent(session.id);
      if (!saved || !isUnusedSession(saved)) {
        options.write(`${line}  skipped: session changed\n`);
        continue;
      }
      const worktreePath = saved.workspace?.worktree_path ?? saved.metadata.worktree_path;
      if (worktreePath) {
        try {
          await lstat(worktreePath);
          options.write(`${line}  skipped: worktree exists\n`);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (options.apply) {
        await deleteStoredSession(store, session.id);
        deleted += 1;
      }
      options.write(`${line}${options.apply ? "  deleted" : ""}\n`);
    } catch (error) {
      failed += 1;
      options.write(`${line}  not deleted: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      await releaseLease();
    }
  }
  options.write(options.apply
    ? `Deleted ${deleted} session(s)${failed > 0 ? `; ${failed} could not be deleted` : ""}.\n`
    : "Nothing was deleted. Run `xio resume --prune --yes` to delete them.\n");
  return failed > 0 ? 1 : 0;
}

/**
 * Delete session metadata only after associated Git resources are cleaned.
 * active/retained worktree sessions must remove the registered worktree, branch,
 * and checkpoint refs; identity mismatch fails closed without deleting metadata.
 */
export async function deleteStoredSession(store: SessionStore, id: string): Promise<void> {
  // A damaged session must stay deletable: load() failing (corrupt journal,
  // half-written directory) cannot block the only cleanup exit. Fall back to
  // removing the directory; worktree/checkpoint cleanup is skipped with a note.
  let stored;
  try {
    stored = await store.load(id);
  } catch (error) {
    process.stderr.write(
      `[warn] session ${id} is damaged (${error instanceof Error ? error.message : String(error)}); `
      + "removing its directory without worktree/checkpoint cleanup\n",
    );
    await store.remove(id);
    return;
  }
  const workspace = stored.workspace;

  if (workspace?.mode === "worktree" && workspace.session_id && workspace.main_root) {
    try {
      const mainRoot = workspace.main_root;
      const sessionId = workspace.session_id;
      const lifecycle = workspace.lifecycle;

      if (lifecycle === "active" || lifecycle === "retained") {
        const session = {
          mainRoot,
          worktreePath: workspace.worktree_path,
          branch: workspace.branch,
          sessionId,
          repoId: workspace.repo_id,
          baseRef: workspace.base_ref,
          baselineTree: workspace.baseline_tree ?? "",
        };
        for (const [key, value] of Object.entries(session)) {
          if (key === "baselineTree") continue;
          if (!value) {
            throw new Error(`session delete refused: worktree identity incomplete (${key})`);
          }
        }
        // Attach validates repo id, path, branch, and registration — fail closed on mismatch.
        const attached = await WorktreeSandbox.attach(
          session as import("../../extensions/xio-sandbox/src/worktree-sandbox.ts").WorktreeSession,
        );
        await WorktreeSandbox.remove(attached, { force: true });
      }

      // All worktree sessions clear checkpoint refs before metadata deletion.
      await WorktreeSandbox.releaseSessionCheckpoints({ mainRoot, sessionId });
    } finally {
      // Those git commands ran outside any product session, through an ephemeral kernel
      // domain; closing it here removes that domain instead of leaving it on disk.
      const { closeEphemeralKernelSession } = await import("../runtime/process/kernel-process.ts");
      const refusal = await closeEphemeralKernelSession();
      if (refusal) process.stderr.write(`[warn] kernel session for cleanup did not close: ${refusal.message}\n`);
    }
  }

  await disposeKernelDomain(stored, id);
  await store.remove(id);
}

/** The session's kernel domain goes with it, including its snapshot refs in the repository. */
async function disposeKernelDomain(stored: StoredSession, id: string): Promise<void> {
  const workspace = stored.workspace;
  const kernelRoot = workspace?.mode === "worktree" ? workspace.worktree_path : workspace?.main_root;
  if (!kernelRoot) return;
  const { disposeSessionDomain } = await import("../runtime/process/kernel-process.ts");
  const outcome = await disposeSessionDomain({ sessionId: id, workspaceRoot: kernelRoot });
  if (outcome.kind === "kept") {
    process.stderr.write(`[warn] kept the kernel domain of session ${id}: ${outcome.reason} (see \`xio kernel status\`)\n`);
  }
}

function createExtensionRegistrar(launch: LaunchPlan): SessionOptions["registerExtensions"] {
  if (!launch.runtimeExtensionEnabled) return undefined;
  return async (api) => {
    process.env.XIO_RUNTIME_CONFIG = launch.runtimeConfigPath;
    const { registerRuntimeFromConfig } = await import("./xio-extension.ts");
    const secrets = launch.secretEnvironment;
    await registerRuntimeFromConfig(api, launch.runtimeConfig, {
      workspaceCwd: launch.cwd,
      home: process.env.HOME,
      childEnv: secrets.buildChildEnv(launch.env, {
        extraNames: launch.runtimeConfig.tools?.childEnv ?? [],
      }),
      redactPayload: (value) => secrets.redactProjection(value),
      resolveEnvReference: (name) => secrets.resolveExplicitReference(name),
      registerSecretValue: (value) => secrets.registerKnownValue(value),
      knownSecretValues: () => secrets.knownSecretValues(),
    });
  };
}
