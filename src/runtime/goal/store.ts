import { GOAL_FACT_TYPE, kernelSessionIfAvailable, type KernelSession } from "../process/index.ts";
import type { RuntimeEventEmitter } from "../events/types.ts";
import {
  DEFAULT_GOAL_PERSISTENT_CONFIG,
  isGoalTerminal,
  type GoalPersistentConfig,
  type GoalState,
  type GoalStatus,
} from "./types.ts";

export type GoalStoreOptions = Readonly<{
  workspaceRoot: string;
  config?: GoalPersistentConfig;
  runtimeEvents?: RuntimeEventEmitter;
  onGoalChanged?: (goal: GoalState | undefined) => Promise<void> | void;
  initialGoal?: GoalState;
  getKernelSession?: () => Promise<KernelSession | undefined>;
}>;

export type CreateGoalInput = Readonly<{
  title: string;
  description?: string;
  acceptanceCriteria?: readonly string[];
  maxRounds?: number;
  deadlineMinutes?: number;
  maxCostUsd?: number;
  armed?: boolean;
}>;

export type UpdateGoalToolInput = Readonly<{
  status?: GoalStatus;
  progressSummary?: string;
  blockedReason?: string;
  title?: string;
  description?: string;
  acceptanceCriteria?: readonly string[];
}>;

export type UpdateGoalToolResult = Readonly<{
  goal: GoalState;
  autoBlocked: boolean;
  completionDeferred: boolean;
  remainingBlockerRetries: number;
}>;

function computeDeadlineIso(deadlineMinutes: number | undefined, nowMs: number): string | undefined {
  if (deadlineMinutes === undefined || !Number.isFinite(deadlineMinutes) || deadlineMinutes <= 0) {
    return undefined;
  }
  return new Date(nowMs + Math.round(deadlineMinutes * 60_000)).toISOString();
}

function makeGoalId(nowMs: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `goal-${nowMs.toString(36)}-${rand}`;
}

export class GoalStore {
  readonly #workspaceRoot: string;
  readonly #config: GoalPersistentConfig;
  readonly #runtimeEvents?: RuntimeEventEmitter;
  readonly #onGoalChanged?: (goal: GoalState | undefined) => Promise<void> | void;
  readonly #getKernelSession: () => Promise<KernelSession | undefined>;
  readonly #now: () => number;

  #goal: GoalState | undefined;
  #persistentArmedForNextTurn = false;
  #progressVersion = 0;

  constructor(options: GoalStoreOptions & Readonly<{ now?: () => number }>) {
    this.#workspaceRoot = options.workspaceRoot;
    this.#config = options.config ?? DEFAULT_GOAL_PERSISTENT_CONFIG;
    this.#runtimeEvents = options.runtimeEvents;
    this.#onGoalChanged = options.onGoalChanged;
    this.#getKernelSession = options.getKernelSession ?? (() => kernelSessionIfAvailable(this.#workspaceRoot));
    this.#now = options.now ?? (() => Date.now());
    if (options.initialGoal) {
      this.#goal = disarmGoalSnapshot(options.initialGoal);
    }
    this.#persistentArmedForNextTurn = this.#config.enabled;
  }

  get config(): GoalPersistentConfig {
    return this.#config;
  }

  get(): GoalState | undefined {
    return this.#goal;
  }

  getProgressVersion(): number {
    return this.#progressVersion;
  }

  isPersistentNextTurn(): boolean {
    return this.#persistentArmedForNextTurn;
  }

  setPersistentNextTurn(enabled: boolean): void {
    this.#persistentArmedForNextTurn = enabled;
  }

  /** True when a non-terminal goal is armed OR persistent toggle is armed for the next prompt. */
  isArmed(): boolean {
    if (this.#goal) {
      return this.#goal.armed && !isGoalTerminal(this.#goal.status) && this.#goal.status !== "paused";
    }
    return this.#persistentArmedForNextTurn;
  }

  hasArmedGoal(): boolean {
    return Boolean(this.#goal && this.#goal.armed && !isGoalTerminal(this.#goal.status) && this.#goal.status !== "paused");
  }

  async create(input: CreateGoalInput): Promise<GoalState> {
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const maxRounds = Math.max(1, Math.floor(input.maxRounds ?? this.#config.defaultMaxRounds));
    const deadlineAt = computeDeadlineIso(
      input.deadlineMinutes ?? this.#config.defaultDeadlineMinutes,
      nowMs,
    );
    const maxCostUsd = input.maxCostUsd ?? this.#config.defaultMaxCostUsd;
    const goal: GoalState = {
      id: makeGoalId(nowMs),
      title: input.title.trim() || "Autonomous Goal",
      description: (input.description ?? input.title).trim(),
      acceptanceCriteria: [...(input.acceptanceCriteria ?? [])],
      status: "active",
      armed: input.armed ?? true,
      round: 0,
      consecutiveBlockedRounds: 0,
      consecutiveNoProgressRounds: 0,
      budget: {
        maxRounds,
        ...(deadlineAt ? { deadlineAt } : {}),
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.#progressVersion += 1;
    await this.#commit(goal);
    return goal;
  }

  async ensureArmedForPrompt(prompt: string): Promise<GoalState> {
    const existing = this.#goal;
    if (existing && existing.armed && !isGoalTerminal(existing.status) && existing.status !== "paused") {
      return existing;
    }
    const title = prompt.trim().split(/\r?\n/, 1)[0]!.slice(0, 120) || "Persistent Task";
    return this.create({
      title,
      description: prompt.trim(),
      armed: true,
    });
  }

  async startRound(): Promise<GoalState> {
    const current = this.#requireGoal();
    const next: GoalState = {
      ...current,
      status: "active",
      armed: true,
      round: current.round + 1,
      restingUntil: undefined,
      restingReason: undefined,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await this.#commit(next);
    this.#runtimeEvents?.emit("goal.round", {
      goalId: next.id,
      round: next.round,
      maxRounds: next.budget.maxRounds,
      status: next.status,
    });
    return next;
  }

  async updateFromTool(
    input: UpdateGoalToolInput,
    options?: Readonly<{ hasDoneContract?: boolean }>,
  ): Promise<UpdateGoalToolResult> {
    const current = this.#requireGoal();
    const nowIso = new Date(this.#now()).toISOString();
    const threshold = Math.max(1, this.#config.blockedAfterConsecutiveRounds);
    let nextStatus = input.status ?? current.status;
    let consecutiveBlocked = current.consecutiveBlockedRounds;
    let blockedReason = input.blockedReason?.trim() || current.blockedReason;
    let armed = current.armed;
    let completedAt = current.completedAt;
    let autoBlocked = false;
    let completionDeferred = false;

    if (input.status === "blocked") {
      consecutiveBlocked += 1;
      if (consecutiveBlocked >= threshold) {
        nextStatus = "blocked";
        armed = false;
        completedAt = nowIso;
        autoBlocked = true;
      } else {
        nextStatus = "active";
        armed = true;
      }
    } else if (input.status === "completed") {
      consecutiveBlocked = 0;
      blockedReason = undefined;
      if (options?.hasDoneContract) {
        nextStatus = "active";
        armed = true;
        completionDeferred = true;
      } else {
        nextStatus = "completed";
        armed = false;
        completedAt = nowIso;
      }
    } else if (input.status === "cancelled" || input.status === "failed" || input.status === "paused") {
      armed = false;
      if (input.status !== "paused") {
        completedAt = nowIso;
      }
    } else if (input.status === "active" || input.progressSummary) {
      consecutiveBlocked = 0;
      blockedReason = undefined;
      if (nextStatus !== "resting" && !isGoalTerminal(nextStatus)) {
        nextStatus = "active";
      }
    }

    if (input.progressSummary && input.progressSummary.trim() !== (current.lastProgressSummary ?? "")) {
      this.#progressVersion += 1;
    }

    const next: GoalState = {
      ...current,
      ...(input.title ? { title: input.title.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description.trim() } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: [...input.acceptanceCriteria] } : {}),
      ...(input.progressSummary ? { lastProgressSummary: input.progressSummary.trim() } : {}),
      ...(blockedReason !== undefined ? { blockedReason } : { blockedReason: undefined }),
      status: nextStatus,
      armed,
      consecutiveBlockedRounds: consecutiveBlocked,
      ...(input.progressSummary ? { consecutiveNoProgressRounds: 0 } : {}),
      ...(completedAt ? { completedAt } : {}),
      updatedAt: nowIso,
    };
    await this.#commit(next);
    return {
      goal: next,
      autoBlocked,
      completionDeferred,
      remainingBlockerRetries: Math.max(0, threshold - consecutiveBlocked),
    };
  }

  async enterResting(durationMs: number | undefined, reason: string): Promise<GoalState> {
    const current = this.#requireGoal();
    const nowMs = this.#now();
    const restingUntil = durationMs !== undefined && durationMs > 0
      ? new Date(nowMs + durationMs).toISOString()
      : undefined;
    const next: GoalState = {
      ...current,
      status: "resting",
      restingUntil,
      restingReason: reason,
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.#commit(next);
    this.#runtimeEvents?.emit("goal.resting", {
      goalId: next.id,
      reason,
      ...(restingUntil ? { restingUntil } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
    return next;
  }

  async leaveResting(): Promise<GoalState | undefined> {
    const current = this.#goal;
    if (!current || current.status !== "resting") {
      return current;
    }
    const next: GoalState = {
      ...current,
      status: current.armed ? "active" : "paused",
      restingUntil: undefined,
      restingReason: undefined,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await this.#commit(next);
    return next;
  }

  async finishRound(input: Readonly<{
    outcome: "pass" | "fail" | "inconclusive";
    progressed: boolean;
    markCompleted?: boolean;
    blockedReason?: string;
    disarmStatus?: GoalStatus;
  }>): Promise<GoalState> {
    const current = this.#requireGoal();
    const nowIso = new Date(this.#now()).toISOString();
    if (input.markCompleted) {
      const next: GoalState = {
        ...current,
        status: "completed",
        armed: false,
        lastOutcome: "pass",
        consecutiveBlockedRounds: 0,
        consecutiveNoProgressRounds: 0,
        blockedReason: undefined,
        restingUntil: undefined,
        restingReason: undefined,
        completedAt: nowIso,
        updatedAt: nowIso,
      };
      await this.#commit(next);
      return next;
    }

    const consecutiveNoProgressRounds = input.progressed ? 0 : current.consecutiveNoProgressRounds + 1;
    const nextStatus = input.disarmStatus ?? current.status;
    const armed = input.disarmStatus
      ? false
      : (isGoalTerminal(nextStatus) || nextStatus === "paused" ? false : current.armed);
    const next: GoalState = {
      ...current,
      status: nextStatus,
      armed,
      lastOutcome: input.outcome,
      consecutiveNoProgressRounds,
      ...(input.blockedReason ? { blockedReason: input.blockedReason } : {}),
      restingUntil: undefined,
      restingReason: undefined,
      ...(isGoalTerminal(nextStatus) ? { completedAt: nowIso } : {}),
      updatedAt: nowIso,
    };
    await this.#commit(next);
    return next;
  }

  async pause(): Promise<GoalState | undefined> {
    this.#persistentArmedForNextTurn = false;
    if (!this.#goal) return undefined;
    const next: GoalState = {
      ...this.#goal,
      status: isGoalTerminal(this.#goal.status) ? this.#goal.status : "paused",
      armed: false,
      restingUntil: undefined,
      restingReason: undefined,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await this.#commit(next);
    return next;
  }

  async cancel(): Promise<GoalState | undefined> {
    this.#persistentArmedForNextTurn = false;
    if (!this.#goal) return undefined;
    const nowIso = new Date(this.#now()).toISOString();
    const next: GoalState = {
      ...this.#goal,
      status: "cancelled",
      armed: false,
      restingUntil: undefined,
      restingReason: undefined,
      completedAt: nowIso,
      updatedAt: nowIso,
    };
    await this.#commit(next);
    return next;
  }

  async resume(options?: Readonly<{ extraRounds?: number; deadlineMinutes?: number }>): Promise<GoalState | undefined> {
    if (!this.#goal) return undefined;
    const nowMs = this.#now();
    const extraRounds = options?.extraRounds !== undefined && options.extraRounds > 0
      ? Math.floor(options.extraRounds)
      : undefined;
    const maxRounds = extraRounds !== undefined
      ? Math.max(this.#goal.round + extraRounds, this.#goal.budget.maxRounds)
      : Math.max(this.#goal.round + 1, this.#goal.budget.maxRounds);
    const deadlineAt = options?.deadlineMinutes !== undefined
      ? computeDeadlineIso(options.deadlineMinutes, nowMs)
      : (this.#goal.budget.deadlineAt && Date.parse(this.#goal.budget.deadlineAt) <= nowMs
          ? computeDeadlineIso(this.#config.defaultDeadlineMinutes, nowMs)
          : this.#goal.budget.deadlineAt);
    const next: GoalState = {
      ...this.#goal,
      status: "active",
      armed: true,
      consecutiveBlockedRounds: 0,
      consecutiveNoProgressRounds: 0,
      blockedReason: undefined,
      restingUntil: undefined,
      restingReason: undefined,
      completedAt: undefined,
      budget: {
        ...this.#goal.budget,
        maxRounds,
        ...(deadlineAt ? { deadlineAt } : {}),
      },
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.#commit(next);
    return next;
  }

  async clear(): Promise<void> {
    this.#persistentArmedForNextTurn = false;
    await this.#commit(undefined);
  }

  async restoreFromKernelIfMissing(): Promise<GoalState | undefined> {
    if (this.#goal) return this.#goal;
    try {
      const kernel = await this.#getKernelSession();
      const facts = kernel?.listFacts(GOAL_FACT_TYPE);
      const latest = facts?.at(-1)?.payload;
      if (latest && typeof latest.id === "string" && typeof latest.title === "string") {
        this.#goal = disarmGoalSnapshot(latest as GoalState);
      }
    } catch {
      // Best-effort kernel restoration; missing or legacy domain starts clean.
    }
    return this.#goal;
  }

  #requireGoal(): GoalState {
    if (!this.#goal) {
      throw new Error("No active goal is set. Use /goal start <description> first.");
    }
    return this.#goal;
  }

  async #commit(next: GoalState | undefined): Promise<void> {
    this.#goal = next;
    try {
      const kernel = await this.#getKernelSession();
      if (kernel && next) {
        kernel.recordFact(GOAL_FACT_TYPE, next as Record<string, unknown>);
      }
    } catch {
      // Non-fatal if kernel is unavailable or read-only in unit tests.
    }
    this.#runtimeEvents?.emit("goal.updated", {
      goal: next ?? null,
    });
    await this.#onGoalChanged?.(next);
  }
}

function disarmGoalSnapshot(goal: GoalState): GoalState {
  if (!goal.armed && goal.status !== "resting") {
    return goal;
  }
  return {
    ...goal,
    armed: false,
    ...(goal.status === "resting"
      ? {
          status: "paused" as const,
          restingUntil: undefined,
          restingReason: undefined,
        }
      : {}),
  };
}
