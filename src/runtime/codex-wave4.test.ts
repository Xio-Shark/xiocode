import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { registerContextCommands } from "./context-commands.ts";
import { ExtensionHost } from "./extension-host.ts";
import { registerCodexInspectionCommands } from "./review-commands.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Codex inspection commands (/context, /diff, /review)", () => {
  it("/context reports system, tools, goal, and history token breakdown", async () => {
    const host = new ExtensionHost();
    host.setSystemPrompt("Base prompt\n[agents_md]\n<persistent_mode_instructions>");
    host.registerTool({
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      async execute() {
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
    registerContextCommands({
      host,
      compact: async () => undefined,
      getMessages: () => [
        { role: "user", content: "hello world" },
        { role: "assistant", content: "hi there" },
      ],
      getModelId: () => "astra/gpt-6.3-astra",
      getContextWindow: () => 1_000_000,
      getTokenBudget: () => 48_000,
      getMaxMessages: () => 80,
      getGoalSummary: () => "goal-1 (active, round 1/5)",
    });

    const out = await host.runCommand("context");
    expect(typeof out).toBe("string");
    expect(String(out)).toContain("astra/gpt-6.3-astra");
    expect(String(out)).toContain("agents_md=yes");
    expect(String(out)).toContain("goal=yes");
    expect(String(out)).toContain("Tool schemas");
    expect(String(out)).toContain("goal-1 (active, round 1/5)");
  });

  it("/diff shows git diff preview and /review temporarily switches to strict mode", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "xio-diff-rev-"));
    tempDirs.push(dir);
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "xio@test"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "xio"], { cwd: dir });
    await writeFile(path.join(dir, "index.ts"), "export const a = 1;\n");
    await execFileAsync("git", ["add", "index.ts"], { cwd: dir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
    await writeFile(path.join(dir, "index.ts"), "export const a = 2;\n");

    const host = new ExtensionHost();
    let mode: "strict" | "auto" | "full" = "auto";
    const seenModesDuringPrompt: string[] = [];
    registerCodexInspectionCommands({
      host,
      getWorkspaceRoot: () => dir,
      getPermissionMode: () => mode,
      setPermissionMode: (next) => {
        mode = next;
        return mode;
      },
      runPrompt: async (prompt) => {
        seenModesDuringPrompt.push(mode);
        expect(prompt).toContain("+export const a = 2;");
        return { text: "[P2] verify change", success: true };
      },
    });

    const diffOut = await host.runCommand("diff");
    expect(String(diffOut)).toContain("+export const a = 2;");

    const reviewOut = await host.runCommand("review");
    expect(reviewOut).toBe("[P2] verify change");
    expect(seenModesDuringPrompt).toEqual(["strict"]);
    expect(mode).toBe("auto");
  });
});
