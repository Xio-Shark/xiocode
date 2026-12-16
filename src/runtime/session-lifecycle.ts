import { MergeGate } from "../../extensions/xio-sandbox/src/index.ts";
import { runAgentLoop } from "./agent-loop.ts";
import { ContextCompactionController, SessionHistory, isContextCompactionError } from "./context-compaction.ts";
import type { GoalDriver, SingleTurnRunResult } from "./goal/driver.ts";
import { ExtensionHost } from "./extension-host.ts";
import { createStdoutSessionUiSink } from "./session-ui.ts";
import { sumTokenUsage } from "./usage.ts";
import { toKernelAcceptance } from "./kernel-binding.ts";
import type { HarnessController } from "./harness/admission.ts";

import type { XioVerifyConfig } from "../cli/config-parser.ts";
import type { PreparedSession } from "./session.ts";
import type { SessionUiSink } from "./session-ui.ts";
import type { WorktreeDisposition, AskFn, RollbackResult } from "../../extensions/xio-sandbox/src/merge-gate.ts";
import type { DurableTurnCheckpoint, TurnCheckpoint } from "../../extensions/xio-sandbox/src/worktree-sandbox.ts";
import type { DoneContract } from "./verify/done-contract.ts";
import type { AgentLoopCheckpoint } from "./agent-loop.ts";
import type { ChatMessage, LlmClient, ModelInfo, TokenUsage } from "./types.ts";
import type { LiveConfigView } from "./harness/turn-snapshot.ts";

export function createSessionHost(
  model: ModelInfo,
  sink: SessionUiSink = createStdoutSessionUiSink(),
  initialThinkingLevel?: import("./types.ts").ThinkingLevel,
): ExtensionHost {
  return new ExtensionHost({
    initialModel: model,
    initialThinkingLevel,
    ui: {
      notify(message, level) {
        sink.notify?.(message, level);
      },
      setStatus(key, text) {
        sink.setStatus?.(key, text);
      },
      setWidget(key, content, options) {
        sink.setWidget?.(key, content, options);
      },
    },
  });
}

/** Shared guidance for worktree-only commands invoked in direct mode (no sandbox). */
function directModeHint(command: string, directAlternative: string): string {
  return [
    `${command} needs the worktree sandbox, which is off in this session (files are edited in place).`,
    "Enable it: set `[worktree] enabled = true` in ~/.xiocode/config.toml, then restart xio.",
    directAlternative,
  ].join("\n");
}

export function registerMergeCommand(
  host: ExtensionHost,
  mergeGate: MergeGate | undefined,
  ask: (question: string) => Promise<boolean>,
  sink: SessionUiSink = createStdoutSessionUiSink(),
): void {
  host.registerCommand("merge", {
    description: "Show worktree diff and merge into the main tree after confirmation (worktree mode).",
    group: "session",
    weight: 80,
    handler: async () => {
      if (!mergeGate) {
        return directModeHint(
          "merge",
          "In direct mode, edits already land in the main tree — review and commit with git (e.g. `git diff`, `git commit`).",
        );
      }
      const result = await mergeGate.promptMerge(ask, (message) => sink.notify?.(message));
      if ("skipped" in result) return "merge skipped";
      return result.ok ? result.summary : result.error;
    },
  });
}

/**
 * Direct-mode stand-in for xio-sandbox's /sandbox, which is only registered
 * when a worktree session exists. Answers with guidance instead of letting the
 * host throw "unknown command: sandbox".
 */
export function registerSandboxFallbackCommand(host: ExtensionHost): void {
  host.registerCommand("sandbox", {
    description: "Show XioCode worktree sandbox status (worktree mode).",
    group: "session",
    weight: 70,
    handler: async () =>
      directModeHint(
        "sandbox",
        "In direct mode there is no sandbox worktree — inspect state with git (e.g. `git status`).",
      ),
  });
}

export type RollbackGate = Readonly<{
  captureTurnCheckpoint?: () => Promise<DurableTurnCheckpoint>;
  promptRollback: (ask: AskFn, notify?: (message: string) => void) => Promise<RollbackResult>;
  promptRollbackTurn: (ask: AskFn, notify?: (message: string) => void) => Promise<RollbackResult>;
}>;

export function registerRollbackCommand(
  host: ExtensionHost,
  rollbackGate: RollbackGate | undefined,
  ask: (question: string) => Promise<boolean>,
  sink: SessionUiSink = createStdoutSessionUiSink(),
  onRollbackSuccess?: (input: Readonly<{ kind: "session" | "turn"; summary: string }>) => Promise<void> | void,
): void {
  host.registerCommand("rollback", {
    description: "Discard session or turn file changes (worktree or direct git mode).",
    group: "common",
    weight: 80,
    handler: async (args) => {
      if (!rollbackGate) {
        return directModeHint(
          "rollback",
          "In direct mode without a git repository, file rollback is unavailable. Initialize git to enable turn and session checkpoints.",
        );
      }
      if (String(args ?? "").trim() === "turn") {
        const result = await rollbackGate.promptRollbackTurn(ask, (message) => sink.notify?.(message));
        if (result.ok && result.skipped !== true) {
          await onRollbackSuccess?.({ kind: "turn", summary: result.summary ?? "turn rollback" });
        }
        return result.summary;
      }
      const result = await rollbackGate.promptRollback(ask, (message) => sink.notify?.(message));
      if (result.ok && result.skipped !== true) {
        await onRollbackSuccess?.({ kind: "session", summary: result.summary ?? "session rollback" });
      }
      return result.summary;
    },
  });
}

export function createPromptRunner(options: Readonly<{
  host: ExtensionHost;
  /** Prefer getters so /model hot-switch rebuilds take effect next turn. */
  client?: LlmClient;
  model?: ModelInfo;
  providerApi?: string;
  getClient?: () => LlmClient;
  getModel?: () => ModelInfo;
  getProviderApi?: () => string;
  maxTurns?: number;
  /** Identical tool+args consecutive cap; 0 disables. Default from agent-loop. */
  repeatToolLimit?: number;
  doneContract?: DoneContract;
  resolveDoneContract?: import("./agent-loop-types.ts").AgentLoopOptions["resolveDoneContract"];
  /** Scrubbed env for done-contract verifier children. */
  doneContractEnv?: NodeJS.ProcessEnv;
  /** Project secrets out of UI tool results (SessionStore keeps raw history). */
  redactOutbound?: <T>(value: T) => T;
  verify: XioVerifyConfig;
  parallelToolCalls?: boolean;
  getParallelToolCalls?: () => boolean;
  maxSessionMessages?: number;
  getSignal?: () => AbortSignal | undefined;
  beforePrompt?: () => Promise<unknown> | unknown;
  /**
   * After automatic compaction, before the turn's prompt joins the history:
   * `messageCount` is the conversation the turn starts from (rewind point).
   */
  onTurnStart?: (info: Readonly<{ messageCount: number; prompt: string }>) => Promise<void> | void;
  sink?: SessionUiSink;
  history?: SessionHistory;
  contextCompaction?: ContextCompactionController;
  initialMessages?: readonly ChatMessage[];
  onMessagesChanged?: (messages: readonly ChatMessage[]) => Promise<void> | void;
  onCheckpoint?: (checkpoint: AgentLoopCheckpoint) => Promise<void> | void;
  /** Optional current run id for post-failure private-regress nudge. */
  getRunId?: () => Promise<string | undefined> | string | undefined;
  /**
   * Optional failure-signal capture offer (post-settle only).
   * When set, replaces the text-only hint for turn_failed / hard_steer.
   */
  failureCapture?: Readonly<{
    maybeOffer: (input: Readonly<{
      turnId: string;
      signal: "turn_failed" | "hard_steer" | "rollback";
      runId?: string;
    }>) => Promise<void>;
  }>;
  /** Kernel Run per turn (begin before the loop, end with the turn's outcome + done contract). */
  kernelTurn?: import("./kernel-binding.ts").KernelTurnHooks;
  /** Optional RuntimeEvent.v1 bus (stream-json / multi-sink). */
  runtimeEvents?: import("./events/types.ts").RuntimeEventEmitter;
  steerMailbox?: import("./steer.ts").SteerMailbox;
  immunityStore?: import("./immunity/index.ts").ImmunityStore;
  repoId?: string;
  /** Fresh AbortSignal after hard-steer abort (must not reuse aborted controller). */
  resetSignal?: () => AbortSignal | undefined;
  /**
   * Harness admission + settle. When set, structural prompts refuse while busy
   * and waitForIdle drains pending listener work after the run.
   */
  harness?: HarnessController;
  /**
   * When false, freeze TurnSnapshot once per agent-loop segment (rollback).
   * Default true: rebuild snapshot before each provider request from live getters.
   */
  turnSnapshot?: boolean;
  /**
   * When true, start tools as soon as complete tool_calls arrive on the provider
   * stream. Default false (post-completion batch).
   */
  streamingTools?: boolean;
  getStreamingTools?: () => boolean;
  /** Per tool_result spill budget (chars). */
  toolResultMaxChars?: number;
  getToolResultMaxChars?: () => number | undefined;
  /** Microcompact keep-last-N tool rounds. */
  toolResultKeepRounds?: number;
  /** Spill directory resolver (run tool-results preferred). */
  getToolResultSpillDir?: () => Promise<string | undefined> | string | undefined;
  /** Optional Persistent Mode multi-round goal driver. */
  goalDriver?: GoalDriver;
  /** Optional resolver for provider-native persistent reasoning settings. */
  getPersistentReasoning?: import("./agent-loop-types.ts").AgentLoopOptions["getPersistentReasoning"];
}>): PreparedSession["runPrompt"] {
  const sink = options.sink ?? createStdoutSessionUiSink();
  const history = options.history ?? new SessionHistory({
    initialMessages: options.initialMessages,
    persist: options.onMessagesChanged,
  });
  const getClient = options.getClient ?? (() => {
    if (!options.client) throw new Error("createPromptRunner requires client or getClient");
    return options.client;
  });
  const getModel = options.getModel ?? (() => {
    if (!options.model) throw new Error("createPromptRunner requires model or getModel");
    return options.model;
  });
  const getProviderApi = options.getProviderApi ?? (() => {
    if (!options.providerApi) throw new Error("createPromptRunner requires providerApi or getProviderApi");
    return options.providerApi;
  });

  const executeSingleTurn = async (
    prompt: string,
    turnImages?: readonly import("./types.ts").ImageAttachment[],
  ): Promise<SingleTurnRunResult> => {
      await options.beforePrompt?.();
      let compactionUsage: TokenUsage | undefined;
      if (options.contextCompaction?.needsAutomaticCompaction()) {
        const compacted = await options.contextCompaction.compact(
          "automatic",
          undefined,
          options.getSignal?.(),
        );
        if (compacted.compacted) compactionUsage = compacted.usage;
      }

      await options.onTurnStart?.({ messageCount: history.length, prompt });
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      options.kernelTurn?.begin(turnId);
      /** The loop's latest save point: the only copy of the prompt if the loop throws. */
      let lastCheckpointMessages: readonly ChatMessage[] | undefined;
      try {
        let nextPrompt = prompt;
        let totalTurns = 0;
        let totalToolCalls = 0;
        let totalToolErrors = 0;
        const usages: TokenUsage[] = compactionUsage ? [compactionUsage] : [];
        let lastText = "";
        let lastSuccess = true;
        let lastCancelled = false;
        let sawHardSteer = false;
        let lastDoneContract = undefined as import("./verify/done-contract.ts").DoneContractResult | undefined;

        const getLiveConfig = (): LiveConfigView => {
          const model = getModel();
          return {
            model,
            modelId: model.id,
            providerName: model.provider,
            providerApi: getProviderApi(),
            client: getClient(),
            parallelToolCalls: options.getParallelToolCalls?.() ?? options.parallelToolCalls !== false,
            tools: options.host.listTools(),
          };
        };

        const onCheckpoint = async (checkpoint: AgentLoopCheckpoint): Promise<void> => {
          lastCheckpointMessages = checkpoint.messages;
          // Persist messages first (save-point ordering).
          await options.onCheckpoint?.(checkpoint);
          options.harness?.noteSavePoint({
            phase: checkpoint.phase,
            message_count: checkpoint.messages.length,
          });
          // Track event-bus async listeners so settle cannot return early.
          if (options.runtimeEvents) {
            options.harness?.trackSettle(options.runtimeEvents.flushPending());
          }
        };

        // Hard-steer continuation: abort → synthetic tool results in loop → inject → new loop.
        // Does not insert into the same in-flight provider stream body.
        for (let hop = 0; hop < 8; hop += 1) {
          const signal = hop === 0
            ? options.getSignal?.()
            : (options.resetSignal?.() ?? options.getSignal?.());
          const model = getModel();
          const result = await runAgentLoop(nextPrompt, {
            ...(hop === 0 && turnImages && turnImages.length > 0 ? { userImages: turnImages } : {}),
            host: options.host,
            client: getClient(),
            model: model.id,
            providerApi: getProviderApi(),
            providerName: model.provider,
            maxTurns: options.maxTurns,
            repeatToolLimit: options.repeatToolLimit,
            doneContract: options.doneContract,
            resolveDoneContract: options.resolveDoneContract,
            doneContractEnv: options.doneContractEnv,
            getPersistentReasoning: options.getPersistentReasoning,
            redactOutbound: options.redactOutbound,
            verifyRepairTurns: options.verify.repairTurns,
            parallelToolCalls: options.getParallelToolCalls?.() ?? options.parallelToolCalls,
            priorMessages: history.getMessages(),
            maxSessionMessages: options.maxSessionMessages,
            signal,
            onAssistantDelta: (text) => sink.onAssistantDelta?.(text),
            onAssistantText: (text) => sink.onAssistantText?.(text),
            onThinkingDelta: (text) => sink.onThinkingDelta?.(text),
            onToolStart: (call) => sink.onToolStart?.(call),
            onToolEnd: (call, toolResult) => {
              const projected = options.redactOutbound
                ? options.redactOutbound(toolResult)
                : toolResult;
              sink.onToolEnd?.(call, projected);
            },
            onCheckpoint,
            runtimeEvents: options.runtimeEvents,
            steerMailbox: options.steerMailbox,
            getLiveConfig,
            turnSnapshot: options.turnSnapshot,
            streamingTools: options.getStreamingTools?.() ?? options.streamingTools,
            toolResultMaxChars: options.getToolResultMaxChars?.() ?? options.toolResultMaxChars,
            toolResultKeepRounds: options.toolResultKeepRounds,
            toolResultSpillDir: await options.getToolResultSpillDir?.(),
          });
          await history.replace(result.messages);
          totalTurns += result.turns;
          totalToolCalls += result.toolCalls;
          totalToolErrors += result.toolErrors;
          usages.push(result.usage);
          lastText = result.finalText || lastText;
          lastSuccess = result.success;
          lastCancelled = result.cancelled === true;
          lastDoneContract = result.doneContract;

          if (result.hardSteerText && result.cancelled) {
            sawHardSteer = true;
            nextPrompt = result.hardSteerText;
            lastCancelled = false;
            if (options.immunityStore && options.repoId) {
              void options.immunityStore.recordHardSteer({
                repoId: options.repoId,
                text: result.hardSteerText,
              }).catch(() => undefined);
            }
            continue;
          }
          break;
        }

        options.kernelTurn?.end({
          status: lastCancelled ? "cancelled" : lastSuccess ? "succeeded" : "failed",
          ...(lastDoneContract ? { acceptance: toKernelAcceptance(lastDoneContract) } : {}),
        });
        if (lastCancelled) {
          sink.onCancelled?.();
        }
        if (lastDoneContract && !lastDoneContract.passed) {
          sink.onDoneContract?.(lastDoneContract.summary);
        } else if (lastDoneContract?.results.some((item) => item.evidence?.reused || item.evidence?.previous)) {
          // Shown by the harness, next to the reply: the model does not get to word its own evidence.
          sink.onEvidence?.(lastDoneContract.summary);
        }

        // Post-settle only: never offer while a provider stream / tool batch is in flight.
        const runId = await options.getRunId?.();
        if (options.failureCapture) {
          if (sawHardSteer) {
            await options.failureCapture.maybeOffer({ turnId, signal: "hard_steer", runId });
          } else if (!lastSuccess && !lastCancelled) {
            await options.failureCapture.maybeOffer({ turnId, signal: "turn_failed", runId });
          }
        } else if (!lastSuccess && !lastCancelled) {
          sink.notify?.(formatRegressCaptureHint(runId), "info");
        }
        return {
          text: lastText,
          success: lastSuccess,
          turns: totalTurns,
          toolCalls: totalToolCalls,
          toolErrors: totalToolErrors,
          usage: sumTokenUsage(usages),
          cancelled: lastCancelled,
          doneContract: lastDoneContract,
        };
      } catch (error) {
        options.kernelTurn?.end({ status: "failed" });
        if (lastCheckpointMessages) {
          // Without this the history keeps the pre-turn conversation, and the next
          // persist (next turn, or worktree finalize) overwrites the saved prompt.
          try {
            await history.replace(keepFailedTurn(lastCheckpointMessages, error));
          } catch (persistError) {
            sink.notify?.(
              `The failed turn's prompt could not be saved: ${
                persistError instanceof Error ? persistError.message : String(persistError)
              }`,
              "warning",
            );
          }
        }
        if (!isContextCompactionError(error)) {
          const runId = await options.getRunId?.();
          if (options.failureCapture) {
            await options.failureCapture.maybeOffer({ turnId, signal: "turn_failed", runId });
          } else {
            sink.notify?.(formatRegressCaptureHint(runId), "info");
          }
        }
        throw error;
      }
  };

  return async (prompt, runOptions) => {
    // Phase switch before first await (admission invariant).
    options.harness?.begin("prompt");
    try {
      if (options.goalDriver) {
        const res = await options.goalDriver.run(
          prompt,
          (nextPrompt) => executeSingleTurn(nextPrompt, nextPrompt === prompt ? runOptions?.images : undefined),
        );
        return {
          text: res.text,
          success: res.success,
          turns: res.turns,
          toolCalls: res.toolCalls,
          toolErrors: res.toolErrors,
          usage: res.usage,
          ...(res.cancelled !== undefined ? { cancelled: res.cancelled } : {}),
        };
      }
      const single = await executeSingleTurn(prompt, runOptions?.images);
      return {
        text: single.text,
        success: single.success,
        turns: single.turns,
        toolCalls: single.toolCalls,
        toolErrors: single.toolErrors,
        usage: single.usage,
        ...(single.cancelled !== undefined ? { cancelled: single.cancelled } : {}),
      };
    } finally {
      await options.harness?.end();
    }
  };
}

const FAILED_TURN_DETAIL_MAX = 500;

/**
 * History to keep for a turn that threw: the conversation as of its last save point,
 * minus a tool batch whose results never all arrived (no provider accepts that),
 * plus an assistant note saying the turn failed, so resuming shows the prompt and why
 * it has no answer.
 */
export function keepFailedTurn(messages: readonly ChatMessage[], error: unknown): ChatMessage[] {
  const kept = [...messages];
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const calls = kept[index]!.toolCalls;
    if (kept[index]!.role !== "assistant" || !calls?.length) continue;
    const answered = new Set(kept.slice(index + 1).map((message) => message.toolCallId));
    if (!calls.every((call) => answered.has(call.id))) kept.length = index;
    break;
  }
  const detail = (error instanceof Error ? error.message : String(error)).slice(0, FAILED_TURN_DETAIL_MAX);
  kept.push({ role: "assistant", content: `(turn failed before a reply: ${detail})` });
  return kept;
}

/** Single-line post-failure nudge toward private regression capture (no auto-prompt). */
export function formatRegressCaptureHint(runId?: string): string {
  const base = "hint: capture private regression — /regress  or  xio regress capture --last";
  if (!runId || runId === "none") return base;
  return `${base}  (run=${runId})`;
}

export function createSessionCloser(options: Readonly<{
  host: ExtensionHost;
  mergeGate?: MergeGate;
  ask: (question: string) => Promise<boolean>;
  retainOnReject: boolean;
  sink?: SessionUiSink;
  onFinalized?: (disposition: WorktreeDisposition) => Promise<void> | void;
  onClosed?: () => void;
  /** Runs last, after `session_end` listeners (e.g. MCP services) have shut down. */
  afterClosed?: () => Promise<void> | void;
}>): PreparedSession["close"] {
  const sink = options.sink ?? createStdoutSessionUiSink();
  return async () => {
    await options.host.emit("session_end", {});
    if (options.mergeGate) {
      const disposition = await options.mergeGate.finalizeSession(
        options.ask,
        { retainOnReject: options.retainOnReject },
        (message) => sink.notify?.(message),
        options.onFinalized,
      );
      void disposition;
    }
    options.onClosed?.();
    await options.afterClosed?.();
  };
}
