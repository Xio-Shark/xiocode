import type { ContextCompactionController } from "../context-compaction.ts";
import type { KernelSession } from "../process/index.ts";
import type { SessionUiSink } from "../session-ui.ts";
import type { TokenUsage } from "../types.ts";
import { sumTokenUsage } from "../usage.ts";
import { formatDoneContractFeedback, type DoneContractResult } from "../verify/done-contract.ts";
import { buildCompactionFocus, buildContinuationPrompt, formatGoalStopNotice } from "./prompts.ts";
import type { GoalStore } from "./store.ts";
import { isGoalTerminal, type GoalRoundStopReason, type GoalState } from "./types.ts";

export type SingleTurnRunResult = Readonly<{
  text: string;
  success: boolean;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  usage: TokenUsage;
  cancelled?: boolean;
  doneContract?: DoneContractResult;
}>;

export type GoalDriverRunResult = SingleTurnRunResult & Readonly<{
  goal?: GoalState;
  stopReason: GoalRoundStopReason;
  rounds: number;
}>;

export type GoalDriverOptions = Readonly<{
  store: GoalStore;
  hasDoneContract?: () => boolean;
  getCostUsd?: () => number | undefined;
  contextCompaction?: ContextCompactionController;
  getKernelSession?: () => Promise<KernelSession | undefined>;
  getSignal?: () => AbortSignal | undefined;
  sink?: SessionUiSink;
}>;

function emptyUsage(): TokenUsage {
  return sumTokenUsage([]);
}

function checkBudgetExceeded(
  goal: GoalState,
  currentCostUsd: number | undefined,
  nowMs: number,
): GoalRoundStopReason | undefined {
  if (goal.round >= goal.budget.maxRounds) {
    return "budget_max_rounds";
  }
  if (goal.budget.deadlineAt) {
    const deadlineMs = Date.parse(goal.budget.deadlineAt);
    if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
      return "budget_deadline";
    }
  }
  if (goal.budget.maxCostUsd !== undefined && currentCostUsd !== undefined) {
    if (currentCostUsd >= goal.budget.maxCostUsd) {
      return "budget_max_cost";
    }
  }
  return undefined;
}

export class GoalDriver {
  readonly #store: GoalStore;
  readonly #hasDoneContract: () => boolean;
  readonly #getCostUsd?: () => number | undefined;
  readonly #contextCompaction?: ContextCompactionController;
  readonly #getKernelSession?: () => Promise<KernelSession | undefined>;
  readonly #getSignal?: () => AbortSignal | undefined;
  readonly #sink?: SessionUiSink;

  constructor(options: GoalDriverOptions) {
    this.#store = options.store;
    this.#hasDoneContract = options.hasDoneContract ?? (() => false);
    this.#getCostUsd = options.getCostUsd;
    this.#contextCompaction = options.contextCompaction;
    this.#getKernelSession = options.getKernelSession;
    this.#getSignal = options.getSignal;
    this.#sink = options.sink;
  }

  async run(
    initialPrompt: string,
    runSingleTurn: (prompt: string) => Promise<SingleTurnRunResult>,
  ): Promise<GoalDriverRunResult> {
    if (!this.#store.isArmed()) {
      const single = await runSingleTurn(initialPrompt);
      return {
        ...single,
        goal: this.#store.get(),
        stopReason: "single_turn_no_goal",
        rounds: 1,
      };
    }

    let goal = await this.#store.ensureArmedForPrompt(initialPrompt);
    const config = this.#store.config;
    const kernel = await this.#getKernelSession?.().catch(() => undefined);
    const releaseSleepGuard = config.preventIdleSleep
      ? (kernel?.acquireIdleSleepGuard(`goal:${goal.id}`) ?? (() => {}))
      : (() => {});

    let currentPrompt = initialPrompt;
    let totalTurns = 0;
    let totalToolCalls = 0;
    let totalToolErrors = 0;
    const usages: TokenUsage[] = [];
    let lastText = "";
    let lastSuccess = true;
    let lastDoneContract: DoneContractResult | undefined;
    let cancelled = false;
    let stopReason: GoalRoundStopReason = "goal_completed";
    let executedRounds = 0;

    try {
      while (true) {
        if (this.#getSignal?.()?.aborted) {
          await this.#store.pause();
          stopReason = "user_abort";
          cancelled = true;
          this.#sink?.notify?.(formatGoalStopNotice(this.#store.get() ?? goal, stopReason), "warning");
          break;
        }

        const preBudgetReason = checkBudgetExceeded(goal, this.#getCostUsd?.(), Date.now());
        if (preBudgetReason) {
          goal = (await this.#store.pause()) ?? goal;
          stopReason = preBudgetReason;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "warning");
          break;
        }

        goal = await this.#store.startRound();
        executedRounds += 1;
        const progressVersionBefore = this.#store.getProgressVersion();

        const turnRes = await runSingleTurn(currentPrompt);
        totalTurns += turnRes.turns;
        totalToolCalls += turnRes.toolCalls;
        totalToolErrors += turnRes.toolErrors;
        usages.push(turnRes.usage);
        lastText = turnRes.text;
        lastSuccess = turnRes.success;
        if (turnRes.doneContract) {
          lastDoneContract = turnRes.doneContract;
        }

        if (turnRes.cancelled || this.#getSignal?.()?.aborted) {
          goal = (await this.#store.pause()) ?? goal;
          stopReason = "user_abort";
          cancelled = true;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "warning");
          break;
        }

        const latest = this.#store.get();
        if (!latest) {
          stopReason = "goal_cancelled";
          break;
        }
        goal = latest;

        if (goal.status === "blocked") {
          stopReason = "goal_blocked";
          lastSuccess = false;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "warning");
          break;
        }
        if (goal.status === "cancelled") {
          stopReason = "goal_cancelled";
          lastSuccess = false;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "info");
          break;
        }
        if (goal.status === "failed") {
          stopReason = "goal_failed";
          lastSuccess = false;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "error");
          break;
        }

        let doneContractFeedback: string | undefined;
        let outcome: "pass" | "fail" | "inconclusive" = "inconclusive";

        if (turnRes.doneContract) {
          if (turnRes.doneContract.passed) {
            goal = await this.#store.finishRound({
              outcome: "pass",
              progressed: true,
              markCompleted: true,
            });
            stopReason = "goal_completed";
            lastSuccess = true;
            this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "info");
            break;
          }
          outcome = "fail";
          doneContractFeedback = formatDoneContractFeedback(turnRes.doneContract);
        } else if (!this.#hasDoneContract()) {
          if (goal.status === "completed") {
            goal = await this.#store.finishRound({
              outcome: "pass",
              progressed: true,
              markCompleted: true,
            });
            stopReason = "goal_completed";
            lastSuccess = true;
            this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "info");
            break;
          }
          outcome = turnRes.success ? "inconclusive" : "fail";
        }

        if (goal.status === "paused" || !goal.armed) {
          stopReason = "goal_paused";
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "info");
          break;
        }

        const progressed =
          this.#store.getProgressVersion() > progressVersionBefore
          || (turnRes.toolCalls > 0 && turnRes.toolErrors < turnRes.toolCalls)
          || Boolean(turnRes.doneContract?.passed);

        goal = await this.#store.finishRound({ outcome, progressed });

        if (goal.consecutiveNoProgressRounds >= config.noProgressAfterConsecutiveRounds) {
          goal = await this.#store.finishRound({
            outcome,
            progressed: false,
            disarmStatus: "blocked",
            blockedReason: `No measurable progress after ${goal.consecutiveNoProgressRounds} consecutive round(s)`,
          });
          stopReason = "no_progress_limit";
          lastSuccess = false;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "warning");
          break;
        }

        const postBudgetReason = checkBudgetExceeded(goal, this.#getCostUsd?.(), Date.now());
        if (postBudgetReason) {
          goal = (await this.#store.pause()) ?? goal;
          stopReason = postBudgetReason;
          this.#sink?.notify?.(formatGoalStopNotice(goal, stopReason), "warning");
          break;
        }

        let compacted = false;
        if (config.autoCompactBetweenRounds && this.#contextCompaction?.needsAutomaticCompaction()) {
          try {
            const compactRes = await this.#contextCompaction.compact(
              "automatic",
              buildCompactionFocus(goal),
              this.#getSignal?.(),
            );
            compacted = compactRes.compacted;
          } catch {
            // Between-round compaction is best-effort; never interrupt an active goal.
          }
        }

        currentPrompt = buildContinuationPrompt(goal, {
          doneContractFeedback,
          compacted,
        });
      }
    } finally {
      releaseSleepGuard();
    }

    return {
      text: lastText,
      success: lastSuccess,
      turns: totalTurns,
      toolCalls: totalToolCalls,
      toolErrors: totalToolErrors,
      usage: usages.length > 0 ? sumTokenUsage(usages) : emptyUsage(),
      ...(cancelled ? { cancelled: true } : {}),
      ...(lastDoneContract ? { doneContract: lastDoneContract } : {}),
      goal: this.#store.get(),
      stopReason,
      rounds: executedRounds,
    };
  }
}
