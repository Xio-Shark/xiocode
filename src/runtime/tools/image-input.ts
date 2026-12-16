import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { defineTool } from "../define-tool.ts";
import { FileReadSet } from "../file-read-set.ts";
import { FileShiftRegistry } from "../file-shift.ts";
import { Type } from "../schema.ts";
import { WorkspacePathPolicy } from "../workspace-path-policy.ts";

import type { ImageAttachment, ToolDefinition } from "../types.ts";

export const MAX_IMAGE_FILE_BYTES = 5 * 1024 * 1024;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function isSupportedImagePath(filePath: string): boolean {
  return EXT_TO_MIME[path.extname(filePath).toLowerCase()] !== undefined;
}

export function detectImageMimeFromBytes(buf: Uint8Array, extHint?: string): string | undefined {
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 6
    && buf[0] === 0x47
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39)
    && buf[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12
    && buf[0] === 0x52
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x46
    && buf[8] === 0x57
    && buf[9] === 0x45
    && buf[10] === 0x42
    && buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (extHint) {
    return EXT_TO_MIME[extHint.toLowerCase()];
  }
  return undefined;
}

export async function loadImageFromBuffer(
  buffer: Buffer,
  label: string,
  extHint?: string,
  maxBytes = MAX_IMAGE_FILE_BYTES,
): Promise<ImageAttachment> {
  if (buffer.byteLength === 0) {
    throw new Error(`image file is empty: ${label}`);
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error(`image exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${buffer.byteLength} bytes): ${label}`);
  }
  const mimeType = detectImageMimeFromBytes(buffer, extHint);
  if (!mimeType) {
    throw new Error(`unsupported or corrupted image format (supported: png, jpeg, webp, gif): ${label}`);
  }
  return {
    mimeType,
    data: buffer.toString("base64"),
    label,
    bytes: buffer.byteLength,
  };
}

/** Load a local image path for CLI `--image` attachments (cwd-relative or absolute). */
export async function loadCliImageFile(cwd: string, requestedPath: string): Promise<ImageAttachment> {
  const abs = path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(cwd, requestedPath);
  const info = await stat(abs);
  if (!info.isFile()) {
    throw new Error(`--image target is not a file: ${requestedPath}`);
  }
  if (info.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error(`--image exceeds ${Math.round(MAX_IMAGE_FILE_BYTES / (1024 * 1024))} MiB limit: ${requestedPath}`);
  }
  const buf = await readFile(abs);
  return loadImageFromBuffer(buf, requestedPath, path.extname(abs));
}

export async function readWorkspaceImageResult(input: Readonly<{
  cwd: string;
  pathPolicy: Promise<WorkspacePathPolicy>;
  readSet: FileReadSet;
  fileShift?: FileShiftRegistry;
  contextId?: string;
  requestedPath: string;
  toolCallId: string;
}>) {
  const filePath = path.isAbsolute(input.requestedPath)
    ? path.resolve(input.requestedPath)
    : path.resolve(input.cwd, input.requestedPath);
  const policy = await input.pathPolicy;
  const buf = await policy.readFile(input.requestedPath, input.toolCallId);
  const attachment = await loadImageFromBuffer(
    buf,
    input.requestedPath,
    path.extname(input.requestedPath),
  );
  await input.readSet.mark(filePath, { workspaceRoot: policy.workspaceRoot });
  await input.fileShift?.markRead(input.contextId ?? "main", filePath);
  return {
    content: [
      {
        type: "text" as const,
        text: `Image attached: ${input.requestedPath} (${attachment.mimeType}, ${attachment.bytes} bytes)`,
      },
    ],
    images: [attachment],
    isError: false,
  };
}

export function createViewImageTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  readSet: FileReadSet,
  fileShift?: FileShiftRegistry,
  contextId = "main",
): ToolDefinition {
  return defineTool({
    name: "view_image",
    description:
      "Attach a local image file (PNG, JPEG, WebP, or GIF, up to 5 MiB) into model context for visual inspection.",
    parameters: Type.Object({
      path: Type.String({ description: "Image file path relative to workspace or absolute." }),
    }, { required: ["path"] }),
    async execute(id, params) {
      const requestedPath = String(params.path ?? "");
      try {
        return await readWorkspaceImageResult({
          cwd,
          pathPolicy,
          readSet,
          fileShift,
          contextId,
          requestedPath,
          toolCallId: id,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `view_image failed: ${message}` }],
          isError: true,
        };
      }
    },
  });
}
