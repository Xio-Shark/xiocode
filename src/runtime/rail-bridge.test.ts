import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExtensionHost } from "./extension-host.ts";
import { ImmunityStore } from "./immunity/store.ts";
import {
  detectRail,
  findRailRoot,
  recordRailImmunityLesson,
  registerRailBridge,
  resolveRailBinary,
  resolveRailDoneContract,
} from "./rail-bridge.ts";
import { createPromptRunner } from "./session-lifecycle.ts";
import type { ChatMessage, LlmClient } from "./types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function setupMockRailRepo(options: Readonly<{
  paused?: boolean;
  onboarded?: boolean;
  activeTaskId?: string;
  verifiedFresh?: boolean;
  effectiveChecks?: readonly string[];
  preToolDecision?: "allow" | "deny";
  preToolContext?: string;
  lessonFail?: boolean;
}> = {}): Promise<{ repo: string; bin: string; logFile: string }> {
  const root = await makeTempDir("xio-rail-bridge-");
  const repo = path.join(root, "repo");
  const railDir = path.join(repo, ".rail");
  await mkdir(railDir, { recursive: true });
  await writeFile(path.join(railDir, "config.json"), JSON.stringify({ onboarded: true }), "utf8");

  const logFile = path.join(root, "calls.jsonl");
  const stateFile = path.join(root, "mock-state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      paused: options.paused ?? false,
      onboarded: options.onboarded ?? true,
      activeTaskId: options.activeTaskId ?? "feat-1",
      verifiedFresh: options.verifiedFresh ?? false,
      effectiveChecks: options.effectiveChecks ?? ["npm test"],
      preToolDecision: options.preToolDecision ?? "allow",
      preToolContext: options.preToolContext ?? "",
      lessonFail: options.lessonFail ?? false,
    }),
    "utf8",
  );

  const bin = path.join(root, "rail");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin, cwd: process.cwd() }) + "\\n");

const sub = args[0] || "";
if (sub === "policy") {
  const activeTasks = state.activeTaskId
    ? [{
        id: state.activeTaskId,
        title: "Task " + state.activeTaskId,
        status: state.verifiedFresh ? "verified" : "active",
        checks: state.effectiveChecks,
        verified_fresh: state.verifiedFresh,
        has_checkpoint: false,
        checkpoint_fresh: false,
      }]
    : [];
  process.stdout.write(JSON.stringify({
    root: ${JSON.stringify(repo)},
    onboarded: state.onboarded,
    paused: state.paused,
    auto_gate_file_threshold: 2,
    effective_checks: state.effectiveChecks,
    commit: { enabled: false },
    workspace_fingerprint: "abc123",
    is_git: true,
    active_tasks: activeTasks,
  }));
  process.exit(0);
}
if (sub === "context") {
  process.stdout.write("# rail active task\\nKeep edits scoped.");
  process.exit(0);
}
if (sub === "hook" && args[1] === "pre-tool") {
  if (state.preToolDecision === "deny") {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "rail: blocked protected file",
      },
    }));
  } else if (state.preToolContext) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext: state.preToolContext,
      },
    }));
  } else {
    process.stdout.write("{}");
  }
  process.exit(0);
}
if (sub === "lesson" && args[1] === "add") {
  if (state.lessonFail) {
    process.stderr.write("lesson write error\\n");
    process.exit(1);
  }
  process.stdout.write("rail: added lesson L1\\n");
  process.exit(0);
}
if (sub === "pause") {
  state.paused = true;
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  process.stdout.write("rail: paused\\n");
  process.exit(0);
}
if (sub === "resume") {
  state.paused = false;
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  process.stdout.write("rail: resumed\\n");
  process.exit(0);
}
if (sub === "status") {
  process.stdout.write("Root: " + ${JSON.stringify(repo)} + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
process.exit(1);
`;
  await writeFile(bin, script, "utf8");
  await chmod(bin, 0o755);
  return { repo, bin, logFile };
}

async function readCallLog(logFile: string): Promise<Array<{ args: string[]; stdin: string; cwd: string }>> {
  const raw = await readFile(logFile, "utf8").catch(() => "");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; stdin: string; cwd: string });
}

describe("rail discovery", () => {
  it("resolves rail root from nested subdirectories and honors RAIL_OFF=1", async () => {
    const { repo, bin } = await setupMockRailRepo();
    const nested = path.join(repo, "src", "nested");
    await mkdir(nested, { recursive: true });

    expect(findRailRoot(nested)).toBe(repo);
    expect(findRailRoot(os.tmpdir())).toBeUndefined();

    expect(resolveRailBinary({ RAIL_BIN: bin, PATH: "" })).toBe(bin);
    expect(resolveRailBinary({ RAIL_BIN: bin, RAIL_OFF: "1" })).toBeUndefined();

    expect(detectRail(nested, { RAIL_BIN: bin, PATH: "" })).toEqual({ bin, root: repo });
    expect(detectRail(nested, { RAIL_BIN: bin, RAIL_OFF: "1" })).toBeUndefined();
    expect(detectRail(path.dirname(repo), { RAIL_BIN: bin, PATH: "" })).toBeUndefined();

    const nonExec = path.join(path.dirname(bin), "rail-nonexec");
    await writeFile(nonExec, "#!/bin/sh\nexit 0\n", "utf8");
    expect(resolveRailBinary({ RAIL_BIN: nonExec, PATH: "" }, path.dirname(bin))).toBeUndefined();
  });
});

describe("registerRailBridge lifecycle hooks", () => {
  it("injects context once and updates status badge", async () => {
    const { repo, bin } = await setupMockRailRepo({ activeTaskId: "task-42" });
    const statuses: Array<[string, string | undefined]> = [];
    const host = new ExtensionHost({
      ui: {
        setStatus: (key, text) => { statuses.push([key, text]); },
      },
    });
    const bridge = registerRailBridge({
      host,
      workspaceRoot: repo,
      sessionId: "sess-1",
      railBin: bin,
      sink: {
        setStatus: (key, text) => { statuses.push([key, text]); },
      },
    });
    expect(bridge).toBeDefined();

    host.setSystemPrompt("base system prompt");
    const first = await host.emit("before_agent_start", { systemPrompt: "base system prompt" });
    const firstRecord = first[0] as { systemPrompt: string };
    expect(firstRecord.systemPrompt).toContain("base system prompt");
    expect(firstRecord.systemPrompt).toContain("<!-- rail:context -->");
    expect(firstRecord.systemPrompt).toContain("# rail active task");
    expect(statuses).toContainEqual(["rail", "rail:task-42"]);

    // Second turn already carries marker -> no duplicate injection.
    const second = await host.emit("before_agent_start", {});
    expect(second[0]).toBeUndefined();
  });

  it("blocks denied write/edit calls and attaches matched guidance on tool_result", async () => {
    const denyEnv = await setupMockRailRepo({ preToolDecision: "deny" });
    const denyHost = new ExtensionHost();
    registerRailBridge({
      host: denyHost,
      workspaceRoot: denyEnv.repo,
      sessionId: "sess-deny",
      railBin: denyEnv.bin,
    });
    const denyResults = await denyHost.emit("tool_call", {
      toolName: "edit",
      input: { path: ".env" },
      call: { id: "c1", name: "edit", args: { path: ".env" } },
    });
    expect(denyResults[0]).toEqual({
      block: true,
      reason: "rail: blocked protected file",
    });

    const recallEnv = await setupMockRailRepo({
      preToolDecision: "allow",
      preToolContext: "Matched rule: keep pure functions.",
    });
    const recallHost = new ExtensionHost();
    registerRailBridge({
      host: recallHost,
      workspaceRoot: recallEnv.repo,
      sessionId: "sess-recall",
      railBin: recallEnv.bin,
    });

    // Read-only calls should not invoke rail pre-tool hook.
    await recallHost.emit("tool_call", {
      toolName: "read",
      input: { path: "src/a.ts" },
      call: { id: "c_read", name: "read", args: { path: "src/a.ts" } },
    });
    expect(await readCallLog(recallEnv.logFile)).toHaveLength(0);

    const allowResults = await recallHost.emit("tool_call", {
      toolName: "write",
      input: { path: "src/a.ts" },
      call: { id: "c2", name: "write", args: { path: "src/a.ts" } },
    });
    expect(allowResults[0]).toBeUndefined();

    const appended = await recallHost.emit("tool_result", {
      call: { id: "c2", name: "write", args: { path: "src/a.ts" } },
      result: { content: [{ type: "text", text: "wrote src/a.ts" }], isError: false },
    });
    expect(appended[0]).toEqual({
      content: [
        { type: "text", text: "wrote src/a.ts" },
        { type: "text", text: "\n\nMatched rule: keep pure functions." },
      ],
    });

    // Error tool_result must drop recall without appending.
    await recallHost.emit("tool_call", {
      toolName: "edit",
      input: { path: "src/b.ts" },
      call: { id: "c3", name: "edit", args: { path: "src/b.ts" } },
    });
    const errored = await recallHost.emit("tool_result", {
      call: { id: "c3", name: "edit", args: { path: "src/b.ts" } },
      result: { content: [{ type: "text", text: "edit failed" }], isError: true },
    });
    expect(errored[0]).toBeUndefined();
    const afterCleared = await recallHost.emit("tool_result", {
      call: { id: "c3", name: "edit", args: { path: "src/b.ts" } },
      result: { content: [{ type: "text", text: "later" }], isError: false },
    });
    expect(afterCleared[0]).toBeUndefined();
  });

  it("controls rail status/policy/pause/resume via /rail slash command", async () => {
    const { repo, bin } = await setupMockRailRepo({ activeTaskId: "t9" });
    const statuses: Array<string | undefined> = [];
    const host = new ExtensionHost();
    registerRailBridge({
      host,
      workspaceRoot: repo,
      sessionId: "sess-cmd",
      railBin: bin,
      sink: { setStatus: (_key, text) => { statuses.push(text); } },
    });

    await expect(host.runCommand("rail", "")).resolves.toContain(`Root: ${repo}`);
    await expect(host.runCommand("rail", "policy")).resolves.toContain('"effective_checks"');
    await expect(host.runCommand("rail", "pause")).resolves.toContain("paused");
    expect(statuses.at(-1)).toBe("rail:paused");
    await expect(host.runCommand("rail", "resume")).resolves.toContain("resumed");
    expect(statuses.at(-1)).toBe("rail:t9");
    await expect(host.runCommand("rail", "rm -rf")).resolves.toContain("usage: /rail");
  });
});

describe("resolveRailDoneContract & prompt runner integration", () => {
  it("skips read-only/paused/fresh tasks and returns effective checks for dirty active tasks", async () => {
    const { repo, bin, logFile } = await setupMockRailRepo({
      effectiveChecks: ["node --version", "echo verified"],
      verifiedFresh: false,
    });
    const inst = { bin, root: repo };

    const readOnly = await resolveRailDoneContract(inst, {
      turns: 1,
      finalText: "ok",
      toolCalls: 1,
      toolErrors: 0,
      usages: [],
      toolResults: [{ toolName: "read", content: "hi", isError: false }],
    });
    expect(readOnly).toBeUndefined();
    expect(await readCallLog(logFile)).toHaveLength(0);

    const mutated = await resolveRailDoneContract(inst, {
      turns: 1,
      finalText: "ok",
      toolCalls: 1,
      toolErrors: 0,
      usages: [],
      toolResults: [{ toolName: "edit", content: "ok", isError: false }],
    });
    expect(mutated).toEqual({
      requireAllPass: true,
      commands: [
        { name: "rail:node --version", argv: ["/bin/sh", "-c", "node --version"], cwd: repo },
        { name: "rail:echo verified", argv: ["/bin/sh", "-c", "echo verified"], cwd: repo },
      ],
    });

    const freshRepo = await setupMockRailRepo({ verifiedFresh: true });
    const freshContract = await resolveRailDoneContract(
      { bin: freshRepo.bin, root: freshRepo.repo },
      {
        turns: 1,
        finalText: "ok",
        toolCalls: 1,
        toolErrors: 0,
        usages: [],
        toolResults: [{ toolName: "write", content: "ok", isError: false }],
      },
    );
    expect(freshContract).toBeUndefined();
  });

  it("runs dynamic resolveDoneContract inside createPromptRunner after mutating tool", async () => {
    const { repo, bin } = await setupMockRailRepo({
      effectiveChecks: ["node -e \"process.exit(0)\""],
    });
    const host = new ExtensionHost();
    host.registerTool({
      name: "write",
      description: "stub write",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    const bridge = registerRailBridge({
      host,
      workspaceRoot: repo,
      sessionId: "sess-loop",
      railBin: bin,
    });
    assert(bridge);

    let step = 0;
    const requests: ChatMessage[][] = [];
    const client: LlmClient = {
      async complete(request) {
        requests.push([...request.messages]);
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc1", name: "write", arguments: { path: "app.ts" } }],
          };
        }
        return { content: "done", toolCalls: [] };
      },
    };

    const runPrompt = createPromptRunner({
      host,
      client,
      model: { provider: "mock", id: "stub" },
      providerApi: "openai-completions",
      verify: { enabled: false, requireAllPass: true, repairTurns: 2, commands: [] },
      resolveDoneContract: (progress) => bridge.resolveDoneContract(progress),
    });

    const res = await runPrompt("update app.ts");
    expect(res.success).toBe(true);
    expect(res.text).toBe("done");
    expect(requests[0]?.[0]?.content).toContain("<!-- rail:context -->");
  });
});

describe("ImmunityStore -> rail lesson sync", () => {
  it("forwards rollback and hard_steer rules with in-repo globs and surfaces errors", async () => {
    const { repo, bin, logFile } = await setupMockRailRepo();
    const immunityDir = await makeTempDir("xio-immunity-");
    const store = new ImmunityStore({
      baseDir: immunityDir,
      onRuleRecorded: async (rule) => {
        await recordRailImmunityLesson({ bin, root: repo }, rule);
      },
    });

    await store.recordRollback({
      repoId: "repo1",
      kind: "turn",
      summary: "Restored src/app.ts",
      affectedFiles: ["src/app.ts", "../outside.ts", path.join(repo, "lib", "util.ts")],
    });
    await store.recordHardSteer({
      repoId: "repo1",
      text: "! Never edit config.ts directly",
    });

    const calls = await readCallLog(logFile);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual([
      "lesson",
      "add",
      "--task",
      "xiocode",
      "--glob",
      "src/app.ts",
      "--glob",
      "lib/util.ts",
      "--",
      expect.stringContaining("[xiocode:rollback_turn]"),
    ]);
    expect(calls[1]?.args).toEqual([
      "lesson",
      "add",
      "--task",
      "xiocode",
      "--glob",
      "config.ts",
      "--",
      expect.stringContaining("[xiocode:hard_steer]"),
    ]);

    const failing = await setupMockRailRepo({ lessonFail: true });
    await expect(
      recordRailImmunityLesson(
        { bin: failing.bin, root: failing.repo },
        {
          id: "im_fail",
          repoId: "r",
          createdAt: new Date().toISOString(),
          trigger: "hard_steer",
          lesson: "avoid bad edit",
        },
      ),
    ).rejects.toThrow(/lesson write error/);
  });
});

const siblingRailBin = path.resolve(process.cwd(), "..", "rail", "bin", "rail");
const realRailBin = resolveRailBinary(process.env)
  ?? (fs.existsSync(siblingRailBin) ? siblingRailBin : undefined);

describe.skipIf(!realRailBin)("rail real binary integration (isolated RAIL_HOME)", () => {
  it("works end-to-end with real rail CLI for policy, context, protected paths, and lessons", async () => {
    assert(realRailBin);
    const tmp = await makeTempDir("xio-real-rail-");
    const repo = path.join(tmp, "repo");
    const railHome = path.join(tmp, "rail-home");
    await mkdir(repo, { recursive: true });
    const realEnv = { ...process.env, RAIL_HOME: railHome };

    execFileSync("git", ["init"], { cwd: repo, env: realEnv });
    execFileSync(realRailBin, ["init"], { cwd: repo, env: realEnv });
    execFileSync(realRailBin, ["onboard", "--done"], { cwd: repo, env: realEnv });

    const cfgPath = path.join(repo, ".rail", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.protected_paths = [".env"];
    await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");

    execFileSync(realRailBin, ["start", "demo-task", "--title", "Demo", "--check", "echo ok"], {
      cwd: repo,
      env: realEnv,
    });

    const host = new ExtensionHost();
    const bridge = registerRailBridge({
      host,
      workspaceRoot: repo,
      sessionId: "real-s1",
      env: realEnv,
      railBin: realRailBin,
    });
    assert(bridge);

    const policy = await bridge.fetchPolicy();
    expect(policy.active_tasks?.[0]?.id).toBe("demo-task");
    const ctx = await bridge.fetchContext();
    expect(ctx).toContain("demo-task");

    const blocked = await host.emit("tool_call", {
      toolName: "write",
      input: { path: ".env" },
      call: { id: "real-c1", name: "write", args: { path: ".env" } },
    });
    expect(blocked[0]).toMatchObject({ block: true });

    await bridge.recordImmunityLesson({
      id: "im_real",
      repoId: "real",
      createdAt: new Date().toISOString(),
      trigger: "rollback",
      lesson: "Keep .env untouched",
      affectedFiles: ["src/index.ts"],
    });
    const lessonsJsonl = await readFile(path.join(repo, ".rail", "archive", "lessons.jsonl"), "utf8");
    expect(lessonsJsonl).toContain("[xiocode:rollback] Keep .env untouched");
    expect(lessonsJsonl).toContain("src/index.ts");
  });
});
