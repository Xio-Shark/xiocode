import type { GoalPersistentConfig, GoalRoundStopReason, GoalState } from "./types.ts";

export function formatGoalAnchor(goal: GoalState): string {
  const lines = [
    `<active_goal id="${goal.id}" status="${goal.status}" round="${goal.round}/${goal.budget.maxRounds}">`,
    `Title: ${goal.title}`,
  ];
  if (goal.description && goal.description !== goal.title) {
    lines.push(`Description: ${goal.description}`);
  }
  if (goal.acceptanceCriteria.length > 0) {
    lines.push("Acceptance criteria:");
    for (const criterion of goal.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  if (goal.lastProgressSummary) {
    lines.push(`Last progress: ${goal.lastProgressSummary}`);
  }
  if (goal.blockedReason) {
    lines.push(`Latest blocker note (${goal.consecutiveBlockedRounds} consecutive): ${goal.blockedReason}`);
  }
  if (goal.budget.deadlineAt) {
    lines.push(`Deadline: ${goal.budget.deadlineAt}`);
  }
  lines.push("</active_goal>");
  return lines.join("\n");
}

export function buildPersistentInstructionsAddendum(
  goal: GoalState,
  config: GoalPersistentConfig,
): string {
  return [
    "<persistent_mode_instructions>",
    "You are operating in Persistent Mode (autonomous multi-round goal execution).",
    formatGoalAnchor(goal),
    "Operating rules:",
    "- Proceed end-to-end toward verifiable completion without asking the user to confirm routine steps.",
    "- Run objective checks (tests, builds, file verification) before concluding work.",
    `- If blocked on an error or missing dependency, investigate root cause and try genuinely different recovery paths; marking status=\"blocked\" requires ${config.blockedAfterConsecutiveRounds} consecutive blocked rounds before escalating.`,
    "- If you need to wait on a long-running background job, file update, rate-limit backoff, or external event, call sleep_wait instead of shell sleep busy-loops.",
    "- Record meaningful milestones via update_goal (status=\"active\" with progressSummary), and only finish when work is verified or truly blocked.",
    "</persistent_mode_instructions>",
  ].join("\n");
}

export function buildContinuationPrompt(
  goal: GoalState,
  options?: Readonly<{
    doneContractFeedback?: string;
    roundNote?: string;
    compacted?: boolean;
  }>,
): string {
  const sections = [
    `<persistent_continuation next_round="${goal.round + 1}" max_rounds="${goal.budget.maxRounds}">`,
    formatGoalAnchor(goal),
  ];
  if (options?.compacted) {
    sections.push("Note: Conversation history was compacted between rounds while preserving this goal anchor.");
  }
  if (options?.doneContractFeedback) {
    sections.push("Verification feedback from the previous round:");
    sections.push(options.doneContractFeedback);
  } else if (options?.roundNote) {
    sections.push(options.roundNote);
  } else {
    sections.push(
      "The goal is still active. Continue making verified progress toward completion, or call update_goal with status=\"completed\" (after verifying) or status=\"blocked\" if stuck after trying different approaches.",
    );
  }
  sections.push("</persistent_continuation>");
  return sections.join("\n\n");
}

export function buildCompactionFocus(goal: GoalState): string {
  return [
    "Preserve the active Persistent Mode goal, acceptance criteria, latest progress, current blockers, modified file paths, and failed test output verbatim:",
    formatGoalAnchor(goal),
  ].join("\n");
}

export function formatGoalStopNotice(goal: GoalState, reason: GoalRoundStopReason): string {
  switch (reason) {
    case "goal_completed":
      return `Persistent goal completed in ${goal.round} round(s): ${goal.title}`;
    case "goal_blocked":
      return `Persistent goal stopped as blocked after ${goal.round} round(s): ${goal.blockedReason ?? "consecutive blocker limit reached"}`;
    case "goal_cancelled":
      return `Persistent goal cancelled at round ${goal.round}: ${goal.title}`;
    case "goal_failed":
      return `Persistent goal failed at round ${goal.round}: ${goal.title}`;
    case "goal_paused":
    case "user_abort":
      return `Persistent goal paused at round ${goal.round}/${goal.budget.maxRounds}. Use /goal resume to continue.`;
    case "budget_max_rounds":
      return `Persistent goal reached round budget (${goal.round}/${goal.budget.maxRounds}) and paused. Use /goal resume <extraRounds> to extend.`;
    case "budget_deadline":
      return `Persistent goal reached wall-clock deadline and paused at round ${goal.round}. Use /goal resume to continue.`;
    case "budget_max_cost":
      return `Persistent goal reached cost budget ($${goal.budget.maxCostUsd?.toFixed(2) ?? "limit"}) and paused at round ${goal.round}.`;
    case "no_progress_limit":
      return `Persistent goal stopped after ${goal.consecutiveNoProgressRounds} consecutive rounds with no measurable progress.`;
    case "single_turn_no_goal":
    case "max_turns_reached":
      return `Persistent loop ended (${reason}).`;
  }
}
