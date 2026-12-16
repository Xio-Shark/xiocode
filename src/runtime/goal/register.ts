import type { ExtensionHost } from "../extension-host.ts";
import { buildPersistentInstructionsAddendum } from "./prompts.ts";
import { GoalStore } from "./store.ts";
import { createGoalTools, GOAL_TOOL_NAMES } from "./tools.ts";
import type { GoalState } from "./types.ts";

const PERSISTENT_BLOCK_RE = /\n*<persistent_mode_instructions>[\s\S]*?<\/persistent_mode_instructions>\s*/g;

export type RegisterGoalCapabilityOptions = Readonly<{
  workspaceRoot: string;
  store: GoalStore;
  hasDoneContract?: () => boolean;
}>;

export type GoalCapabilityHandle = Readonly<{
  store: GoalStore;
  toolNames: readonly string[];
}>;

function formatGoalStatusText(goal: GoalState | undefined, nextTurnPersistent: boolean): string {
  if (!goal) {
    return [
      `Persistent mode: ${nextTurnPersistent ? "armed for next prompt" : "off"}`,
      "No active goal. Start one with `/goal start <description>` or `/persistent on`.",
    ].join("\n");
  }
  return [
    `Goal: ${goal.title} (${goal.id})`,
    `Status: ${goal.status} (armed=${goal.armed}, round=${goal.round}/${goal.budget.maxRounds})`,
    ...(goal.budget.deadlineAt ? [`Deadline: ${goal.budget.deadlineAt}`] : []),
    ...(goal.budget.maxCostUsd !== undefined ? [`Cost cap: $${goal.budget.maxCostUsd}`] : []),
    ...(goal.acceptanceCriteria.length > 0 ? [`Criteria: ${goal.acceptanceCriteria.join("; ")}`] : []),
    ...(goal.lastProgressSummary ? [`Last progress: ${goal.lastProgressSummary}`] : []),
    ...(goal.blockedReason ? [`Blocked (${goal.consecutiveBlockedRounds} consecutive): ${goal.blockedReason}`] : []),
  ].join("\n");
}

function readSystemPrompt(payload: unknown, fallback?: string): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const sp = (payload as Record<string, unknown>).systemPrompt;
    if (typeof sp === "string") return sp;
  }
  return fallback ?? "";
}

export function registerGoalCapability(
  host: ExtensionHost,
  options: RegisterGoalCapabilityOptions,
): GoalCapabilityHandle {
  const existingTools = new Set(host.listTools().map((t) => t.name));
  const tools = createGoalTools({
    workspaceRoot: options.workspaceRoot,
    store: options.store,
    hasDoneContract: options.hasDoneContract,
  });
  for (const tool of tools) {
    if (!existingTools.has(tool.name)) {
      host.registerTool(tool);
    }
  }

  host.on("before_agent_start", (payload, ctx) => {
    const base = readSystemPrompt(payload, ctx?.getSystemPrompt?.());
    const cleanBase = base.replace(PERSISTENT_BLOCK_RE, "").trimEnd();
    const goal = options.store.get();
    if (goal && options.store.hasArmedGoal()) {
      const addendum = buildPersistentInstructionsAddendum(goal, options.store.config);
      return {
        systemPrompt: cleanBase.length > 0 ? `${cleanBase}\n\n${addendum}` : addendum,
      };
    }
    if (cleanBase !== base) {
      return { systemPrompt: cleanBase };
    }
    return undefined;
  });

  host.registerCommand("goal", {
    description: "Manage Persistent Mode goal: status | start <text> | resume [rounds] | pause | cancel | clear",
    group: "session",
    weight: 45,
    handler: async (args) => {
      const raw = String(args ?? "").trim();
      const [headRaw, ...rest] = raw ? raw.split(/\s+/) : ["status"];
      const head = headRaw!.toLowerCase();
      const tail = raw.slice(headRaw!.length).trim();

      if (head === "status" || head === "") {
        return formatGoalStatusText(options.store.get(), options.store.isPersistentNextTurn());
      }
      if (head === "pause") {
        const paused = await options.store.pause();
        return paused
          ? `Paused goal ${paused.id} at round ${paused.round}/${paused.budget.maxRounds}. Use /goal resume to continue.`
          : "Persistent mode disarmed; no active goal.";
      }
      if (head === "cancel" || head === "stop") {
        const cancelled = await options.store.cancel();
        return cancelled
          ? `Cancelled goal ${cancelled.id} at round ${cancelled.round}.`
          : "No goal to cancel.";
      }
      if (head === "clear") {
        await options.store.clear();
        return "Cleared Persistent Mode goal.";
      }
      if (head === "resume") {
        const extra = rest[0] ? Number.parseInt(rest[0], 10) : undefined;
        const resumed = await options.store.resume({
          ...(extra && Number.isFinite(extra) && extra > 0 ? { extraRounds: extra } : {}),
        });
        return resumed
          ? `Resumed and armed goal "${resumed.title}" (round ${resumed.round}/${resumed.budget.maxRounds}). Send a prompt (e.g. "continue") to execute.`
          : "No saved goal to resume. Use `/goal start <description>`.";
      }
      const description = head === "start" ? tail : raw;
      if (!description) {
        return "Usage: /goal [status | start <description> | resume [extraRounds] | pause | cancel | clear]";
      }
      const title = description.split(/\r?\n/, 1)[0]!.slice(0, 120);
      const created = await options.store.create({ title, description, armed: true });
      return `Armed persistent goal "${created.title}" (max ${created.budget.maxRounds} rounds). Send your prompt or "start" to run.`;
    },
  });

  host.registerCommand("persistent", {
    description: "Toggle or inspect Persistent Mode: /persistent [on|off|status]",
    group: "session",
    weight: 46,
    handler: async (args) => {
      const arg = String(args ?? "").trim().toLowerCase();
      if (arg === "on" || arg === "enable" || arg === "true") {
        options.store.setPersistentNextTurn(true);
        const current = options.store.get();
        if (current && (current.status === "paused" || current.status === "blocked")) {
          const resumed = await options.store.resume();
          return resumed
            ? `Persistent Mode ON; re-armed goal "${resumed.title}".`
            : "Persistent Mode ON for next prompt.";
        }
        return "Persistent Mode ON: the next prompt will run autonomously until verified complete or budget exhausted.";
      }
      if (arg === "off" || arg === "disable" || arg === "false") {
        const paused = await options.store.pause();
        return paused
          ? `Persistent Mode OFF (paused goal "${paused.title}").`
          : "Persistent Mode OFF.";
      }
      return formatGoalStatusText(options.store.get(), options.store.isPersistentNextTurn());
    },
  });

  return {
    store: options.store,
    toolNames: GOAL_TOOL_NAMES,
  };
}
