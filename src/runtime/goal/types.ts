import { z } from "zod";

export const GOAL_STATUSES = [
  "active",
  "paused",
  "resting",
  "completed",
  "blocked",
  "failed",
  "cancelled",
] as const;

export const goalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = z.infer<typeof goalStatusSchema>;

export const goalBudgetSchema = z.object({
  maxRounds: z.number().int().positive(),
  deadlineAt: z.string().optional(),
  maxCostUsd: z.number().positive().optional(),
});
export type GoalBudget = z.infer<typeof goalBudgetSchema>;

export const goalStateSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  acceptanceCriteria: z.array(z.string()),
  status: goalStatusSchema,
  /** True only while armed for autonomous multi-round continuation in this live process. */
  armed: z.boolean(),
  round: z.number().int().nonnegative(),
  consecutiveBlockedRounds: z.number().int().nonnegative(),
  consecutiveNoProgressRounds: z.number().int().nonnegative(),
  lastProgressSummary: z.string().optional(),
  blockedReason: z.string().optional(),
  restingUntil: z.string().optional(),
  restingReason: z.string().optional(),
  lastOutcome: z.enum(["pass", "fail", "inconclusive"]).optional(),
  budget: goalBudgetSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
});
export type GoalState = z.infer<typeof goalStateSchema>;

export const GOAL_TERMINAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

export function isGoalTerminal(status: GoalStatus): boolean {
  return GOAL_TERMINAL_STATUSES.has(status);
}

export type GoalPersistentConfig = Readonly<{
  enabled: boolean;
  defaultMaxRounds: number;
  defaultDeadlineMinutes: number;
  defaultMaxCostUsd?: number;
  blockedAfterConsecutiveRounds: number;
  noProgressAfterConsecutiveRounds: number;
  preventIdleSleep: boolean;
  autoCompactBetweenRounds: boolean;
  nativeReasoning: boolean;
}>;

export const DEFAULT_GOAL_PERSISTENT_CONFIG: GoalPersistentConfig = {
  enabled: false,
  defaultMaxRounds: 12,
  defaultDeadlineMinutes: 120,
  blockedAfterConsecutiveRounds: 3,
  noProgressAfterConsecutiveRounds: 3,
  preventIdleSleep: true,
  autoCompactBetweenRounds: true,
  nativeReasoning: false,
};

export type GoalRoundStopReason =
  | "goal_completed"
  | "goal_blocked"
  | "goal_failed"
  | "goal_cancelled"
  | "goal_paused"
  | "budget_max_rounds"
  | "budget_deadline"
  | "budget_max_cost"
  | "no_progress_limit"
  | "user_abort"
  | "single_turn_no_goal"
  | "max_turns_reached";

export type GoalWaitKind = "timer" | "job" | "file";

export type GoalWaitRequest = Readonly<{
  kind: GoalWaitKind;
  durationMs?: number;
  jobId?: string;
  filePath?: string;
  timeoutMs?: number;
  reason?: string;
  signal?: AbortSignal;
}>;

export type GoalWaitResult = Readonly<{
  status: "satisfied" | "timeout" | "cancelled";
  kind: GoalWaitKind;
  durationMs: number;
  detail: string;
}>;
