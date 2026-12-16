import type { ExtensionHost } from "./extension-host.ts";
import type {
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
  LlmClient,
  ProviderToolChoice,
  ProviderToolChoiceScope,
  ToolCallEvent,
  ToolDefinition,
  ToolExecuteResult,
  TurnEndOutcome,
  TurnEndPayload,
  TurnEndToolResultSummary,
} from "./types.ts";
import { assertMessageBudget } from "./context-compaction.ts";
import { FileWriteQueue } from "./file-write-queue.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./system-prompt.ts";
import { getCachedProviderTools } from "./providers/tool-schema-cache.ts";
import { emptyTokenUsage, sumTokenUsage } from "./usage.ts";
import { formatDoneContractFeedback, runDoneContract } from "./verify/done-contract.ts";
import { isWriteSerialTool, toolSerialQueueKey, StreamingToolScheduler } from "./streaming-tool-scheduler.ts";
import { SerialQueue } from "./serial-queue.ts";
import { applyToolResultBudgetInPlace } from "./tool-result-budget.ts";

import type { TokenUsage } from "./types.ts";
import type { DoneContract, DoneContractResult } from "./verify/done-contract.ts";
import type { RuntimeEventEmitter } from "./events/types.ts";
import {
  formatFollowUpUserMessage,
  formatSteerUserMessage,
  type SteerMailbox,
} from "./steer.ts";
import {
  createTurnSnapshot,
  type LiveConfigView,
  type TurnSnapshot,
} from "./harness/turn-snapshot.ts";
const DEFAULT_MAX_SESSION_MESSAGES = 80;
/** Per user-prompt agent↔model turns (provider requests). Configurable via general.max_turns. */
export const DEFAULT_MAX_TURNS = 24;
/**
 * Block identical tool name+args after this many consecutive executions.
 * 0 disables. Configurable via general.repeat_tool_limit.
 */
export const DEFAULT_REPEAT_TOOL_LIMIT = 3;

import type {
  AgentLoopCheckpoint,
  AgentLoopOptions,
  AgentLoopResult,
  LoopProgress,
  SegmentResult,
  TurnToolCollector,
} from "./agent-loop-types.ts";

import {
  appendInterruptedResults,
  appendToolResult,
  asRecord,
  blockedToolCallResult,
  createRepeatToolGuard,
  executeToolCall,
  interruptedToolResult,
  isAbortError,
  publishCheckpoint,
  recordTurnToolResult,
  type RepeatToolGuard,
} from "./tool-executor.ts";

export type {
  AgentLoopCheckpoint,
  AgentLoopOptions,
  AgentLoopResult,
};

export async function runAgentLoop(userPrompt: string, options: AgentLoopOptions): Promise<AgentLoopResult> {
  const resumedMessages = options.resumeFrom ? restoreProviderCheckpoint(options) : undefined;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const verifyRepairTurns = options.verifyRepairTurns ?? 3;
  const repeatToolLimit = options.repeatToolLimit ?? DEFAULT_REPEAT_TOOL_LIMIT;
  let systemPrompt = resumedMessages?.find((message) => message.role === "system")?.content
    ?? options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  options.host.setSystemPrompt(systemPrompt);
  const turnIndex = options.turnIndex ?? (resumedMessages
    ? Math.max(1, deriveTurnIndex(resumedMessages) - 1)
    : deriveTurnIndex(options.priorMessages));
  const toolCollector: TurnToolCollector = { results: [] };
  const bus = options.runtimeEvents;
  const turnId = `turn-${turnIndex}`;
  bus?.setTurnId(turnId);
  // First emission on a fresh bus is run.start (seq 0); multi-prompt reuses bus → skip.
  if (bus && bus.peekSeq() === 0) {
    bus.emit("run.start", { model: options.model });
  }

  const beforeStart = await options.host.emit("before_agent_start", {
    prompt: userPrompt,
    systemPrompt,
    tools: options.host.listTools().map((tool) => ({ name: tool.name })),
  });
  for (const result of beforeStart) {
    const record = asRecord(result);
    if (typeof record?.systemPrompt === "string" && record.systemPrompt.length > 0) {
      systemPrompt = record.systemPrompt;
      options.host.setSystemPrompt(systemPrompt);
    }
  }

  bus?.emit("turn.start", { prompt: userPrompt, turnIndex });
  const turnStart = await options.host.emit("turn_start", { prompt: userPrompt });
  const injectedContext = collectTurnStartContext(turnStart);

  const messages = resumedMessages ?? buildMessages({
    userPrompt,
    ...(options.userImages && options.userImages.length > 0 ? { userImages: options.userImages } : {}),
    systemPrompt,
    injectedContext,
    priorMessages: options.priorMessages,
    maxSessionMessages: Math.max(4, options.maxSessionMessages ?? DEFAULT_MAX_SESSION_MESSAGES),
  });
  if (resumedMessages) assertMessageBudget(messages, Math.max(4, options.maxSessionMessages ?? DEFAULT_MAX_SESSION_MESSAGES));
  await publishCheckpoint(options, { phase: "turn_started", messages });

  if (options.signal?.aborted) {
    const hardSteer = options.steerMailbox?.takeHard();
    if (!hardSteer) {
      discardFollowUpsOnAbort(options, "abort");
    }
    const cancelledPayload = {
      turnIndex,
      prompt: userPrompt,
      message: null as null,
      toolResults: toolCollector.results,
      outcome: "cancelled" as const,
      error_class: "abort",
    };
    await emitTurnEnd(options, cancelledPayload);
    bus?.emit("cancel", { phase: "before_provider", turnIndex });
    if (hardSteer) {
      bus?.emit("steer.applied", { mode: "hard", text: hardSteer.text, id: hardSteer.id });
    }
    bus?.emit("run.end", {
      success: false,
      cancelled: true,
      turns: 0,
      hard_steer: hardSteer !== undefined,
    });
    await emitCancelledEnd(options, undefined);
    return {
      messages,
      finalText: "",
      success: false,
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      usage: emptyTokenUsage(),
      cancelled: true,
      ...(hardSteer ? { hardSteerText: hardSteer.text } : {}),
    };
  }

  const progress = await runSegments(messages, options, {
    maxTurns,
    repairTurns: verifyRepairTurns,
    repeatToolLimit,
    toolCollector,
  });
  await publishCheckpoint(options, { phase: "turn_complete", messages });

  const hardSteer = progress.cancelled ? options.steerMailbox?.takeHard() : undefined;
  if (progress.cancelled && !hardSteer) {
    discardFollowUpsOnAbort(options, "abort");
  }
  const success = progress.cancelled
    ? false
    : progress.doneContract
      ? progress.doneContract.passed
      : true;
  const outcome = resolveTurnOutcome({
    cancelled: progress.cancelled === true,
    success,
  });
  const turnEndPayload = {
    turnIndex,
    prompt: userPrompt,
    message: progress.finalText.length > 0 ? { content: progress.finalText } : null,
    toolResults: progress.toolResults,
    outcome,
    ...(outcome === "cancelled" ? { error_class: "abort" } : {}),
  };
  await emitTurnEnd(options, turnEndPayload);
  if (outcome === "cancelled") {
    bus?.emit("cancel", { phase: "turn", turnIndex });
  }
  if (hardSteer) {
    bus?.emit("steer.applied", { mode: "hard", text: hardSteer.text, id: hardSteer.id });
  }
  bus?.emit("run.end", {
    success,
    cancelled: progress.cancelled === true,
    turns: progress.turns,
    toolCalls: progress.toolCalls,
    hard_steer: hardSteer !== undefined,
  });
  await options.host.emit("agent_end", {
    doneContract: progress.doneContract,
    success,
    cancelled: progress.cancelled === true,
  });

  return {
    messages,
    finalText: progress.finalText,
    doneContract: progress.doneContract,
    success,
    turns: progress.turns,
    toolCalls: progress.toolCalls,
    toolErrors: progress.toolErrors,
    usage: sumTokenUsage(progress.usages),
    cancelled: progress.cancelled,
    ...(hardSteer ? { hardSteerText: hardSteer.text } : {}),
  };
}

/** 1-based: count prior user messages, then +1 for the current prompt. */
export function deriveTurnIndex(priorMessages?: readonly ChatMessage[]): number {
  if (!priorMessages || priorMessages.length === 0) {
    return 1;
  }
  let users = 0;
  for (const message of priorMessages) {
    if (message.role === "user") {
      users += 1;
    }
  }
  return users + 1;
}

function resolveTurnOutcome(input: Readonly<{ cancelled: boolean; success: boolean }>): TurnEndOutcome {
  if (input.cancelled) return "cancelled";
  if (!input.success) return "error";
  return "success";
}

async function emitTurnEnd(options: AgentLoopOptions, payload: TurnEndPayload): Promise<void> {
  options.runtimeEvents?.emit("turn.end", { ...payload });
  await options.host.emit("turn_end", payload);
}

function restoreProviderCheckpoint(options: AgentLoopOptions): ChatMessage[] {
  const checkpoint = options.resumeFrom!;
  if (options.priorMessages !== undefined) throw new Error("resumeFrom cannot be combined with priorMessages");
  if (checkpoint.phase !== "awaiting_provider" || checkpoint.pendingTools?.length) {
    throw new Error("resumeFrom requires an awaiting_provider checkpoint with no pending tools");
  }
  const pending: string[] = [];
  for (const message of checkpoint.messages) {
    if (pending.length > 0) {
      if (message.role !== "tool" || message.toolCallId !== pending.shift()) {
        throw new Error("resumeFrom contains an incomplete or misordered tool batch");
      }
    } else if (message.role === "tool") {
      throw new Error("resumeFrom contains an unmatched tool result");
    } else if (message.role === "assistant" && message.toolCalls) {
      pending.push(...message.toolCalls.map((call) => call.id));
    }
  }
  if (pending.length > 0 || !checkpoint.messages.some((message) => message.role === "user")) {
    throw new Error("resumeFrom requires a user prompt and complete tool batches");
  }
  return structuredClone(checkpoint.messages) as ChatMessage[];
}

function buildMessages(input: Readonly<{
  userPrompt: string;
  userImages?: readonly import("./types.ts").ImageAttachment[];
  systemPrompt: string;
  injectedContext: string;
  priorMessages?: readonly ChatMessage[];
  maxSessionMessages: number;
}>): ChatMessage[] {
  const userMessage: ChatMessage = {
    role: "user",
    content: input.userPrompt,
    ...(input.userImages && input.userImages.length > 0 ? { images: [...input.userImages] } : {}),
  };
  const prior = input.priorMessages ?? [];
  let messages: ChatMessage[];
  if (prior.length === 0) {
    messages = [
      { role: "system", content: input.systemPrompt },
      ...(input.injectedContext.length > 0
        ? [{ role: "system" as const, content: input.injectedContext }]
        : []),
      userMessage,
    ];
  } else {
    messages = [...prior];
    // Keep the first system prompt stable; refresh only when prior has no system.
    if (!messages.some((message) => message.role === "system")) {
      messages.unshift({ role: "system", content: input.systemPrompt });
    }
    if (input.injectedContext.length > 0) {
      messages.push({ role: "system", content: input.injectedContext });
    }
    messages.push(userMessage);
  }
  assertMessageBudget(messages, input.maxSessionMessages);
  return messages;
}

function collectTurnStartContext(results: readonly unknown[]): string {
  const parts: string[] = [];
  for (const result of results) {
    if (typeof result === "string" && result.trim().length > 0) {
      parts.push(result.trim());
      continue;
    }
    const record = asRecord(result);
    if (typeof record?.context === "string" && record.context.trim().length > 0) {
      parts.push(record.context.trim());
    }
  }
  return parts.join("\n\n");
}

async function emitCancelledEnd(options: AgentLoopOptions, doneContract: DoneContractResult | undefined): Promise<void> {
  await options.host.emit("agent_end", {
    doneContract,
    success: false,
    cancelled: true,
  });
}

async function runSegments(
  messages: ChatMessage[],
  options: AgentLoopOptions,
  budget: Readonly<{
    maxTurns: number;
    repairTurns: number;
    repeatToolLimit: number;
    toolCollector: TurnToolCollector;
  }>,
): Promise<LoopProgress> {
  const guard = createRepeatToolGuard(budget.repeatToolLimit);
  const primary = await runUntilIdle(messages, options, budget.maxTurns, guard, budget.toolCollector);
  if (primary.cancelled) {
    return primary;
  }
  const activeContract = options.doneContract ?? await options.resolveDoneContract?.(primary);
  if (!activeContract) {
    return primary;
  }
  const firstCheck = await runDoneContract(activeContract, {
    env: options.doneContractEnv,
  });
  const repairBudget = Math.min(budget.repairTurns, budget.maxTurns - primary.turns);
  if (firstCheck.passed || repairBudget <= 0) {
    return { ...primary, doneContract: firstCheck };
  }
  messages.push({ role: "user", content: formatDoneContractFeedback(firstCheck) });
  // Fresh guard for repair segment so verify feedback is not blocked by prior streaks.
  const repairGuard = createRepeatToolGuard(budget.repeatToolLimit);
  const repair = await runUntilIdle(messages, options, repairBudget, repairGuard, budget.toolCollector);
  return {
    turns: primary.turns + repair.turns,
    finalText: repair.finalText || primary.finalText,
    toolCalls: primary.toolCalls + repair.toolCalls,
    toolErrors: primary.toolErrors + repair.toolErrors,
    usages: [...primary.usages, ...repair.usages],
    cancelled: repair.cancelled,
    toolResults: budget.toolCollector.results,
    doneContract: repair.cancelled
      ? firstCheck
      : await runDoneContract(activeContract, { env: options.doneContractEnv }),
  };
}

async function runUntilIdle(
  messages: ChatMessage[],
  options: AgentLoopOptions,
  maxTurns: number,
  guard: RepeatToolGuard,
  toolCollector: TurnToolCollector,
): Promise<SegmentResult> {
  let finalText = "";
  let turns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  const usages: TokenUsage[] = [];
  /** When turnSnapshot=false, reuse one frozen snapshot for the whole segment. */
  let stickySnapshot: TurnSnapshot | undefined;
  for (; turns < maxTurns; turns += 1) {
    if (options.signal?.aborted) {
      return {
        turns,
        finalText,
        toolCalls,
        toolErrors,
        usages,
        cancelled: true,
        toolResults: toolCollector.results,
      };
    }
    const snapshot = resolveProviderSnapshot(options, stickySnapshot);
    if (options.turnSnapshot === false) {
      stickySnapshot = snapshot;
    }
    options.onTurnSnapshot?.(snapshot);
    let completion: ChatCompletionResponse;
    let streamingScheduler: StreamingToolScheduler | undefined;
    try {
      await publishCheckpoint(options, { phase: "awaiting_provider", messages });
      await maybeApplyToolResultBudget(messages, options);
      const streamHooks: RequestCompletionHooks | undefined = options.streamingTools
        ? {
          onToolCallsReady: (calls) => {
            if (streamingScheduler || calls.length === 0) return;
            streamingScheduler = startStreamingToolScheduler(options, calls, guard);
          },
        }
        : undefined;
      completion = await requestCompletion(messages, options, snapshot, streamHooks);
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        streamingScheduler?.abort("AbortSignal aborted");
        return {
          turns,
          finalText,
          toolCalls,
          toolErrors,
          usages,
          cancelled: true,
          toolResults: toolCollector.results,
        };
      }
      throw error;
    }
    const usage = completion.usage ?? emptyTokenUsage();
    usages.push(usage);

    if (completion.content) {
      options.onAssistantText?.(completion.content);
      // Non-stream complete path: surface final text as a single delta for event consumers.
      if (!snapshot.client.completeStream) {
        options.runtimeEvents?.emit("text.delta", { text: completion.content });
      }
      finalText = completion.content;
    }

    if (completion.toolCalls.length === 0) {
      messages.push({ role: "assistant", content: completion.content });
      await publishCheckpoint(options, { phase: "turn_complete", messages });
      turns += 1;
      // Soft steer at provider completion boundary (not mid-stream inject).
      if (applySoftSteers(messages, options)) {
        continue;
      }
      // Follow-up only when soft is empty and the loop would otherwise end.
      if (applyFollowUp(messages, options)) {
        continue;
      }
      break;
    }

    messages.push({
      role: "assistant",
      content: completion.content,
      toolCalls: completion.toolCalls,
    });
    await publishCheckpoint(options, {
      phase: "tool_batch_running",
      messages,
      pendingTools: completion.toolCalls.map(({ id, name }) => ({ id, name })),
    });

    // Fallback: non-stream complete() or stream without tool_calls_done before done.
    if (options.streamingTools && !streamingScheduler && completion.toolCalls.length > 0) {
      streamingScheduler = startStreamingToolScheduler(options, completion.toolCalls, guard);
    }

    const metrics = streamingScheduler
      ? await appendStreamingToolResults(messages, options, streamingScheduler, toolCollector)
      : await appendToolResults(messages, options, completion.toolCalls, guard, toolCollector);
    await maybeApplyToolResultBudget(messages, options);
    toolCalls += metrics.calls;
    toolErrors += metrics.errors;
    if (metrics.cancelled) {
      return {
        turns: turns + 1,
        finalText,
        toolCalls,
        toolErrors,
        usages,
        cancelled: true,
        toolResults: toolCollector.results,
      };
    }
    // Soft steer after tool batch — safe boundary.
    applySoftSteers(messages, options);
  }
  return {
    turns,
    finalText,
    toolCalls,
    toolErrors,
    usages,
    toolResults: toolCollector.results,
  };
}

/** @returns true when at least one soft steer was applied (caller should continue the loop). */
function applySoftSteers(messages: ChatMessage[], options: AgentLoopOptions): boolean {
  const soft = options.steerMailbox?.drainSoft() ?? [];
  if (soft.length === 0) return false;
  for (const request of soft) {
    messages.push({
      role: "user",
      content: formatSteerUserMessage(request.text, "soft"),
    });
    options.runtimeEvents?.emit("steer.applied", {
      mode: "soft",
      text: request.text,
      id: request.id,
    });
  }
  emitQueueUpdated(options);
  return true;
}

/**
 * Drain one follow-up at natural end (no tool calls + soft empty).
 * @returns true when a follow-up was applied (caller should continue the loop).
 */
function applyFollowUp(messages: ChatMessage[], options: AgentLoopOptions): boolean {
  // Soft already drained by caller; hard pending means abort/steer owns the path.
  if (options.steerMailbox?.hasHard()) return false;
  const next = options.steerMailbox?.takeFollowUp();
  if (!next) return false;
  messages.push({
    role: "user",
    content: formatFollowUpUserMessage(next.text),
  });
  options.runtimeEvents?.emit("follow_up.applied", {
    text: next.text,
    id: next.id,
  });
  emitQueueUpdated(options);
  return true;
}

function discardFollowUpsOnAbort(
  options: AgentLoopOptions,
  reason: "abort",
): void {
  const discarded = options.steerMailbox?.clearFollowUp() ?? [];
  for (const item of discarded) {
    options.runtimeEvents?.emit("follow_up.discarded", {
      text: item.text,
      id: item.id,
      reason,
    });
  }
  if (discarded.length > 0) {
    emitQueueUpdated(options);
  }
}

function emitQueueUpdated(options: AgentLoopOptions): void {
  const mailbox = options.steerMailbox;
  if (!mailbox) return;
  options.runtimeEvents?.emit("queue_updated", {
    soft: mailbox.list().filter((item) => item.mode === "soft").length,
    hard: mailbox.list().filter((item) => item.mode === "hard").length,
    follow_up: mailbox.listFollowUp().length,
  });
}

async function requestCompletion(
  messages: ChatMessage[],
  options: AgentLoopOptions,
  snapshot: TurnSnapshot,
  hooks?: RequestCompletionHooks,
): Promise<ChatCompletionResponse> {
  const { getGlobalTracer, classifyUnknownError } = await import("./perf/index.ts");
  const tracer = getGlobalTracer();
  const api = snapshot.providerApi;
  const registration = resolveRegistration(options, snapshot);
  const cached = getCachedProviderTools(api, snapshot.tools);
  const maxTokens = snapshot.maxTokens
    ?? registration?.models.find((model) => model.id === snapshot.modelId)?.maxTokens
    ?? registration?.models[0]?.maxTokens;
  const toolChoice = snapshot.toolChoice ?? registration?.toolChoice;
  const toolChoiceScope = snapshot.toolChoiceScope ?? registration?.toolChoiceScope;
  const requestSpan = tracer?.start("provider.request", {
    attrs: {
      model: snapshot.modelId,
      stream: Boolean(snapshot.client.completeStream),
      max_tokens: maxTokens ?? null,
      tool_choice: toolChoice ?? "unset",
      tool_schema_cache: cached.cache,
      snapshot_id: snapshot.id,
    },
  });
  options.runtimeEvents?.emit("provider.request", {
    model: snapshot.modelId,
    stream: Boolean(snapshot.client.completeStream),
    snapshot_id: snapshot.id,
  });
  const providerTools = cached.tools;
  const providerPayload = {
    model: snapshot.modelId,
    messages,
    tools: providerTools,
    parallelToolCalls: snapshot.parallelToolCalls,
    maxTokens,
    toolChoice,
    toolChoiceScope,
  };
  try {
    const enhanced = await options.host.emit("before_provider_request", { payload: providerPayload });
    const request = asRecord(enhanced.at(-1)) ?? providerPayload;
    const requestedModel = typeof request.model === "string" ? request.model : snapshot.modelId;
    const requestMessages = (Array.isArray(request.messages) ? request.messages : messages) as ChatMessage[];
    const requestTools = Array.isArray(request.tools) ? request.tools as typeof providerTools : providerTools;
    const parallelToolCalls = typeof request.parallelToolCalls === "boolean"
      ? request.parallelToolCalls
      : snapshot.parallelToolCalls;
    const requestMaxTokens = typeof request.maxTokens === "number" ? request.maxTokens : maxTokens;
    const requestToolChoice = (typeof request.toolChoice === "string"
      ? request.toolChoice
      : toolChoice) as ProviderToolChoice | undefined;
    const requestToolChoiceScope = (typeof request.toolChoiceScope === "string"
      ? request.toolChoiceScope
      : toolChoiceScope) as ProviderToolChoiceScope | undefined;

    const outboundMessages = options.redactOutbound
      ? options.redactOutbound(requestMessages)
      : requestMessages;
    const persistentReasoning = options.getPersistentReasoning?.();
    const completionRequest = {
      model: requestedModel,
      messages: outboundMessages,
      tools: requestTools,
      parallelToolCalls,
      thinkingLevel: options.host.getThinkingLevel(),
      ...(persistentReasoning !== undefined ? { persistentReasoning } : {}),
      maxTokens: requestMaxTokens,
      toolChoice: requestToolChoice,
      toolChoiceScope: requestToolChoiceScope,
    };

    let completion: ChatCompletionResponse;
    if (snapshot.client.completeStream) {
      completion = await consumeStream(
        snapshot.client,
        completionRequest,
        options,
        requestSpan?.span_id,
        hooks,
      );
    } else {
      const completionSpan = tracer?.start("provider.completion", { parentId: requestSpan?.span_id });
      try {
        completion = await snapshot.client.complete(completionRequest, { signal: options.signal });
        tracer?.end(completionSpan, "success", { usage: completion.usage ?? emptyTokenUsage() });
      } catch (error) {
        const classified = classifyUnknownError(error);
        tracer?.end(completionSpan, classified.outcome, { error_class: classified.error_class });
        throw error;
      }
    }

    await options.host.emit("provider_response", {
      providerApi: snapshot.providerApi,
      model: requestedModel,
      usage: completion.usage ?? emptyTokenUsage(),
    });
    tracer?.end(requestSpan, "success", {
      usage: completion.usage ?? emptyTokenUsage(),
      attrs: {
        tool_calls: completion.toolCalls.length,
        tool_schema_cache: cached.cache,
        max_tokens: requestMaxTokens ?? null,
        snapshot_id: snapshot.id,
      },
    });
    return completion;
  } catch (error) {
    const classified = classifyUnknownError(error);
    tracer?.end(requestSpan, classified.outcome, { error_class: classified.error_class });
    throw error;
  }
}

/**
 * Freeze live config for this provider request.
 * Live changes after this returns do not mutate the in-flight snapshot.
 */
function resolveProviderSnapshot(
  options: AgentLoopOptions,
  sticky: TurnSnapshot | undefined,
): TurnSnapshot {
  if (sticky) return sticky;
  const live = options.getLiveConfig?.() ?? liveConfigFromOptions(options);
  return createTurnSnapshot(live);
}

function liveConfigFromOptions(options: AgentLoopOptions): LiveConfigView {
  return {
    model: {
      provider: options.providerName ?? options.host.model?.provider ?? "unknown",
      id: options.model,
    },
    modelId: options.model,
    providerName: options.providerName ?? options.host.model?.provider,
    providerApi: options.providerApi ?? "unknown",
    client: options.client,
    parallelToolCalls: options.parallelToolCalls !== false,
    tools: options.host.listTools(),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
    ...(options.toolChoiceScope !== undefined ? { toolChoiceScope: options.toolChoiceScope } : {}),
  };
}

function resolveRegistration(options: AgentLoopOptions, snapshot?: TurnSnapshot) {
  const name = snapshot?.providerName ?? options.providerName ?? options.host.model?.provider;
  if (!name) return undefined;
  return options.host.getProvider(name);
}

type RequestCompletionHooks = Readonly<{
  /**
   * Fired when the provider stream yields a complete tool_calls set
   * (`tool_calls_done`, or `done` as fallback). May fire while the stream is
   * still open — callers can start execution immediately for overlap.
   */
  onToolCallsReady?: (calls: readonly ChatToolCall[]) => void;
}>;

async function maybeApplyToolResultBudget(
  messages: ChatMessage[],
  options: AgentLoopOptions,
): Promise<void> {
  if (options.toolResultMaxChars === undefined) return;
  await applyToolResultBudgetInPlace(messages, {
    maxChars: options.toolResultMaxChars,
    spillDir: options.toolResultSpillDir,
    keepToolRounds: options.toolResultKeepRounds,
  });
}

async function consumeStream(
  client: LlmClient,
  request: Parameters<LlmClient["complete"]>[0],
  options: AgentLoopOptions,
  parentSpanId?: string,
  hooks?: RequestCompletionHooks,
): Promise<ChatCompletionResponse> {
  if (!client.completeStream) {
    return client.complete(request, { signal: options.signal });
  }
  const { getGlobalTracer, classifyUnknownError } = await import("./perf/index.ts");
  const tracer = getGlobalTracer();
  const completionSpan = tracer?.start("provider.completion", { parentId: parentSpanId });
  let firstTokenSpan: ReturnType<NonNullable<typeof tracer>["start"]> | undefined = tracer?.start(
    "provider.first_token",
    { parentId: parentSpanId },
  );
  /** Independent of tracer so RuntimeEvent first_token still fires without a global tracer. */
  let firstTokenEmitted = false;
  let content = "";
  let toolCalls: ChatToolCall[] = [];
  let usage: TokenUsage = emptyTokenUsage();
  let raw: unknown;
  let sawDelta = false;
  let toolCallsReadyEmitted = false;

  const emitToolCallsReady = (calls: readonly ChatToolCall[]) => {
    if (toolCallsReadyEmitted || calls.length === 0) return;
    toolCallsReadyEmitted = true;
    hooks?.onToolCallsReady?.(calls);
  };

  const markFirstToken = (via?: string) => {
    if (firstTokenEmitted) return;
    firstTokenEmitted = true;
    if (firstTokenSpan) {
      tracer?.end(firstTokenSpan, "success", via ? { attrs: { via } } : undefined);
      firstTokenSpan = undefined;
    }
    options.runtimeEvents?.emit("provider.first_token", via ? { via } : {});
  };

  try {
    for await (const event of client.completeStream(request, { signal: options.signal })) {
      if (event.type === "thinking_delta") {
        options.onThinkingDelta?.(event.text);
        options.runtimeEvents?.emit("thinking.delta", { text: event.text });
      } else if (event.type === "text_delta") {
        markFirstToken();
        sawDelta = true;
        options.onAssistantDelta?.(event.text);
        options.runtimeEvents?.emit("text.delta", { text: event.text });
        content += event.text;
      } else if (event.type === "tool_calls_done") {
        markFirstToken("tool_calls");
        toolCalls = [...event.toolCalls];
        emitToolCallsReady(toolCalls);
      } else if (event.type === "usage") {
        usage = event.usage;
      } else if (event.type === "done") {
        if (!firstTokenEmitted) {
          markFirstToken("done");
        } else if (firstTokenSpan) {
          tracer?.end(firstTokenSpan, "success", { attrs: { via: "done" } });
          firstTokenSpan = undefined;
        }
        content = event.content;
        toolCalls = [...event.toolCalls];
        usage = event.usage;
        raw = event.raw;
        // Fallback when provider never emitted tool_calls_done.
        emitToolCallsReady(toolCalls);
        options.runtimeEvents?.emit("provider.done", { usage: event.usage });
      }
    }
    if (!sawDelta && content.length > 0) {
      options.onAssistantDelta?.(content);
    }
    if (firstTokenSpan) {
      tracer?.end(firstTokenSpan, "success", { attrs: { via: "empty" } });
    }
    tracer?.end(completionSpan, "success", { usage });
    return { content, toolCalls, usage, raw };
  } catch (error) {
    const classified = classifyUnknownError(error);
    if (firstTokenSpan) {
      tracer?.end(firstTokenSpan, classified.outcome, { error_class: classified.error_class });
    }
    tracer?.end(completionSpan, classified.outcome, { error_class: classified.error_class });
    throw error;
  }
}

function startStreamingToolScheduler(
  options: AgentLoopOptions,
  calls: readonly ChatToolCall[],
  guard: RepeatToolGuard,
): StreamingToolScheduler {
  const blocked = new Map<string, string>();
  for (const call of calls) {
    const reason = guard.consume(call);
    if (reason) blocked.set(call.id, reason);
  }

  const scheduler = new StreamingToolScheduler({
    execute: async (call, signal) => {
      const blockReason = blocked.get(call.id);
      if (blockReason) return blockedToolCallResult(blockReason);
      return executeToolCall(options.host, call, signal);
    },
    fileWriteQueue: options.fileWriteQueue,
    parallelToolCalls: options.parallelToolCalls,
    onToolStart: (call) => {
      options.onToolStart?.(call);
      options.runtimeEvents?.emit("tool.call", {
        toolCallId: call.id,
        toolName: call.name,
        args: call.arguments,
      });
    },
    onToolEnd: (call, result) => {
      options.onToolEnd?.(call, result);
    },
    signal: options.signal,
  });

  for (const call of calls) {
    scheduler.enqueue(call);
  }
  return scheduler;
}

async function appendStreamingToolResults(
  messages: ChatMessage[],
  options: AgentLoopOptions,
  scheduler: StreamingToolScheduler,
  toolCollector: TurnToolCollector,
): Promise<{ calls: number; errors: number; cancelled?: boolean }> {
  const { getGlobalTracer } = await import("./perf/index.ts");
  const tracer = getGlobalTracer();
  const batchSpan = tracer?.start("tool.batch", {
    attrs: {
      tools: scheduler.size,
      parallel: options.parallelToolCalls !== false,
      streaming: true,
    },
  });

  const ordered = await scheduler.waitAllOrdered();
  let errors = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const { call, result } = ordered[index]!;
    if (result.isError === true) errors += 1;
    appendToolResult(messages, call, result);
    recordTurnToolResult(toolCollector, call, result, options.runtimeEvents);
    await publishCheckpoint(options, {
      phase: "tool_batch_running",
      messages,
      pendingTools: ordered.slice(index + 1).map(({ call: pending }) => ({
        id: pending.id,
        name: pending.name,
      })),
    });
  }

  const cancelled = options.signal?.aborted === true || scheduler.aborted;
  tracer?.end(batchSpan, cancelled ? "cancelled" : "success", {
    attrs: { tools: ordered.length, errors, streaming: true },
    ...(cancelled ? { error_class: "abort" } : {}),
  });
  options.runtimeEvents?.emit("tool.batch", {
    ...batchConcurrencyMetrics(ordered.map(({ call }) => call)),
    errors,
    parallel: options.parallelToolCalls !== false,
    streaming: true,
    cancelled,
  });
  return {
    calls: ordered.length,
    errors,
    cancelled,
  };
}

async function appendToolResults(
  messages: ChatMessage[],
  options: AgentLoopOptions,
  calls: readonly ChatToolCall[],
  guard: RepeatToolGuard,
  toolCollector: TurnToolCollector,
): Promise<{ calls: number; errors: number; cancelled?: boolean }> {
  if (options.signal?.aborted) {
    return { calls: 0, errors: 0, cancelled: true };
  }

  const { getGlobalTracer } = await import("./perf/index.ts");
  const tracer = getGlobalTracer();
  const batchSpan = tracer?.start("tool.batch", {
    attrs: { tools: calls.length, parallel: options.parallelToolCalls !== false },
  });

  // Consume fingerprints in declaration order so parallel batches still count consecutive dups.
  const blocked = new Map<number, string>();
  for (let index = 0; index < calls.length; index += 1) {
    const reason = guard.consume(calls[index]!);
    if (reason) blocked.set(index, reason);
  }

  const parallel = options.parallelToolCalls !== false;
  const results: ToolExecuteResult[] = new Array(calls.length);
  let errors = 0;

  if (!parallel || calls.length <= 1) {
    for (let index = 0; index < calls.length; index += 1) {
      if (options.signal?.aborted) {
        await appendInterruptedResults(messages, options, calls.slice(index), toolCollector);
        tracer?.end(batchSpan, "cancelled", { error_class: "abort", attrs: { tools: calls.length } });
        return { calls: index, errors: errors + calls.length - index, cancelled: true };
      }
      const call = calls[index]!;
      options.onToolStart?.(call);
      options.runtimeEvents?.emit("tool.call", {
        toolCallId: call.id,
        toolName: call.name,
        args: call.arguments,
      });
      const blockReason = blocked.get(index);
      const result = blockReason
        ? blockedToolCallResult(blockReason)
        : await executeToolCall(options.host, call, options.signal);
      results[index] = result;
      if (result.isError === true) {
        errors += 1;
      }
      options.onToolEnd?.(call, result);
      appendToolResult(messages, call, result);
      recordTurnToolResult(toolCollector, call, result, options.runtimeEvents);
      await publishCheckpoint(options, {
        phase: "tool_batch_running",
        messages,
        pendingTools: calls.slice(index + 1).map(({ id, name }) => ({ id, name })),
      });
    }
  } else {
    // Per-resource serialization: different files may run concurrently; same
    // realpath waits. Browser-driver MCP calls share one ordered family queue.
    const writeQueue = options.fileWriteQueue ?? new FileWriteQueue();
    const familyQueue = new SerialQueue();

    await Promise.all(calls.map(async (call, index) => {
      if (options.signal?.aborted) {
        results[index] = {
          content: [{ type: "text", text: "tool cancelled: AbortSignal aborted" }],
          isError: true,
        };
        return;
      }

      const run = async (): Promise<ToolExecuteResult> => {
        options.onToolStart?.(call);
        options.runtimeEvents?.emit("tool.call", {
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments,
        });
        const blockReason = blocked.get(index);
        const result = blockReason
          ? blockedToolCallResult(blockReason)
          : await executeToolCall(options.host, call, options.signal);
        options.onToolEnd?.(call, result);
        return result;
      };

      const familyKey = toolSerialQueueKey(call);
      if (familyKey !== undefined) {
        results[index] = await (isWriteSerialTool(call.name) ? writeQueue : familyQueue).run(
          familyKey,
          run,
        );
        return;
      }

      // read / grep / glob / bash (and unknown non-write tools) run concurrently
      results[index] = await run();
    }));

    for (const result of results) {
      if (result?.isError === true) {
        errors += 1;
      }
    }
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]!;
      const result = results[index] ?? interruptedToolResult(call);
      appendToolResult(messages, call, result);
      recordTurnToolResult(toolCollector, call, result, options.runtimeEvents);
      await publishCheckpoint(options, {
        phase: "tool_batch_running",
        messages,
        pendingTools: calls.slice(index + 1).map(({ id, name }) => ({ id, name })),
      });
    }
  }

  const cancelled = options.signal?.aborted === true;
  tracer?.end(batchSpan, cancelled ? "cancelled" : "success", {
    attrs: { tools: calls.length, errors },
    ...(cancelled ? { error_class: "abort" } : {}),
  });
  options.runtimeEvents?.emit("tool.batch", {
    ...batchConcurrencyMetrics(calls),
    errors,
    parallel,
    streaming: false,
    cancelled,
  });
  return {
    calls: calls.length,
    errors,
    cancelled,
  };
}

/**
 * Batch shape for `tool.batch`: how many calls shared one round trip, and how many of those
 * share a serial queue (file path / browser family) so product metrics can tell "submitted
 * together" apart from "actually ran concurrently" — without arguments or results.
 */
export function batchConcurrencyMetrics(calls: readonly ChatToolCall[]): {
  tools: number;
  concurrent: number;
  serialized: number;
} {
  const groups = new Map<string, number>();
  let concurrent = 0;
  for (const call of calls) {
    const key = toolSerialQueueKey(call);
    if (key === undefined) {
      concurrent += 1;
      continue;
    }
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  let serialized = 0;
  for (const size of groups.values()) {
    if (size > 1) serialized += size;
  }
  return { tools: calls.length, concurrent, serialized };
}

export {
  toolCallFingerprint,
  stripUnknownToolArgs,
  executeToolCall,
  createRepeatToolGuard,
  type RepeatToolGuard,
} from "./tool-executor.ts";
