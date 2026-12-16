import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createSubagentTools, SubagentManager } from "./index.ts";
import type { LlmClient, StreamEvent } from "../types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Codex subagent collaboration (spawn_agent / send_input / wait_agent / close_agent)", () => {
  it("spawns concurrent agents, preserves multi-turn state across send_input, and supports worker edits", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "xio-subagents-"));
    tempDirs.push(dir);
    await writeFile(path.join(dir, "target.txt"), "before\n", "utf8");

    let callNum = 0;
    const client: LlmClient = {
      async complete() {
        return { content: "unused", toolCalls: [] };
      },
      async *completeStream(req): AsyncIterable<StreamEvent> {
        callNum += 1;
        const userText = req.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
        const toolNames = req.tools?.map((t) => t.function.name) ?? [];
        // Subagents must stay strictly non-recursive and shell-free.
        expect(toolNames).not.toContain("spawn_agent");
        expect(toolNames).not.toContain("bash");

        if (toolNames.includes("write") && req.messages[req.messages.length - 1]?.role !== "tool") {
          const toolCall = { id: `wc_${callNum}`, name: "write", arguments: { path: "note.txt", content: "from worker\n" } };
          yield { type: "tool_calls_done", toolCalls: [toolCall] };
          yield { type: "done", content: "", toolCalls: [toolCall], usage: { inputTokens: 1, outputTokens: 1, cacheTokens: 0, reasoningTokens: 0 } };
          return;
        }
        const reply = userText.includes("follow-up")
          ? `continued:${userText}`
          : `reply:${req.messages.at(-1)?.content ?? "ok"}`;
        yield { type: "text_delta", text: reply };
        yield { type: "done", content: reply, toolCalls: [], usage: { inputTokens: 2, outputTokens: 2, cacheTokens: 0, reasoningTokens: 0 } };
      },
    };

    const manager = new SubagentManager({
      cwd: dir,
      workspaceRoot: dir,
      getClient: () => client,
      getModel: () => ({ provider: "mock", id: "mock-model" }),
      getPermissionMode: () => "auto",
      getTrust: () => "trusted",
    });

    const tools = createSubagentTools(manager);
    const spawn = tools.find((t) => t.name === "spawn_agent")!;
    const sendInput = tools.find((t) => t.name === "send_input")!;
    const waitAgent = tools.find((t) => t.name === "wait_agent")!;
    const closeAgent = tools.find((t) => t.name === "close_agent")!;

    const s1 = await spawn.execute("c1", { message: "inspect code", role: "explorer", name: "exp1" });
    const s2 = await spawn.execute("c2", { message: "write note.txt", role: "worker", name: "wrk1" });
    const id1 = (s1.details as { id: string }).id;
    const id2 = (s2.details as { id: string }).id;

    const waited = await waitAgent.execute("w1", { ids: [id1, id2], wait_all: true });
    expect(waited.content[0]?.text).toContain("status=completed");
    expect(await readFile(path.join(dir, "note.txt"), "utf8")).toBe("from worker\n");

    await sendInput.execute("si1", { id: id1, message: "follow-up check" });
    const waited2 = await waitAgent.execute("w2", { ids: [id1], wait_all: true });
    expect(waited2.content[0]?.text).toContain("continued:inspect code\nfollow-up check");

    const closed = await closeAgent.execute("cl1", { id: id1 });
    expect(closed.content[0]?.text).toContain("status=closed");

    await manager.closeAll();
  });

  it("blocks write-capable worker subagents in strict mode and untrusted workspaces", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "xio-subagent-sec-"));
    tempDirs.push(dir);
    let mode: "strict" | "auto" = "strict";
    let trust: "trusted" | "untrusted" = "trusted";

    const manager = new SubagentManager({
      cwd: dir,
      workspaceRoot: dir,
      getClient: () => ({ complete: async () => ({ content: "ok", toolCalls: [] }) }),
      getModel: () => ({ provider: "mock", id: "m" }),
      getPermissionMode: () => mode,
      getTrust: () => trust,
    });

    await expect(manager.spawn({ message: "edit", role: "worker" })).rejects.toThrow(/strict\/read-only/);

    mode = "auto";
    trust = "untrusted";
    await expect(manager.spawn({ message: "edit", role: "worker" })).rejects.toThrow(/untrusted/);

    await manager.closeAll();
  });
});
