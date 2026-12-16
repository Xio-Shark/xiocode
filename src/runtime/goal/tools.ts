import { defineTool } from "../define-tool.ts";
import { kernelSessionIfAvailable, type KernelSession } from "../process/index.ts";
import { Type } from "../schema.ts";
import type { ToolDefinition } from "../types.ts";
import type { GoalStore } from "./store.ts";
import type { GoalStatus } from "./types.ts";
import { executeGoalWait } from "./wait.ts";

export const GOAL_TOOL_NAMES = ["get_goal", "update_goal", "sleep_wait"] as const;

export type CreateGoalToolsOptions = Readonly<{
  workspaceRoot: string;
  store: GoalStore;
  hasDoneContract?: () => boolean;
  getKernelSession?: () => Promise<KernelSession | undefined>;
}>;

export function createGoalTools(options: CreateGoalToolsOptions): readonly ToolDefinition[] {
  const getKernel = options.getKernelSession ?? (() => kernelSessionIfAvailable(options.workspaceRoot));

  const getGoalTool = defineTool({
    name: "get_goal",
    label: "Get Persistent Goal",
    description: "Read the current Persistent Mode goal, status, budget remaining, blocker count, and progress notes.",
    parameters: Type.Object({}),
    async execute() {
      const goal = options.store.get();
      if (!goal) {
        return {
          content: [{
            type: "text",
            text: `No goal is currently active (persistent next-turn=${options.store.isPersistentNextTurn()}).`,
          }],
          details: { goal: null, persistentNextTurn: options.store.isPersistentNextTurn() },
        };
      }
      const summary = [
        `Goal ${goal.id}: ${goal.title}`,
        `Status: ${goal.status} (armed=${goal.armed}, round=${goal.round}/${goal.budget.maxRounds})`,
        ...(goal.budget.deadlineAt ? [`Deadline: ${goal.budget.deadlineAt}`] : []),
        ...(goal.budget.maxCostUsd !== undefined ? [`Max cost: $${goal.budget.maxCostUsd}`] : []),
        ...(goal.lastProgressSummary ? [`Last progress: ${goal.lastProgressSummary}`] : []),
        ...(goal.blockedReason ? [`Blocked reason (${goal.consecutiveBlockedRounds} consecutive): ${goal.blockedReason}`] : []),
      ].join("\n");
      return {
        content: [{ type: "text", text: summary }],
        details: { goal },
      };
    },
  });

  const updateGoalTool = defineTool({
    name: "update_goal",
    label: "Update Persistent Goal",
    description:
      "Update the active Persistent Mode goal's progress, criteria, or status (active, paused, completed, blocked, cancelled). Marking blocked requires repeated consecutive blocker rounds before terminating.",
    parameters: Type.Object({
      status: {
        ...Type.String({ description: "Goal status transition: active, paused, completed, blocked, or cancelled." }),
        enum: ["active", "paused", "completed", "blocked", "cancelled"],
      },
      progressSummary: Type.String({ description: "Concrete milestone achieved or verified state." }),
      blockedReason: Type.String({ description: "Specific error/blocker encountered when status=blocked." }),
      title: Type.String({ description: "Goal title." }),
      description: Type.String({ description: "Detailed goal description." }),
      acceptanceCriteria: Type.Array(Type.String(), { description: "Objective acceptance criteria." }),
    }, { required: [] }),
    async execute(_toolCallId, params) {
      if (!options.store.get()) {
        if (typeof params.title === "string" && params.title.trim()) {
          const created = await options.store.create({
            title: params.title,
            description: typeof params.description === "string" ? params.description : params.title,
            acceptanceCriteria: Array.isArray(params.acceptanceCriteria) ? params.acceptanceCriteria.map(String) : undefined,
          });
          return {
            content: [{ type: "text", text: `Created and armed goal ${created.id}: ${created.title}` }],
            details: { goal: created },
          };
        }
        return {
          content: [{ type: "text", text: "No active goal is set. Ask the user to start one with /goal start <description>." }],
          isError: true,
        };
      }

      const result = await options.store.updateFromTool(
        {
          status: params.status as GoalStatus | undefined,
          progressSummary: typeof params.progressSummary === "string" ? params.progressSummary : undefined,
          blockedReason: typeof params.blockedReason === "string" ? params.blockedReason : undefined,
          title: typeof params.title === "string" ? params.title : undefined,
          description: typeof params.description === "string" ? params.description : undefined,
          acceptanceCriteria: Array.isArray(params.acceptanceCriteria) ? params.acceptanceCriteria.map(String) : undefined,
        },
        { hasDoneContract: options.hasDoneContract?.() ?? false },
      );

      let message = `Updated goal ${result.goal.id}: status=${result.goal.status} (round ${result.goal.round}/${result.goal.budget.maxRounds}).`;
      if (result.completionDeferred) {
        message = `Completion noted for goal ${result.goal.id}; verification checks (DoneContract) will confirm completion at round end.`;
      } else if (params.status === "blocked" && !result.autoBlocked) {
        message = `Blocker attempt ${result.goal.consecutiveBlockedRounds}/${options.store.config.blockedAfterConsecutiveRounds} recorded (${result.goal.blockedReason ?? "unspecified"}). Continue investigating root cause and try ${result.remainingBlockerRetries} genuinely different recovery approach(es) or wait via sleep_wait before finalizing as blocked.`;
      } else if (result.autoBlocked) {
        message = `Goal ${result.goal.id} finalized as blocked after ${result.goal.consecutiveBlockedRounds} consecutive blocked rounds: ${result.goal.blockedReason ?? "unspecified"}.`;
      }

      return {
        content: [{ type: "text", text: message }],
        details: result,
      };
    },
  });

  const sleepWaitTool = defineTool({
    name: "sleep_wait",
    label: "Sleep / Await Condition",
    description:
      "Suspend execution without spending LLM tokens while waiting on a timer (durationSeconds), background job completion (jobId), or workspace file change (filePath). Releases cleanly on abort.",
    parameters: Type.Object({
      kind: {
        ...Type.String({ description: "Wait kind: timer, job, or file." }),
        enum: ["timer", "job", "file"],
      },
      durationSeconds: { ...Type.Number({ description: "Seconds to sleep for kind=timer." }), minimum: 0, maximum: 3600 },
      jobId: Type.String({ description: "Background job id (job-N) for kind=job." }),
      filePath: Type.String({ description: "Workspace-relative file path to watch for kind=file." }),
      timeoutSeconds: { ...Type.Number({ description: "Max seconds to wait before timeout." }), minimum: 1, maximum: 3600 },
      reason: Type.String({ description: "Human-readable reason for waiting." }),
    }, { required: ["kind"] }),
    async execute(_toolCallId, params, ctx) {
      const kindRaw = String(params.kind ?? "").trim();
      if (kindRaw !== "timer" && kindRaw !== "job" && kindRaw !== "file") {
        return {
          content: [{ type: "text", text: `Invalid sleep_wait kind "${kindRaw}"; expected timer | job | file.` }],
          isError: true,
        };
      }
      const kernel = await getKernel();
      const durationMs = typeof params.durationSeconds === "number"
        ? Math.round(params.durationSeconds * 1000)
        : undefined;
      const timeoutMs = typeof params.timeoutSeconds === "number"
        ? Math.round(params.timeoutSeconds * 1000)
        : undefined;
      const reason = typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `Waiting on ${kindRaw}`;
      const hasGoal = Boolean(options.store.get());
      if (hasGoal) {
        await options.store.enterResting(durationMs ?? timeoutMs, reason);
      }
      try {
        const result = await executeGoalWait(
          {
            kind: kindRaw,
            durationMs,
            jobId: typeof params.jobId === "string" ? params.jobId : undefined,
            filePath: typeof params.filePath === "string" ? params.filePath : undefined,
            timeoutMs,
            reason,
            signal: ctx?.signal,
          },
          {
            workspaceRoot: options.workspaceRoot,
            kernelSession: kernel,
            backgroundJobs: kernel?.jobs,
            preventIdleSleep: options.store.config.preventIdleSleep,
          },
        );
        return {
          content: [{ type: "text", text: `${result.status}: ${result.detail} (${result.durationMs}ms)` }],
          details: result,
        };
      } finally {
        if (hasGoal) {
          await options.store.leaveResting();
        }
      }
    },
  });

  return [getGoalTool, updateGoalTool, sleepWaitTool];
}
