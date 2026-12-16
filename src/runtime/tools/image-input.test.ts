import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createBuiltinTools } from "./builtin.ts";
import { loadCliImageFile } from "./image-input.ts";
import { buildResponsesInput } from "../providers/openai-responses.ts";

const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xio-image-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("multimodal image support", () => {
  it("loads image attachments via view_image and read auto-detection", async () => {
    const dir = await makeWorkspace();
    const imgPath = path.join(dir, "pixel.png");
    await writeFile(imgPath, ONE_BY_ONE_PNG);

    const tools = createBuiltinTools({ cwd: dir, searchEngine: null });
    const viewImage = tools.find((tool) => tool.name === "view_image")!;
    const readTool = tools.find((tool) => tool.name === "read")!;

    const res1 = await viewImage.execute("v1", { path: "pixel.png" });
    expect(res1.isError).toBeFalsy();
    expect(res1.content[0]?.type).toBe("text");
    expect(res1.images?.[0]).toMatchObject({
      mimeType: "image/png",
      data: ONE_BY_ONE_PNG.toString("base64"),
    });

    const res2 = await readTool.execute("r1", { path: "pixel.png" });
    expect(res2.isError).toBeFalsy();
    expect(res2.images?.[0]).toMatchObject({ mimeType: "image/png" });
  });

  it("loads local CLI images and enforces workspace boundary / text-only fallback", async () => {
    const dir = await makeWorkspace();
    const imgPath = path.join(dir, "cli.png");
    await writeFile(imgPath, ONE_BY_ONE_PNG);
    const loaded = await loadCliImageFile(dir, "cli.png");
    expect(loaded.mimeType).toBe("image/png");

    const tools = createBuiltinTools({ cwd: dir, searchEngine: null });
    const viewImage = tools.find((tool) => tool.name === "view_image")!;
    const escapeRes = await viewImage.execute("v2", { path: "../outside.png" });
    expect(escapeRes.isError).toBe(true);

    const withImg = buildResponsesInput([
      { role: "user", content: "inspect", images: [loaded] },
      { role: "tool", toolCallId: "t1", name: "view_image", content: "ok", images: [loaded] },
    ], true);
    expect(withImg[0]).toMatchObject({
      role: "user",
      content: [
        { type: "input_text", text: "inspect" },
        { type: "input_image", image_url: `data:image/png;base64,${loaded.data}` },
      ],
    });
    expect(withImg[1]).toMatchObject({
      type: "function_call_output",
      call_id: "t1",
      output: [
        { type: "input_text", text: "ok" },
        { type: "input_image", image_url: `data:image/png;base64,${loaded.data}` },
      ],
    });

    const textOnly = buildResponsesInput([{ role: "user", content: "inspect", images: [loaded] }], false);
    expect(textOnly[0]).toMatchObject({
      role: "user",
      content: "inspect\n[image omitted: active model does not support image input]",
    });
  });
});
