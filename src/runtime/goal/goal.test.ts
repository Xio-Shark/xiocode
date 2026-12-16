import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseXioArgs } from "../../cli/cli-args.ts";
import { parseXioConfig } from "../../cli/config-parser.ts";
import { ExtensionHost } from "../extension-host.ts";
import { ContextCompactionController, SessionHistory } from "../context-compaction.ts";
import { createRuntimeEventEmitter } from "../events/emitter.ts";
import { bindKernelSession, closeKernelSession, GOAL_FACT_TYPE } from "../process/index.ts";
import { recoverStoredSession } from "../session-recovery.ts";
import { SessionStore } from "../session-store.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../system-prompt.ts";
import type { LlmClient } from "../types.ts";
import { sumTokenUsage } from "../usage.ts";
import {
  DEFAULT_GOAL_PERSISTENT_CONFIG,
  GoalDriver,
  GoalStore,
  executeGoalWait,
  registerGoalCapability,
} from "./index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "xiocode-goal-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeKernelSession().catch(() => undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Persistent Mode: GoalStore, tools, wait, driver, and CLI/config", () => {
  it("enforces 3-consecutive-blocker guard before finalizing status=blocked", async () => {
    const dir = await makeTempDir();
    const bus = createRuntimeEventEmitter({ sessionId: "s-goal", runId: "r-goal" });
    const events: string[] = [];
    bus.subscribe((e) => {
      events.push(e.event);
    });

    const store = new GoalStore({
      workspaceRoot: dir,
      config: { ...DEFAULT_GOAL_PERSISTENT_CONFIG, blockedAfterConsecutiveRounds: 3 },
      runtimeEvents: bus,
    });
    await store.create({ title: "Fix flaky integration", description: "Fix all flaky specs" });

    const r1 = await store.updateFromTool({ status: "blocked", blockedReason: "err 1" });
    expect(r1.autoBlocked).toBe(false);
    expect(r1.remainingBlockerRetries).toBe(2);
    expect(r1.goal.status).toBe("active");
    expect(r1.goal.armed).toBe(true);

    const r2 = await store.updateFromTool({ status: "blocked", blockedReason: "err 2" });
    expect(r2.autoBlocked).toBe(false);
    expect(r2.remainingBlockerRetries).toBe(1);
    expect(r2.goal.status).toBe("active");

    const r3 = await store.updateFromTool({ status: "blocked", blockedReason: "err 3" });
    expect(r3.autoBlocked).toBe(true);
    expect(r3.remainingBlockerRetries).toBe(0);
    expect(r3.goal.status).toBe("blocked");
    expect(r3.goal.armed).toBe(false);
    expect(events).toContain("goal.updated");
  });

  it("resets consecutive blocker count on progress and defers completion when DoneContract exists", async () => {
    const dir = await makeTempDir();
    const store = new GoalStore({ workspaceRoot: dir });
    await store.create({ title: "Ship feature" });

    await store.updateFromTool({ status: "blocked", blockedReason: "first failure" });
    expect(store.get()!.consecutiveBlockedRounds).toBe(1);

    const progressed = await store.updateFromTool({
      status: "active",
      progressSummary: "isolated root cause in parser",
    });
    expect(progressed.goal.consecutiveBlockedRounds).toBe(0);
    expect(progressed.goal.blockedReason).toBeUndefined();

    const deferred = await store.updateFromTool({ status: "completed" }, { hasDoneContract: true });
    expect(deferred.completionDeferred).toBe(true);
    expect(deferred.goal.status).toBe("active");
    expect(deferred.goal.armed).toBe(true);
  });

  it("runs single turn with zero extra overhead when not armed, and loops until DoneContract passes when armed", async () => {
    const dir = await makeTempDir();
    const store = new GoalStore({
      workspaceRoot: dir,
      config: { ...DEFAULT_GOAL_PERSISTENT_CONFIG, preventIdleSleep: false, defaultMaxRounds: 5 },
    });
    const driver = new GoalDriver({ store, hasDoneContract: () => true });

    // Unarmed fast path
    let calls = 0;
    const unarmed = await driver.run("hello", async () => {
      calls += 1;
      return {
        text: "hi",
        success: true,
        turns: 1,
        toolCalls: 0,
        toolErrors: 0,
        usage: sumTokenUsage([]),
      };
    });
    expect(calls).toBe(1);
    expect(unarmed.stopReason).toBe("single_turn_no_goal");

    // Armed multi-round path
    await store.create({ title: "Pass verification" });
    const prompts: string[] = [];
    let round = 0;
    const armedRes = await driver.run("fix failing test", async (p) => {
      prompts.push(p);
      round += 1;
      if (round === 1) {
        return {
          text: "edited partial fix",
          success: false,
          turns: 2,
          toolCalls: 2,
          toolErrors: 0,
          usage: sumTokenUsage([{ inputTokens: 10, outputTokens: 5, cacheTokens: 0, reasoningTokens: 0 }]),
          doneContract: {
            passed: false,
            summary: "FAIL check(1)",
            results: [{ name: "check", argv: ["test"], exitCode: 1, stdout: "", stderr: "failed", passed: false }],
          },
        };
      }
      return {
        text: "all checks green",
        success: true,
        turns: 1,
        toolCalls: 1,
        toolErrors: 0,
        usage: sumTokenUsage([{ inputTokens: 15, outputTokens: 8, cacheTokens: 0, reasoningTokens: 0 }]),
        doneContract: {
          passed: true,
          summary: "PASS check",
          results: [{ name: "check", argv: ["test"], exitCode: 0, stdout: "ok", stderr: "", passed: true }],
        },
      };
    });

    expect(armedRes.rounds).toBe(2);
    expect(armedRes.stopReason).toBe("goal_completed");
    expect(armedRes.success).toBe(true);
    expect(armedRes.turns).toBe(3);
    expect(armedRes.usage.inputTokens).toBe(25);
    expect(prompts[1]).toContain("<persistent_continuation");
    expect(prompts[1]).toContain("FAIL check");
    expect(store.get()!.status).toBe("completed");
    expect(store.get()!.armed).toBe(false);
  });

  it("stops with no_progress_limit after N rounds with zero progress, and honors maxRounds & maxCostUsd budgets", async () => {
    const dir = await makeTempDir();
    const store1 = new GoalStore({
      workspaceRoot: dir,
      config: {
        ...DEFAULT_GOAL_PERSISTENT_CONFIG,
        preventIdleSleep: false,
        defaultMaxRounds: 10,
        noProgressAfterConsecutiveRounds: 3,
      },
    });
    const driver1 = new GoalDriver({ store: store1, hasDoneContract: () => false });
    await store1.create({ title: "Stuck task" });
    const stuckRes = await driver1.run("go", async () => ({
      text: "just talking without tools or progress",
      success: true,
      turns: 1,
      toolCalls: 0,
      toolErrors: 0,
      usage: sumTokenUsage([]),
    }));
    expect(stuckRes.rounds).toBe(3);
    expect(stuckRes.stopReason).toBe("no_progress_limit");
    expect(store1.get()!.status).toBe("blocked");
    expect(store1.get()!.armed).toBe(false);

    // Budget cap: maxRounds=2 and maxCostUsd=0.50
    let cost = 0;
    const store2 = new GoalStore({
      workspaceRoot: dir,
      config: { ...DEFAULT_GOAL_PERSISTENT_CONFIG, preventIdleSleep: false, defaultMaxRounds: 5, defaultMaxCostUsd: 0.5 },
    });
    const driver2 = new GoalDriver({
      store: store2,
      hasDoneContract: () => false,
      getCostUsd: () => cost,
    });
    await store2.create({ title: "Budgeted task", maxRounds: 5, maxCostUsd: 0.5 });
    const costRes = await driver2.run("work", async () => {
      cost += 0.6;
      return {
        text: "step 1",
        success: true,
        turns: 1,
        toolCalls: 1,
        toolErrors: 0,
        usage: sumTokenUsage([]),
      };
    });
    expect(costRes.rounds).toBe(1);
    expect(costRes.stopReason).toBe("budget_max_cost");
    expect(store2.get()!.status).toBe("paused");
    expect(store2.get()!.armed).toBe(false);
  });

  it("compacts conversation between rounds while passing <active_goal> focus anchor", async () => {
    const dir = await makeTempDir();
    const store = new GoalStore({
      workspaceRoot: dir,
      config: {
        ...DEFAULT_GOAL_PERSISTENT_CONFIG,
        preventIdleSleep: false,
        autoCompactBetweenRounds: true,
      },
    });
    await store.create({ title: "Preserve anchor", acceptanceCriteria: ["all unit tests green"] });

    const focuses: Array<string | undefined> = [];
    const client: LlmClient = {
      async complete(req) {
        const userMsg = req.messages.map((m) => m.content).join("\n");
        focuses.push(userMsg);
        return { content: "Goal Preserve anchor summary", toolCalls: [] };
      },
    };
    const history = new SessionHistory({
      initialMessages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: "reply 2" },
        { role: "user", content: "turn 3" },
        { role: "assistant", content: "reply 3" },
      ],
    });
    const controller = new ContextCompactionController({
      history,
      getClient: () => client,
      getModel: () => ({ provider: "stub", id: "stub-model" }),
      maxMessages: 4,
    });

    const driver = new GoalDriver({
      store,
      hasDoneContract: () => false,
      contextCompaction: controller,
    });

    let rounds = 0;
    const res = await driver.run("continue", async () => {
      rounds += 1;
      if (rounds === 2) {
        await store.updateFromTool({ status: "completed", progressSummary: "done" });
      } else {
        await store.updateFromTool({ progressSummary: "round 1 done" });
      }
      return {
        text: "working",
        success: true,
        turns: 1,
        toolCalls: 1,
        toolErrors: 0,
        usage: sumTokenUsage([]),
      };
    });

    expect(res.stopReason).toBe("goal_completed");
    expect(focuses).toHaveLength(1);
    expect(focuses[0]).toContain("Preserve anchor");
    expect(focuses[0]).toContain("all unit tests green");
  });

  it("supports sleep_wait timer, file watching, workspace escape rejection, and abort cancellation", async () => {
    const dir = await makeTempDir();
    const timerRes = await executeGoalWait(
      { kind: "timer", durationMs: 25, reason: "backoff" },
      { workspaceRoot: dir },
    );
    expect(timerRes.status).toBe("satisfied");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const abortRes = await executeGoalWait(
      { kind: "timer", durationMs: 5000, signal: ac.signal },
      { workspaceRoot: dir },
    );
    expect(abortRes.status).toBe("cancelled");

    const watchFile = path.join(dir, "signal.txt");
    setTimeout(() => {
      void writeFile(watchFile, "ready", "utf8");
    }, 35);
    const fileRes = await executeGoalWait(
      { kind: "file", filePath: "signal.txt", timeoutMs: 2000 },
      { workspaceRoot: dir },
    );
    expect(fileRes.status).toBe("satisfied");

    await expect(
      executeGoalWait({ kind: "file", filePath: "../escape.txt", timeoutMs: 100 }, { workspaceRoot: dir }),
    ).rejects.toThrow(/escapes workspace/);
  });

  it("registers /goal, /persistent, tools, and idempotent before_agent_start prompt addendum without mutating DEFAULT_SYSTEM_PROMPT", async () => {
    const dir = await makeTempDir();
    const baseline = DEFAULT_SYSTEM_PROMPT;
    const host = new ExtensionHost();
    host.setSystemPrompt(DEFAULT_SYSTEM_PROMPT);
    const store = new GoalStore({ workspaceRoot: dir });
    registerGoalCapability(host, { workspaceRoot: dir, store });

    expect(host.listTools().map((t) => t.name)).toEqual(["get_goal", "update_goal", "sleep_wait"]);

    // Unarmed: before_agent_start leaves base prompt unchanged
    const offRes = await host.emit("before_agent_start", { systemPrompt: DEFAULT_SYSTEM_PROMPT });
    expect(offRes.every((r) => r === undefined)).toBe(true);

    // /goal start arms goal
    const startReply = await host.getCommand("goal")!.handler("start Refactor persistence", {});
    expect(String(startReply)).toContain("Armed persistent goal");
    expect(store.get()?.armed).toBe(true);

    // Armed: injects <persistent_mode_instructions> idempotently
    const on1 = await host.emit("before_agent_start", { systemPrompt: DEFAULT_SYSTEM_PROMPT });
    const prompt1 = (on1[0] as { systemPrompt: string }).systemPrompt;
    expect(prompt1).toContain("<persistent_mode_instructions>");
    expect(prompt1).toContain("Refactor persistence");

    const on2 = await host.emit("before_agent_start", { systemPrompt: prompt1 });
    const prompt2 = (on2[0] as { systemPrompt: string }).systemPrompt;
    expect(prompt2.match(/<persistent_mode_instructions>/g)).toHaveLength(1);

    // /persistent off disarms and cleanly strips persistent block on next before_agent_start
    await host.getCommand("persistent")!.handler("off", {});
    expect(store.get()?.armed).toBe(false);
    const afterOff = await host.emit("before_agent_start", { systemPrompt: prompt2 });
    expect((afterOff[0] as { systemPrompt: string }).systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(DEFAULT_SYSTEM_PROMPT).toBe(baseline);
  });

  it("persists goal in SessionStore and always disarms armed/resting goals on recoverStoredSession", async () => {
    const dir = await makeTempDir();
    const store = new SessionStore({ root: dir });
    const goal = await new GoalStore({ workspaceRoot: dir }).create({
      title: "Persist across crash",
      maxRounds: 8,
    });
    const restingGoal = { ...goal, status: "resting" as const, armed: true, restingUntil: "2099-01-01T00:00:00Z" };

    await store.save({
      id: "sess-goal-1",
      model: { provider: "openai", id: "gpt-6.3-astra" },
      cwd: dir,
      mainRoot: dir,
      messages: [{ role: "user", content: "go" }],
      execution: { phase: "turn_started" },
      goal: restingGoal,
    });

    const reloaded = await store.load("sess-goal-1");
    expect(reloaded.goal?.status).toBe("resting");
    expect(reloaded.goal?.armed).toBe(true);

    const recovered = recoverStoredSession(reloaded);
    expect(recovered?.goal?.armed).toBe(false);
    expect(recovered?.goal?.status).toBe("paused");
    expect(recovered?.goal?.title).toBe("Persist across crash");
  });

  it("protects XIOCODE_GOAL latest kernel fact across KernelSession compaction", async () => {
    const dir = await makeTempDir("xiocode-kernel-goal-");
    const homeDir = await makeTempDir("xiocode-home-");
    const session = await bindKernelSession({
      sessionId: "goal-kernel-1",
      workspaceRoot: dir,
      env: { ...process.env, HOME: homeDir },
    });

    const store = new GoalStore({
      workspaceRoot: dir,
      getKernelSession: async () => session,
    });
    await store.create({ title: "Survive compaction v1" });
    await store.updateFromTool({ progressSummary: "v2 progress" });
    const releaseGuard = session.acquireIdleSleepGuard("test-goal");
    releaseGuard();
    await closeKernelSession();

    const reopened = await bindKernelSession({
      sessionId: "goal-kernel-1",
      workspaceRoot: dir,
      env: { ...process.env, HOME: homeDir },
    });

    reopened.compactJournal({
      maxAgeMs: 0,
      maxRetainedNonOpEvents: 1,
      vacuum: false,
    });

    const facts = reopened.listFacts(GOAL_FACT_TYPE);
    expect(facts).toHaveLength(1);
    expect(facts[0]!.payload.lastProgressSummary).toBe("v2 progress");
  });

  it("parses persistent CLI flags and [persistent] config.toml settings cleanly", () => {
    const args = parseXioArgs([
      "--persistent",
      "--goal",
      "Ship tests",
      "--deadline",
      "45",
      "--max-rounds=15",
      "--max-cost",
      "4.5",
      "-p",
      "begin",
    ]);
    expect(args.persistent).toBe(true);
    expect(args.goal).toBe("Ship tests");
    expect(args.deadlineMinutes).toBe(45);
    expect(args.maxRounds).toBe(15);
    expect(args.maxCostUsd).toBe(4.5);
    expect(args.promptOnce).toBe("begin");

    const parsed = parseXioConfig(`
[persistent]
enabled = true
default_max_rounds = 20
default_deadline_minutes = 180
default_max_cost_usd = 12.5
blocked_after_consecutive_rounds = 4
no_progress_after_consecutive_rounds = 5
prevent_idle_sleep = false
auto_compact_between_rounds = true
native_reasoning = true

[providers.openai]
kind = "openai-responses"
model = "gpt-6.3-astra"
persistent_reasoning = true
persistent_deadline = "24h"
`);
    expect(parsed.runtimeConfig.persistent).toEqual({
      enabled: true,
      defaultMaxRounds: 20,
      defaultDeadlineMinutes: 180,
      defaultMaxCostUsd: 12.5,
      blockedAfterConsecutiveRounds: 4,
      noProgressAfterConsecutiveRounds: 5,
      preventIdleSleep: false,
      autoCompactBetweenRounds: true,
      nativeReasoning: true,
    });
    expect(parsed.runtimeConfig.providers.openai?.persistentReasoning).toBe(true);
    expect(parsed.runtimeConfig.providers.openai?.persistentDeadline).toBe("24h");
  });
});
