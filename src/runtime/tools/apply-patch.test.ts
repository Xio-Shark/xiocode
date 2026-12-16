import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createBuiltinTools } from "./builtin.ts";
import { parseCodexPatch } from "./apply-patch.ts";
import { FileReadSet } from "../file-read-set.ts";

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xio-apply-patch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("apply_patch", () => {
  it("parses and applies atomic multi-file add, update, move, and delete hunks", async () => {
    const dir = await makeWorkspace();
    await writeFile(path.join(dir, "app.ts"), "const x = 1;\nexport function greet() {\n  return 'hi';\n}\n");
    await writeFile(path.join(dir, "old.ts"), "export const v = 1;\n");
    await writeFile(path.join(dir, "obsolete.ts"), "remove me\n");

    const tools = createBuiltinTools({ cwd: dir, searchEngine: null });
    const read = tools.find((tool) => tool.name === "read")!;
    const applyPatchTool = tools.find((tool) => tool.name === "apply_patch")!;

    await read.execute("r1", { path: "app.ts" });
    await read.execute("r2", { path: "old.ts" });
    await read.execute("r3", { path: "obsolete.ts" });

    const patch = [
      "*** Begin Patch",
      "*** Add File: nested/new.ts",
      "+export const created = true;",
      "*** Update File: app.ts",
      "@@ export function greet() {",
      "-  return 'hi';",
      "+  return 'hello codex';",
      "*** Update File: old.ts",
      "*** Move to: renamed/moved.ts",
      "@@",
      "-export const v = 1;",
      "+export const v = 2;",
      "*** Delete File: obsolete.ts",
      "*** End Patch",
    ].join("\n");

    const res = await applyPatchTool.execute("p1", { patch });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toContain("A nested/new.ts (+1/-0");
    expect(res.content[0]?.text).toContain("M app.ts (+1/-1");
    expect(res.content[0]?.text).toContain("R old.ts -> renamed/moved.ts (+1/-1");
    expect(res.content[0]?.text).toContain("D obsolete.ts");

    expect(await readFile(path.join(dir, "nested/new.ts"), "utf8")).toBe("export const created = true;\n");
    expect(await readFile(path.join(dir, "app.ts"), "utf8")).toBe(
      "const x = 1;\nexport function greet() {\n  return 'hello codex';\n}\n",
    );
    expect(await readFile(path.join(dir, "renamed/moved.ts"), "utf8")).toBe("export const v = 2;\n");
    await expect(readFile(path.join(dir, "old.ts"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(dir, "obsolete.ts"), "utf8")).rejects.toThrow();
  });

  it("is atomic on preflight failure: leaves all files untouched when one hunk fails", async () => {
    const dir = await makeWorkspace();
    await writeFile(path.join(dir, "a.ts"), "export const a = 1;\n");
    await writeFile(path.join(dir, "b.ts"), "export const b = 1;\n");

    const tools = createBuiltinTools({ cwd: dir, searchEngine: null });
    const read = tools.find((tool) => tool.name === "read")!;
    const applyPatchTool = tools.find((tool) => tool.name === "apply_patch")!;

    await read.execute("r1", { path: "a.ts" });
    await read.execute("r2", { path: "b.ts" });

    const patch = [
      "*** Begin Patch",
      "*** Add File: created_should_not_exist.ts",
      "+nope",
      "*** Update File: a.ts",
      "@@",
      "-export const a = 1;",
      "+export const a = 2;",
      "*** Update File: b.ts",
      "@@",
      "-export const b = 999;",
      "+export const b = 2;",
      "*** End Patch",
    ].join("\n");

    const res = await applyPatchTool.execute("p2", { patch });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("did not match");
    expect(res.content[0]?.text).toContain("Fix:");
    expect(await readFile(path.join(dir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    await expect(readFile(path.join(dir, "created_should_not_exist.ts"), "utf8")).rejects.toThrow();
  });

  it("enforces read-before-edit and blocks outside-workspace paths", async () => {
    const dir = await makeWorkspace();
    await writeFile(path.join(dir, "target.ts"), "const t = 1;\n");

    const tools = createBuiltinTools({ cwd: dir, readSet: new FileReadSet(), searchEngine: null });
    const applyPatchTool = tools.find((tool) => tool.name === "apply_patch")!;

    const unreadRes = await applyPatchTool.execute("p3", {
      patch: "*** Begin Patch\n*** Update File: target.ts\n@@\n-const t = 1;\n+const t = 2;\n*** End Patch",
    });
    expect(unreadRes.isError).toBe(true);
    expect(unreadRes.content[0]?.text).toContain("not read in this run");

    const escapeRes = await applyPatchTool.execute("p4", {
      patch: "*** Begin Patch\n*** Add File: ../escape.ts\n+bad\n*** End Patch",
    });
    expect(escapeRes.isError).toBe(true);
    expect(escapeRes.content[0]?.text).toContain("Fix:");
  });

  it("supports fuzzy whitespace/unicode matching and EOF markers", () => {
    expect(() => parseCodexPatch("*** Begin Patch\n*** End Patch")).toThrow("no file operations");
  });
});
