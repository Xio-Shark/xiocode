import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { FileReadSet } from "./file-read-set.ts";
import { createBuiltinTools } from "./tools/builtin.ts";
import type { ToolDefinition } from "./types.ts";

function toolByName(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

async function runTool(
  tool: ToolDefinition,
  params: Record<string, unknown>,
  callId = "call-1",
): Promise<{ text: string; isError: boolean }> {
  const result = await tool.execute(callId, params);
  const text = result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  return { text, isError: Boolean(result.isError) };
}

describe("SessionView causal read/edit/write guard", () => {
  it("blocks stale edit and overwrite-write with compact diff when disk changed after read, then unblocks on re-read", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "xio-session-view-stale-"));
    try {
      const target = path.join(root, "service.ts");
      await writeFile(
        target,
        [
          "export function computeTotal(price: number): number {",
          "  return price * 1;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const readSet = new FileReadSet();
      const tools = createBuiltinTools({ cwd: root, workspaceRoot: root, readSet });
      const read = toolByName(tools, "read");
      const edit = toolByName(tools, "edit");
      const write = toolByName(tools, "write");

      const firstRead = await runTool(read, { path: "service.ts" }, "r1");
      expect(firstRead.isError).toBe(false);

      // External actor modifies the same function on disk behind the agent's back.
      await writeFile(
        target,
        [
          "export function computeTotal(price: number): number {",
          "  return price * 2;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const staleEdit = await runTool(edit, {
        path: "service.ts",
        old_string: "export function computeTotal(price: number): number {",
        new_string: "export function computeTotal(price: number, tax = 0): number {",
      }, "e1");
      expect(staleEdit.isError).toBe(true);
      expect(staleEdit.text).toContain("edit blocked: file changed on disk since last read");
      expect(staleEdit.text).toContain("-  return price * 1;");
      expect(staleEdit.text).toContain("+  return price * 2;");
      expect(staleEdit.text).toContain("Fix:");

      const staleWrite = await runTool(write, {
        path: "service.ts",
        content: "export const overwritten = true;\n",
      }, "w1");
      expect(staleWrite.isError).toBe(true);
      expect(staleWrite.text).toContain("write blocked: file changed on disk since last read");

      // Re-reading refreshes the causal baseline and permits subsequent sequential edits.
      await runTool(read, { path: "service.ts" }, "r2");
      const cleanEdit1 = await runTool(edit, {
        path: "service.ts",
        old_string: "return price * 2;",
        new_string: "return price * 3;",
      }, "e2");
      expect(cleanEdit1.isError).toBe(false);

      // Consecutive edits by THIS session advance baseline without requiring redundant re-reads.
      const cleanEdit2 = await runTool(edit, {
        path: "service.ts",
        old_string: "return price * 3;",
        new_string: "return price * 4;",
      }, "e3");
      expect(cleanEdit2.isError).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("permits edit via Symbol-Slice Early Cutoff when external changes only touch comments or unrelated symbols", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "xio-session-view-cutoff-"));
    try {
      const target = path.join(root, "module.ts");
      const padding = Array.from({ length: 20 }, (_, idx) => `// header line ${idx + 1}`);
      await writeFile(
        target,
        [
          ...padding,
          "export function alpha(): number {",
          "  return 10;",
          "}",
          "",
          "export function omega(): number {",
          "  return 99;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const readSet = new FileReadSet();
      const tools = createBuiltinTools({ cwd: root, workspaceRoot: root, readSet });
      const read = toolByName(tools, "read");
      const edit = toolByName(tools, "edit");

      // Partial slice read covering only `alpha` (lines 21-24).
      const sliceRead = await runTool(read, { path: "module.ts", offset: 21, limit: 4 }, "r-slice");
      expect(sliceRead.isError).toBe(false);
      expect(sliceRead.text).toContain("export function alpha()");

      // External formatter / peer agent modifies `omega` and comments, leaving `alpha` untouched.
      await writeFile(
        target,
        [
          ...padding,
          "// external comment added above alpha",
          "export function alpha(): number {",
          "  return 10;",
          "}",
          "",
          "export function omega(): number {",
          "  return 777;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const cutoffEdit = await runTool(edit, {
        path: "module.ts",
        old_string: "export function alpha(): number {\n  return 10;\n}",
        new_string: "export function alpha(): number {\n  return 42;\n}",
      }, "e-cutoff");
      expect(cutoffEdit.isError).toBe(false);

      const stats = await readSet.causalStats(root);
      expect(stats.earlyCutoffHits).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("emits a one-shot compact drift notice after bash mutates a previously read file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "xio-session-view-bash-"));
    try {
      const target = path.join(root, "config.json");
      await writeFile(target, '{\n  "port": 3000\n}\n', "utf8");

      const readSet = new FileReadSet();
      const tools = createBuiltinTools({ cwd: root, workspaceRoot: root, readSet });
      const read = toolByName(tools, "read");
      const bash = toolByName(tools, "bash");

      await runTool(read, { path: "config.json" }, "r1");

      const mutated = await runTool(bash, {
        command: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync('config.json', '{\\n  \\"port\\": 8080\\n}\\n')"`,
      }, "b1");
      expect(mutated.isError).toBe(false);
      expect(mutated.text).toContain("[kernel session-view: previously read file(s) changed during command]");
      expect(mutated.text).toContain("config.json");
      expect(mutated.text).toContain('+"port": 8080'.replace('+"', '+  "'));

      // Subsequent bash call without further changes does not spam duplicate drift notices.
      const quiet = await runTool(bash, { command: "true" }, "b2");
      expect(quiet.isError).toBe(false);
      expect(quiet.text).not.toContain("[kernel session-view:");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces configurable SessionView memory bounds (maxTrackedFiles / maxTotalExcerptBytes) and reports totalExcerptBytes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "xio-session-view-bounds-"));
    try {
      for (const name of ["a.ts", "b.ts", "c.ts"]) {
        await writeFile(path.join(root, name), `export const file = "${name}";\n`, "utf8");
      }
      const readSet = new FileReadSet({ maxTrackedFiles: 2, maxTotalExcerptBytes: 1024 });
      const tools = createBuiltinTools({ cwd: root, workspaceRoot: root, readSet });
      const read = toolByName(tools, "read");

      await runTool(read, { path: "a.ts" }, "r1");
      await runTool(read, { path: "b.ts" }, "r2");
      await runTool(read, { path: "c.ts" }, "r3");

      const stats = await readSet.causalStats(root);
      expect(stats.trackedFiles).toBe(2);
      expect(stats.totalExcerptBytes).toBeGreaterThan(0);
      expect(stats.totalExcerptBytes).toBeLessThanOrEqual(1024);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
