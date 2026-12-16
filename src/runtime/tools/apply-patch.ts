import path from "node:path";

import { defineTool } from "../define-tool.ts";
import { FileReadSet } from "../file-read-set.ts";
import { FileShiftRegistry, type FileShiftInfo } from "../file-shift.ts";
import { FileWriteQueue, resolveWriteQueueKey } from "../file-write-queue.ts";
import { Type } from "../schema.ts";
import { hashContent } from "../verify/write-back.ts";
import { WorkspacePathPolicy, type StagedWorkspaceWrite } from "../workspace-path-policy.ts";
import { formatBlastRadiusAlert, probeBlastRadius } from "./blast-radius.ts";
import { withFixHint } from "./error-guidance.ts";

import type { ToolDefinition } from "../types.ts";

const BEGIN_PATCH_MARKER = "*** Begin Patch";
const END_PATCH_MARKER = "*** End Patch";
const ADD_FILE_PREFIX = "*** Add File: ";
const DELETE_FILE_PREFIX = "*** Delete File: ";
const UPDATE_FILE_PREFIX = "*** Update File: ";
const MOVE_TO_PREFIX = "*** Move to: ";
const END_OF_FILE_MARKER = "*** End of File";

export type PatchUpdateChunk = Readonly<{
  changeContext?: string;
  oldLines: readonly string[];
  newLines: readonly string[];
  isEndOfFile: boolean;
}>;

export type PatchHunk =
  | Readonly<{ kind: "add"; path: string; content: string; addedLines: number }>
  | Readonly<{ kind: "delete"; path: string }>
  | Readonly<{
      kind: "update";
      path: string;
      moveTo?: string;
      chunks: readonly PatchUpdateChunk[];
    }>;

export type CreateApplyPatchOptions = Readonly<{
  cwd: string;
  pathPolicy: Promise<WorkspacePathPolicy>;
  writeBackVerify: boolean;
  writeQueue: FileWriteQueue;
  readSet: FileReadSet;
  requireReadBeforeEdit: boolean;
  fileShift?: FileShiftRegistry;
  contextId?: string;
  onFileShift?: (info: FileShiftInfo) => void;
  searchEngine?: string | null;
}>;

export function parseCodexPatch(rawInput: string): readonly PatchHunk[] {
  const normalized = rawInput.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    throw new Error("apply_patch failed: patch is empty");
  }
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== BEGIN_PATCH_MARKER) {
    throw new Error(`apply_patch failed: patch must start with '${BEGIN_PATCH_MARKER}'`);
  }
  if (lines[lines.length - 1]?.trim() !== END_PATCH_MARKER) {
    throw new Error(`apply_patch failed: patch must end with '${END_PATCH_MARKER}'`);
  }

  const body = lines.slice(1, -1);
  const hunks: PatchHunk[] = [];
  let cursor = 0;

  while (cursor < body.length) {
    const line = body[cursor]!;
    if (line.trim() === "") {
      cursor += 1;
      continue;
    }
    if (line.startsWith(ADD_FILE_PREFIX)) {
      const targetPath = requireNonEmptyPath(line.slice(ADD_FILE_PREFIX.length), "Add File", cursor + 2);
      cursor += 1;
      const addedLines: string[] = [];
      while (cursor < body.length && !isSectionHeader(body[cursor]!)) {
        const entry = body[cursor]!;
        if (!entry.startsWith("+")) {
          throw new Error(
            `apply_patch failed: line ${cursor + 2} in Add File '${targetPath}' must start with '+'`,
          );
        }
        addedLines.push(entry.slice(1));
        cursor += 1;
      }
      const content = addedLines.length === 0 ? "" : `${addedLines.join("\n")}\n`;
      hunks.push({ kind: "add", path: targetPath, content, addedLines: addedLines.length });
      continue;
    }
    if (line.startsWith(DELETE_FILE_PREFIX)) {
      const targetPath = requireNonEmptyPath(line.slice(DELETE_FILE_PREFIX.length), "Delete File", cursor + 2);
      cursor += 1;
      while (cursor < body.length && body[cursor]!.trim() === "") {
        cursor += 1;
      }
      if (cursor < body.length && !isSectionHeader(body[cursor]!)) {
        throw new Error(
          `apply_patch failed: unexpected content under Delete File '${targetPath}' at line ${cursor + 2}`,
        );
      }
      hunks.push({ kind: "delete", path: targetPath });
      continue;
    }
    if (line.startsWith(UPDATE_FILE_PREFIX)) {
      const targetPath = requireNonEmptyPath(line.slice(UPDATE_FILE_PREFIX.length), "Update File", cursor + 2);
      cursor += 1;
      let moveTo: string | undefined;
      if (cursor < body.length && body[cursor]!.startsWith(MOVE_TO_PREFIX)) {
        moveTo = requireNonEmptyPath(body[cursor]!.slice(MOVE_TO_PREFIX.length), "Move to", cursor + 2);
        cursor += 1;
      }
      const chunks: PatchUpdateChunk[] = [];
      while (cursor < body.length && !isSectionHeader(body[cursor]!)) {
        if (body[cursor]!.trim() === "" && !startsChunkBody(body[cursor + 1])) {
          cursor += 1;
          continue;
        }
        const parsed = parseUpdateChunk(body, cursor, targetPath);
        chunks.push(parsed.chunk);
        cursor = parsed.nextCursor;
      }
      if (chunks.length === 0 && !moveTo) {
        throw new Error(`apply_patch failed: Update File '${targetPath}' contains no hunks or Move to directive`);
      }
      hunks.push({ kind: "update", path: targetPath, ...(moveTo ? { moveTo } : {}), chunks });
      continue;
    }
    throw new Error(`apply_patch failed: unexpected directive '${line}' at line ${cursor + 2}`);
  }

  if (hunks.length === 0) {
    throw new Error("apply_patch failed: no file operations found inside patch");
  }
  return hunks;
}

function isSectionHeader(line: string): boolean {
  return (
    line.startsWith(ADD_FILE_PREFIX)
    || line.startsWith(DELETE_FILE_PREFIX)
    || line.startsWith(UPDATE_FILE_PREFIX)
  );
}

function startsChunkBody(line: string | undefined): boolean {
  if (line === undefined) return false;
  return line === "@@" || line.startsWith("@@ ") || line.startsWith(" ") || line.startsWith("-") || line.startsWith("+");
}

function requireNonEmptyPath(raw: string, directive: string, lineNo: number): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`apply_patch failed: empty path in '${directive}' at line ${lineNo}`);
  }
  return trimmed;
}

function parseUpdateChunk(
  body: readonly string[],
  start: number,
  filePath: string,
): { chunk: PatchUpdateChunk; nextCursor: number } {
  let cursor = start;
  let changeContext: string | undefined;
  const first = body[cursor]!;
  if (first === "@@" || first.startsWith("@@ ")) {
    const rest = first === "@@" ? "" : first.slice(3);
    if (rest.length > 0) {
      changeContext = rest;
    }
    cursor += 1;
  } else if (!first.startsWith(" ") && !first.startsWith("-") && !first.startsWith("+")) {
    throw new Error(
      `apply_patch failed: expected '@@' or hunk line for '${filePath}' at line ${cursor + 2}, got '${first}'`,
    );
  }

  const oldLines: string[] = [];
  const newLines: string[] = [];
  let isEndOfFile = false;

  while (cursor < body.length) {
    const line = body[cursor]!;
    if (isSectionHeader(line) || line === "@@" || line.startsWith("@@ ")) {
      break;
    }
    if (line === END_OF_FILE_MARKER) {
      isEndOfFile = true;
      cursor += 1;
      break;
    }
    if (line === "") {
      // Models occasionally omit the leading space on blank context lines.
      oldLines.push("");
      newLines.push("");
      cursor += 1;
      continue;
    }
    const prefix = line[0];
    if (prefix === " ") {
      const value = line.slice(1);
      oldLines.push(value);
      newLines.push(value);
    } else if (prefix === "-") {
      oldLines.push(line.slice(1));
    } else if (prefix === "+") {
      newLines.push(line.slice(1));
    } else {
      throw new Error(
        `apply_patch failed: invalid hunk line prefix '${line}' for '${filePath}' at line ${cursor + 2}`,
      );
    }
    cursor += 1;
  }

  if (oldLines.length === 0 && newLines.length === 0) {
    throw new Error(`apply_patch failed: empty hunk for '${filePath}' at line ${start + 2}`);
  }
  return {
    chunk: {
      ...(changeContext !== undefined ? { changeContext } : {}),
      oldLines,
      newLines,
      isEndOfFile,
    },
    nextCursor: cursor,
  };
}

export function applyUpdateChunks(
  filePath: string,
  originalContent: string,
  chunks: readonly PatchUpdateChunk[],
): Readonly<{ nextContent: string; addedLines: number; removedLines: number }> {
  if (chunks.length === 0) {
    return { nextContent: originalContent, addedLines: 0, removedLines: 0 };
  }
  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = originalContent.endsWith("\n");
  const lines = originalContent.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline) {
    lines.pop();
  }

  let searchCursor = 0;
  let addedLines = 0;
  let removedLines = 0;

  for (const chunk of chunks) {
    let chunkStart = searchCursor;
    let foundIndex = -1;

    if (chunk.changeContext !== undefined) {
      const ctxIndex = findSequenceIndex(lines, [chunk.changeContext], searchCursor, false);
      if (ctxIndex === -1) {
        throw new Error(
          `apply_patch failed: context header '@@ ${chunk.changeContext}' not found in ${filePath}`,
        );
      }
      chunkStart = ctxIndex + 1;
      foundIndex = findSequenceIndex(lines, chunk.oldLines, chunkStart, chunk.isEndOfFile);
      if (foundIndex === -1 && chunk.oldLines[0] === chunk.changeContext) {
        foundIndex = findSequenceIndex(lines, chunk.oldLines, ctxIndex, chunk.isEndOfFile);
      }
    } else {
      foundIndex = findSequenceIndex(lines, chunk.oldLines, chunkStart, chunk.isEndOfFile);
    }

    if (foundIndex === -1) {
      const preview = chunk.oldLines.slice(0, 4).join("\n");
      throw new Error(`apply_patch failed: hunk did not match ${filePath}:\n${preview}`);
    }

    lines.splice(foundIndex, chunk.oldLines.length, ...chunk.newLines);
    searchCursor = foundIndex + chunk.newLines.length;
    addedLines += chunk.newLines.length;
    removedLines += chunk.oldLines.length;
  }

  const joined = lines.join(eol);
  const nextContent =
    lines.length === 0
      ? ""
      : hadTrailingNewline || joined.length > 0
        ? `${joined}${eol}`
        : joined;
  return { nextContent, addedLines, removedLines };
}

function findSequenceIndex(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
): number {
  if (pattern.length === 0) {
    return eof ? lines.length : Math.min(start, lines.length);
  }
  if (pattern.length > lines.length) {
    return -1;
  }

  const maxStart = lines.length - pattern.length;
  const searchBounds: Array<{ from: number; to: number }> = [];
  if (eof) {
    const eofStart = Math.max(start, maxStart);
    searchBounds.push({ from: eofStart, to: eofStart });
  }
  searchBounds.push({ from: Math.max(0, start), to: maxStart });

  const comparators: Array<(line: string) => string> = [
    (line) => line,
    (line) => line.replace(/[ \t]+$/g, ""),
    (line) => line.trim(),
    (line) => canonicalizeUnicodePunctuation(line.trim()),
  ];

  for (const normalize of comparators) {
    const normPattern = pattern.map(normalize);
    for (const bounds of searchBounds) {
      for (let i = bounds.from; i <= bounds.to; i += 1) {
        let match = true;
        for (let j = 0; j < normPattern.length; j += 1) {
          if (normalize(lines[i + j]!) !== normPattern[j]) {
            match = false;
            break;
          }
        }
        if (match) return i;
      }
    }
  }
  return -1;
}

function canonicalizeUnicodePunctuation(text: string): string {
  return text
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, "\"")
    .replace(/\u00A0/g, " ");
}

type PlannedMutation =
  | Readonly<{
      kind: "add";
      requestedPath: string;
      absPath: string;
      content: string;
      addedLines: number;
    }>
  | Readonly<{
      kind: "delete";
      requestedPath: string;
      absPath: string;
    }>
  | Readonly<{
      kind: "update";
      requestedPath: string;
      absPath: string;
      destRequestedPath: string;
      destAbsPath: string;
      oldContent: string;
      nextContent: string;
      addedLines: number;
      removedLines: number;
    }>;

async function runWithSortedPathLocks<T>(
  writeQueue: FileWriteQueue,
  paths: readonly string[],
  task: () => Promise<T>,
): Promise<T> {
  const keyed = await Promise.all(
    paths.map(async (p) => ({ raw: p, key: await resolveWriteQueueKey(p) })),
  );
  const uniqueByKey = new Map<string, string>();
  for (const item of keyed) {
    if (!uniqueByKey.has(item.key)) {
      uniqueByKey.set(item.key, item.raw);
    }
  }
  const ordered = [...uniqueByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, raw]) => raw);

  const runAt = (index: number): Promise<T> => {
    if (index >= ordered.length) return task();
    return writeQueue.run(ordered[index]!, () => runAt(index + 1));
  };
  return runAt(0);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(message: string) {
  return {
    content: [{ type: "text" as const, text: withFixHint("apply_patch", message) }],
    isError: true,
  };
}

export function createApplyPatchTool(options: CreateApplyPatchOptions): ToolDefinition {
  const {
    cwd,
    pathPolicy,
    writeBackVerify,
    writeQueue,
    readSet,
    requireReadBeforeEdit,
    fileShift,
    contextId = "main",
    onFileShift,
    searchEngine,
  } = options;

  return defineTool({
    name: "apply_patch",
    description:
      "Apply a Codex-style atomic multi-file patch enclosed in '*** Begin Patch' and '*** End Patch'. "
      + "Supports '*** Add File:', '*** Delete File:', '*** Update File:' (with optional '*** Move to:'), "
      + "and '@@' context hunks. All hunks are validated before any file is modified.",
    parameters: Type.Object({
      patch: Type.String({
        description: "Full patch text starting with '*** Begin Patch' and ending with '*** End Patch'.",
      }),
    }, { required: ["patch"] }),
    async execute(id, params) {
      const rawPatch = typeof params.patch === "string" ? params.patch : "";
      let hunks: readonly PatchHunk[];
      try {
        hunks = parseCodexPatch(rawPatch);
      } catch (error) {
        return fail(errorText(error));
      }

      const resolveAbs = (p: string) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p));
      const allLockPaths: string[] = [];
      for (const hunk of hunks) {
        allLockPaths.push(resolveAbs(hunk.path));
        if (hunk.kind === "update" && hunk.moveTo) {
          allLockPaths.push(resolveAbs(hunk.moveTo));
        }
      }

      try {
        return await runWithSortedPathLocks(writeQueue, allLockPaths, async () => {
          const policy = await pathPolicy;
          const seenTargets = new Set<string>();
          const plans: PlannedMutation[] = [];

          for (const hunk of hunks) {
            const absPath = resolveAbs(hunk.path);
            if (hunk.kind === "add") {
              const checked = await policy.resolve("write-file", hunk.path, id);
              if (checked.external) {
                return fail(`apply_patch failed: outside workspace path denied: ${checked.canonicalPath}`);
              }
              if (seenTargets.has(checked.canonicalPath)) {
                return fail(`apply_patch failed: duplicate patch target '${hunk.path}'`);
              }
              seenTargets.add(checked.canonicalPath);
              if (checked.kind === "regular-file") {
                return fail(`apply_patch failed: Add File target already exists: ${hunk.path}`);
              }
              if (checked.kind !== "missing") {
                return fail(`apply_patch failed: target is not a writable file path: ${hunk.path}`);
              }
              plans.push({
                kind: "add",
                requestedPath: hunk.path,
                absPath,
                content: hunk.content,
                addedLines: hunk.addedLines,
              });
              continue;
            }

            if (hunk.kind === "delete") {
              const checked = await policy.resolve("edit-file", hunk.path, id);
              if (checked.external) {
                return fail(`apply_patch failed: outside workspace path denied: ${checked.canonicalPath}`);
              }
              if (checked.kind !== "regular-file") {
                return fail(`apply_patch failed: Delete File target does not exist: ${hunk.path}`);
              }
              if (seenTargets.has(checked.canonicalPath)) {
                return fail(`apply_patch failed: duplicate patch target '${hunk.path}'`);
              }
              seenTargets.add(checked.canonicalPath);
              if (requireReadBeforeEdit) {
                if (!(await readSet.has(absPath))) {
                  return fail(`apply_patch blocked: path not read in this run before delete: ${absPath}`);
                }
                const drift = await readSet.validateMutation(absPath, {
                  workspaceRoot: policy.workspaceRoot,
                  mode: "write",
                });
                if (drift) {
                  return fail(
                    `apply_patch blocked: file changed on disk since last read (${drift.path}: expected rev ${drift.expectedRev}, current rev ${drift.currentRev})`,
                  );
                }
              }
              plans.push({ kind: "delete", requestedPath: hunk.path, absPath });
              continue;
            }

            const checked = await policy.resolve("edit-file", hunk.path, id);
            if (checked.external) {
              return fail(`apply_patch failed: outside workspace path denied: ${checked.canonicalPath}`);
            }
            if (checked.kind !== "regular-file") {
              return fail(`apply_patch failed: Update File target does not exist: ${hunk.path}`);
            }
            if (seenTargets.has(checked.canonicalPath)) {
              return fail(`apply_patch failed: duplicate patch target '${hunk.path}'`);
            }
            seenTargets.add(checked.canonicalPath);

            const destRequestedPath = hunk.moveTo ?? hunk.path;
            const destAbsPath = hunk.moveTo ? resolveAbs(hunk.moveTo) : absPath;
            if (hunk.moveTo) {
              const destChecked = await policy.resolve("write-file", hunk.moveTo, id);
              if (destChecked.external) {
                return fail(`apply_patch failed: outside workspace Move to denied: ${destChecked.canonicalPath}`);
              }
              if (seenTargets.has(destChecked.canonicalPath)) {
                return fail(`apply_patch failed: duplicate patch Move to target '${hunk.moveTo}'`);
              }
              seenTargets.add(destChecked.canonicalPath);
              if (destChecked.kind === "regular-file") {
                return fail(`apply_patch failed: Move to destination already exists: ${hunk.moveTo}`);
              }
            }

            if (requireReadBeforeEdit) {
              if (!(await readSet.has(absPath))) {
                return fail(`apply_patch blocked: path not read in this run before update: ${absPath}`);
              }
              const drift = await readSet.validateMutation(absPath, {
                workspaceRoot: policy.workspaceRoot,
                mode: "edit",
              });
              if (drift) {
                const header = `apply_patch blocked: file changed on disk since last read (${drift.path}: expected rev ${drift.expectedRev}, current rev ${drift.currentRev})`;
                return fail(drift.compactDiff ? `${header}\n\n${drift.compactDiff}` : header);
              }
            }

            const oldContent = (await policy.readFile(hunk.path, id)).toString("utf8");
            const applied = applyUpdateChunks(absPath, oldContent, hunk.chunks);
            plans.push({
              kind: "update",
              requestedPath: hunk.path,
              absPath,
              destRequestedPath,
              destAbsPath,
              oldContent,
              nextContent: applied.nextContent,
              addedLines: applied.addedLines,
              removedLines: applied.removedLines,
            });
          }

          // Phase 1: Stage all writes before publishing anything (all-or-nothing staging).
          const stagedWrites: Array<{
            plan: Extract<PlannedMutation, { kind: "add" | "update" }>;
            staged: StagedWorkspaceWrite;
          }> = [];
          try {
            for (const plan of plans) {
              if (plan.kind === "add") {
                const staged = await policy.stageWrite(plan.requestedPath, plan.content, id, "write-file");
                stagedWrites.push({ plan, staged });
              } else if (plan.kind === "update") {
                const op = plan.destRequestedPath === plan.requestedPath ? "edit-file" : "write-file";
                const staged = await policy.stageWrite(plan.destRequestedPath, plan.nextContent, id, op);
                stagedWrites.push({ plan, staged });
              }
            }
          } catch (error) {
            await Promise.allSettled(stagedWrites.map((entry) => entry.staged.discard()));
            throw error;
          }

          // Phase 2: Publish staged writes, remove deleted/moved sources, update readSet & shift state.
          for (const entry of stagedWrites) {
            await entry.staged.publish();
          }
          for (const plan of plans) {
            if (plan.kind === "delete") {
              await policy.removeFile(plan.requestedPath);
            } else if (plan.kind === "update" && plan.destRequestedPath !== plan.requestedPath) {
              await policy.removeFile(plan.requestedPath);
            }
          }

          const summaryLines = ["Success. Updated the following files:"];
          const blastAlerts: string[] = [];
          const changedPaths: string[] = [];

          for (const plan of plans) {
            if (plan.kind === "add") {
              changedPaths.push(plan.absPath);
              await readSet.mark(plan.absPath, { workspaceRoot: policy.workspaceRoot, kind: "write" });
              if (fileShift) {
                const readers = await fileShift.noteWrite(contextId, plan.absPath);
                if (readers.length > 0) onFileShift?.({ path: plan.absPath, writer: contextId, readers });
              }
              const sha = writeBackVerify ? `; sha256=${hashContent(plan.content).slice(0, 12)}` : "";
              summaryLines.push(`A ${plan.requestedPath} (+${plan.addedLines}/-0${sha})`);
              continue;
            }
            if (plan.kind === "delete") {
              changedPaths.push(plan.absPath);
              summaryLines.push(`D ${plan.requestedPath}`);
              continue;
            }
            changedPaths.push(plan.destAbsPath);
            if (plan.destAbsPath !== plan.absPath) changedPaths.push(plan.absPath);
            await readSet.mark(plan.destAbsPath, { workspaceRoot: policy.workspaceRoot, kind: "write" });
            if (fileShift) {
              const readers = await fileShift.noteWrite(contextId, plan.destAbsPath);
              if (readers.length > 0) onFileShift?.({ path: plan.destAbsPath, writer: contextId, readers });
            }
            try {
              const report = await probeBlastRadius(
                cwd,
                plan.destAbsPath,
                plan.oldContent,
                plan.nextContent,
                { engine: searchEngine },
              );
              if (report) {
                const alert = formatBlastRadiusAlert(report);
                if (alert) blastAlerts.push(alert);
              }
            } catch {
              // Non-blocking blast-radius probe
            }
            const sha = writeBackVerify ? `; sha256=${hashContent(plan.nextContent).slice(0, 12)}` : "";
            const label =
              plan.destRequestedPath !== plan.requestedPath
                ? `R ${plan.requestedPath} -> ${plan.destRequestedPath}`
                : `M ${plan.requestedPath}`;
            summaryLines.push(`${label} (+${plan.addedLines}/-${plan.removedLines}${sha})`);
          }

          return {
            content: [{ type: "text", text: `${summaryLines.join("\n")}${blastAlerts.join("")}` }],
            details: { changedPaths },
            isError: false,
          };
        });
      } catch (error) {
        return fail(errorText(error));
      }
    },
  });
}
