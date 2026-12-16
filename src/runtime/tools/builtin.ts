import { access, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { applyPatch, parsePatch } from "diff";

import { defineTool } from "../define-tool.ts";
import { FileReadSet } from "../file-read-set.ts";
import { FileShiftRegistry, type FileShiftInfo } from "../file-shift.ts";
import { FileWriteQueue } from "../file-write-queue.ts";
import { kernelSessionIfAvailable, OUTPUT_BUDGET_PRESETS, runSupervisedProcessGated } from "../process/index.ts";
import type { BackgroundJobInfo } from "../process/background-jobs.ts";
import { WorkspacePathPolicy, type CheckedWorkspacePath } from "../workspace-path-policy.ts";
import { GrepSeenState, annotateGrepOutput } from "./grep-outline.ts";
import { Type } from "../schema.ts";
import { hashContent } from "../verify/write-back.ts";
import { createApplyPatchTool } from "./apply-patch.ts";
import { createViewImageTool, isSupportedImagePath, readWorkspaceImageResult } from "./image-input.ts";
import { formatBlastRadiusAlert, probeBlastRadius } from "./blast-radius.ts";
import { withFixHint } from "./error-guidance.ts";
import {
  matchGlob,
  nodeBackendNote,
  resolveGlobEngine,
  resolveGrepEngine,
  runGlobWithEngine,
  runGrepWithEngine,
} from "./search-backend.ts";

import type { ToolDefinition } from "../types.ts";
import { buildChildEnv } from "../secret-environment.ts";
import { classifyCommandExecution } from "../command-risk.ts";

/**
 * Max lines one `read` returns when the caller omits `limit`. Sized so a slice
 * stays under the tool_result budget for typical line lengths (~100 chars).
 */
const DEFAULT_READ_LINE_CAP = 120;

export type BuiltinToolsOptions = Readonly<{
  cwd?: string;
  /** When set, write/edit paths must stay inside this workspace root. */
  workspaceRoot?: string;
  /** Shared session path capability policy. A lazy policy is created when omitted. */
  pathPolicy?: WorkspacePathPolicy;
  writeBackVerify?: boolean;
  /**
   * Override search backend for tests:
   * - `null` / `"node"` → Node walker
   * - `"ugrep"` | `"rg"` | `"grep"` → force that engine if present
   * - absolute path → treat as rg-compatible binary (legacy)
   * - omit → auto: ugrep → rg → grep → node (grep); ugrep → rg → bfs → find → node (glob)
   */
  searchEngine?: string | null;
  /**
   * @deprecated Use `searchEngine`. Kept for tests: `null` forces Node; path forces rg-compatible binary.
   */
  rgBinary?: string | null;
  /**
   * Shared write/edit queue (realpath-keyed). When omitted, a fresh queue is created
   * for this tool set so same-path mutations still serialize within the set.
   */
  writeQueue?: FileWriteQueue;
  /**
   * Session/run read tracker. When omitted, a fresh set is created for this tool set.
   * Clear on new user turn (session `beforePrompt`); keep across abort within a run.
   */
  readSet?: FileReadSet;
  /**
   * Require a successful `read` (or prior successful write/edit) before edit or
   * overwrite-write. Default true. Set false to rollback ([tools] require_read_before_edit).
   */
  requireReadBeforeEdit?: boolean;
  /**
   * Session grep outline memory (structure-aware grep). When omitted, a fresh state is
   * created for this tool set. Cleared on new user turn alongside `readSet`.
   */
  grepSeen?: GrepSeenState;
  /** Disable the grep structure outline (default enabled). */
  grepOutline?: boolean;
  /**
   * Cross-context file-shift registry (shared across main + explore workers). When a write
   * lands on a path another context read, `onFileShift` fires. Omit to disable detection.
   */
  fileShift?: FileShiftRegistry;
  /** Logical context id for this tool set (main agent vs an explore worker). Default "main". */
  contextId?: string;
  /** Called once when a write shifts a file another context had read. */
  onFileShift?: (info: FileShiftInfo) => void;
  /**
   * Explicit env for bash children. When omitted, uses the scrubbed base allowlist
   * from process.env (never full inheritance).
   */
  childEnv?: NodeJS.ProcessEnv;
}>;

export {
  resolveRgBinary,
  resolveGrepEngine,
  resolveGlobEngine,
  resetRgBinaryCacheForTests,
  resetSearchBackendCacheForTests,
  formatRecommendedCliToolsNotice,
  probeRecommendedTools,
  RECOMMENDED_CLI_TOOLS,
} from "./search-backend.ts";

export function createBuiltinTools(options: BuiltinToolsOptions = {}): readonly ToolDefinition[] {
  const cwd = options.cwd ?? process.cwd();
  const workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : path.resolve(cwd);
  const writeBackVerify = options.writeBackVerify !== false;
  const searchOverride = options.searchEngine !== undefined ? options.searchEngine : options.rgBinary;
  const writeQueue = options.writeQueue ?? new FileWriteQueue();
  const readSet = options.readSet ?? new FileReadSet();
  const requireReadBeforeEdit = options.requireReadBeforeEdit !== false;
  const grepSeen = options.grepSeen ?? new GrepSeenState();
  const grepOutline = options.grepOutline !== false;
  const fileShift = options.fileShift;
  const contextId = options.contextId ?? "main";
  const onFileShift = options.onFileShift;
  const pathPolicy = options.pathPolicy
    ? Promise.resolve(options.pathPolicy)
    : WorkspacePathPolicy.create({ workspaceRoot, cwd });
  const childEnv = options.childEnv ?? buildChildEnv(process.env);
  return [
    createReadTool(cwd, pathPolicy, readSet, fileShift, contextId),
    createViewImageTool(cwd, pathPolicy, readSet, fileShift, contextId),
    createWriteTool(cwd, pathPolicy, writeBackVerify, writeQueue, readSet, requireReadBeforeEdit, fileShift, contextId, onFileShift),
    createEditTool(cwd, pathPolicy, writeBackVerify, writeQueue, readSet, requireReadBeforeEdit, fileShift, contextId, onFileShift, searchOverride),
    createApplyPatchTool({
      cwd,
      pathPolicy,
      writeBackVerify,
      writeQueue,
      readSet,
      requireReadBeforeEdit,
      ...(fileShift ? { fileShift } : {}),
      contextId,
      ...(onFileShift ? { onFileShift } : {}),
      ...(searchOverride !== undefined ? { searchEngine: searchOverride } : {}),
    }),
    createBashTool(cwd, childEnv, pathPolicy, readSet),
    createJobsTool(cwd),
    createGrepTool(cwd, pathPolicy, searchOverride, grepOutline ? grepSeen : undefined),
    createGlobTool(cwd, pathPolicy, searchOverride),
  ];
}

function createReadTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  readSet: FileReadSet,
  fileShift?: FileShiftRegistry,
  contextId = "main",
): ToolDefinition {
  return defineTool({
    name: "read",
    description: "Read a file. Optionally limit to a line range with offset and limit.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace or absolute." }),
      offset: Type.Number({ description: "1-based start line (optional)." }),
      limit: Type.Number({ description: "Max number of lines to return (optional)." }),
    }, { required: ["path"] }),
    async execute(id, params) {
      const requestedPath = String(params.path);
      const filePath = resolvePath(cwd, requestedPath);
      try {
        if (params.offset === undefined && params.limit === undefined && isSupportedImagePath(requestedPath)) {
          return await readWorkspaceImageResult({
            cwd,
            pathPolicy,
            readSet,
            fileShift,
            contextId,
            requestedPath,
            toolCallId: id,
          });
        }
        const policy = await pathPolicy;
        const content = (await policy.readFile(requestedPath, id)).toString("utf8");
        const lines = content.split("\n");
        const offset = typeof params.offset === "number" && params.offset > 0 ? Math.floor(params.offset) : 1;
        const requestedLimit = typeof params.limit === "number" && params.limit > 0 ? Math.floor(params.limit) : undefined;
        // An omitted limit used to mean "whole file": a 600-line spill (e.g. a browser
        // snapshot) blew the tool_result budget, spilled again, and cost the model a
        // round trip per retry. Default to one slice and say how to continue.
        const limit = requestedLimit ?? DEFAULT_READ_LINE_CAP;
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = slice.map((line, index) => `${offset + index}|${line}`).join("\n");
        const lastLine = offset + slice.length - 1;
        const total = lines.length;
        const nextOffset = slice.length === 0 ? undefined : lastLine + 1;
        const body =
          requestedLimit === undefined && nextOffset !== undefined && nextOffset <= total
            ? `${numbered}\n\n[file has ${total} lines; showing ${offset}-${lastLine}. continue with offset=${nextOffset}]`
            : numbered;
        const isPartialSlice = offset > 1 || lastLine < total;
        const symbols = isPartialSlice ? extractSliceSymbols(slice) : [];
        await readSet.mark(filePath, {
          workspaceRoot: policy.workspaceRoot,
          startLine: offset,
          endLine: Math.max(offset, lastLine),
          ...(symbols.length > 0 ? { symbols } : {}),
        });
        await fileShift?.markRead(contextId, filePath);
        return textResult(body);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult("read", message);
      }
    },
  });
}

/** Emit a file-shift notification once when a write lands on a path another context read. */
async function noteFileShift(
  fileShift: FileShiftRegistry | undefined,
  contextId: string,
  onFileShift: ((info: FileShiftInfo) => void) | undefined,
  filePath: string,
): Promise<void> {
  if (!fileShift) return;
  const readers = await fileShift.noteWrite(contextId, filePath);
  if (readers.length > 0) {
    onFileShift?.({ path: filePath, writer: contextId, readers });
  }
}

function createWriteTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  writeBackVerify: boolean,
  writeQueue: FileWriteQueue,
  readSet: FileReadSet,
  requireReadBeforeEdit: boolean,
  fileShift?: FileShiftRegistry,
  contextId = "main",
  onFileShift?: (info: FileShiftInfo) => void,
): ToolDefinition {
  return defineTool({
    name: "write",
    description:
      "Write content to a file, creating parent directories as needed. Content is verified by read-back. "
      + "Overwriting an existing file requires a prior successful read (or write/edit) of that path.",
    parameters: Type.Object({
      path: Type.String({ description: "File path to write." }),
      content: Type.String({ description: "Full file content." }),
    }),
    async execute(id, params) {
      const requestedPath = String(params.path);
      const filePath = resolvePath(cwd, requestedPath);
      try {
        return await writeQueue.run(filePath, async () => {
          const policy = await pathPolicy;
          const checked = await policy.resolve("write-file", requestedPath, id);
          if (requireReadBeforeEdit && checked.kind === "regular-file") {
            if (!(await readSet.has(filePath))) {
              return errorResult(
                "write",
                `write blocked: path not read in this run before overwrite: ${filePath}`,
              );
            }
            const drift = await readSet.validateMutation(filePath, {
              workspaceRoot: policy.workspaceRoot,
              mode: "write",
            });
            if (drift) {
              return errorResult("write", formatMutationDriftError("write", drift));
            }
          }
          const content = String(params.content ?? "");
          await policy.writeFileAtomic(requestedPath, content);
          await readSet.mark(filePath, { workspaceRoot: policy.workspaceRoot, kind: "write" });
          await noteFileShift(fileShift, contextId, onFileShift, filePath);
          if (!writeBackVerify) {
            return textResult(`wrote ${filePath}`);
          }
          return textResult(
            `wrote ${filePath}; write-back ok sha256=${hashContent(content).slice(0, 12)}`,
          );
        });
      } catch (error) {
        return errorResult("write", errorMessage(error));
      }
    },
  });
}

function createEditTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  writeBackVerify: boolean,
  writeQueue: FileWriteQueue,
  readSet: FileReadSet,
  requireReadBeforeEdit: boolean,
  fileShift?: FileShiftRegistry,
  contextId = "main",
  onFileShift?: (info: FileShiftInfo) => void,
  searchEngine?: string | null,
): ToolDefinition {
  return defineTool({
    name: "edit",
    description:
      "Edit a file by exact unique old_string→new_string replace (default), optional replace_all, " +
      "or optional unified patch. On not-found, one whitespace-normalized fuzzy retry may apply. " +
      "Requires a prior successful read (or write/edit) of the path in this run. " +
      "Result is verified by read-back.",
    parameters: Type.Object({
      path: Type.String({ description: "File path to edit." }),
      old_string: Type.String({ description: "Exact text to find (required unless patch is set)." }),
      new_string: Type.String({ description: "Replacement text (required unless patch is set)." }),
      replace_all: Type.Boolean({ description: "Replace every occurrence instead of requiring uniqueness." }),
      patch: Type.String({ description: "Unified diff to apply to this file instead of old/new replace." }),
    }, { required: ["path"] }),
    async execute(id, params) {
      const requestedPath = String(params.path);
      const filePath = resolvePath(cwd, requestedPath);
      try {
        if (params.offset === undefined && params.limit === undefined && isSupportedImagePath(requestedPath)) {
          return await readWorkspaceImageResult({
            cwd,
            pathPolicy,
            readSet,
            fileShift,
            contextId,
            requestedPath,
            toolCallId: id,
          });
        }
        const policy = await pathPolicy;
        await policy.resolve("edit-file", requestedPath, id);
        if (requireReadBeforeEdit && !(await readSet.has(filePath))) {
          return errorResult(
            "edit",
            `edit blocked: path not read in this run before edit: ${filePath}`,
          );
        }
        return await writeQueue.run(filePath, async () => {
          // Re-check after queue entry — another writer may have replaced the path.
          await policy.resolve("edit-file", requestedPath);
          if (requireReadBeforeEdit && !(await readSet.has(filePath))) {
            return errorResult(
              "edit",
              `edit blocked: path not read in this run before edit: ${filePath}`,
            );
          }
          if (requireReadBeforeEdit) {
            const drift = await readSet.validateMutation(filePath, {
              workspaceRoot: policy.workspaceRoot,
              mode: "edit",
            });
            if (drift) {
              return errorResult("edit", formatMutationDriftError("edit", drift));
            }
          }
          const content = (await policy.readFile(requestedPath)).toString("utf8");
          const patchText = typeof params.patch === "string" ? params.patch : undefined;
          if (patchText !== undefined && patchText.length > 0) {
            const patched = applyUnifiedPatch(content, patchText);
            if (!patched.ok) {
              return errorResult("edit", patched.error);
            }
            return finishEdit(
              cwd,
              policy,
              requestedPath,
              filePath,
              content,
              patched.next,
              writeBackVerify,
              readSet,
              false,
              fileShift,
              contextId,
              onFileShift,
              searchEngine,
            );
          }

          if (params.old_string === undefined || params.new_string === undefined) {
            return errorResult("edit", "edit failed: old_string and new_string are required unless patch is set");
          }
          const oldString = String(params.old_string);
          const newString = String(params.new_string);
          const replaceAll = params.replace_all === true;
          const replaced = replaceInFileContent(filePath, content, oldString, newString, replaceAll);
          if (!replaced.ok) {
            return errorResult("edit", replaced.error);
          }
          return finishEdit(
            cwd,
            policy,
            requestedPath,
            filePath,
            content,
            replaced.next,
            writeBackVerify,
            readSet,
            replaced.fuzzy,
            fileShift,
            contextId,
            onFileShift,
            searchEngine,
          );
        });
      } catch (error) {
        return errorResult("edit", errorMessage(error));
      }
    },
  });
}

async function finishEdit(
  cwd: string,
  pathPolicy: WorkspacePathPolicy,
  requestedPath: string,
  filePath: string,
  oldContent: string,
  next: string,
  writeBackVerify: boolean,
  readSet: FileReadSet,
  fuzzy = false,
  fileShift?: FileShiftRegistry,
  contextId = "main",
  onFileShift?: (info: FileShiftInfo) => void,
  searchEngine?: string | null,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError: boolean }> {
  await pathPolicy.writeFileAtomic(requestedPath, next, undefined, "edit-file");
  const fuzzyNote = fuzzy ? "; fuzzy: whitespace normalized" : "";

  let blastNote = "";
  try {
    const report = await probeBlastRadius(cwd, filePath, oldContent, next, { engine: searchEngine });
    if (report) {
      blastNote = formatBlastRadiusAlert(report);
    }
  } catch {
    // Non-blocking probe failure
  }

  await readSet.mark(filePath, { workspaceRoot: pathPolicy.workspaceRoot, kind: "write" });
  await noteFileShift(fileShift, contextId, onFileShift, filePath);
  if (!writeBackVerify) {
    return textResult(`edited ${filePath}${fuzzyNote}${blastNote}`);
  }
  return textResult(
    `edited ${filePath}${fuzzyNote}; write-back ok sha256=${hashContent(next).slice(0, 12)}${blastNote}`,
  );
}

type EditReplaceResult =
  | { ok: true; next: string; fuzzy: boolean }
  | { ok: false; error: string };

function replaceInFileContent(
  filePath: string,
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): EditReplaceResult {
  const exactCount = countOccurrences(content, oldString);
  if (exactCount > 0) {
    if (exactCount > 1 && !replaceAll) {
      return {
        ok: false,
        error: `edit failed: old_string matched ${exactCount} times in ${filePath}; must be unique`,
      };
    }
    return {
      ok: true,
      next: replaceOccurrences(content, oldString, newString, replaceAll || exactCount === 1),
      fuzzy: false,
    };
  }

  // One internal fuzzy retry: CRLF→LF and trim trailing whitespace per line.
  const normContent = normalizeEditWhitespace(content);
  const normOld = normalizeEditWhitespace(oldString);
  const normNew = normalizeEditWhitespace(newString);
  const fuzzyCount = countOccurrences(normContent, normOld);
  if (fuzzyCount === 0) {
    return { ok: false, error: `edit failed: old_string not found in ${filePath}` };
  }
  if (fuzzyCount > 1 && !replaceAll) {
    return {
      ok: false,
      error: `edit failed: old_string matched ${fuzzyCount} times in ${filePath}; must be unique`,
    };
  }
  return {
    ok: true,
    next: replaceOccurrences(normContent, normOld, normNew, replaceAll || fuzzyCount === 1),
    fuzzy: true,
  };
}

function normalizeEditWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  return haystack.split(needle).length - 1;
}

function replaceOccurrences(
  haystack: string,
  needle: string,
  replacement: string,
  all: boolean,
): string {
  if (!all) {
    return haystack.replace(needle, replacement);
  }
  return haystack.split(needle).join(replacement);
}

type PatchApplyResult =
  | { ok: true; next: string }
  | { ok: false; error: string };

function applyUnifiedPatch(content: string, patchText: string): PatchApplyResult {
  let parsed;
  try {
    parsed = parsePatch(patchText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `edit failed: patch parse error: ${message}` };
  }
  const hasHunks = parsed.some((entry) => (entry.hunks?.length ?? 0) > 0);
  if (!hasHunks) {
    return { ok: false, error: "edit failed: patch parse error: no hunks found" };
  }
  const result = applyPatch(content, patchText);
  if (result === false) {
    return { ok: false, error: "edit failed: patch apply error: hunks did not match file content" };
  }
  return { ok: true, next: result };
}

function createBashTool(
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  pathPolicy?: Promise<WorkspacePathPolicy>,
  readSet?: FileReadSet,
): ToolDefinition {
  return defineTool({
    name: "bash",
    description:
      "Run a shell command in the workspace. Processes the command leaves running are stopped when it ends; "
      + "for a server or watcher that must keep running, pass background: true and use the jobs tool to read its "
      + "output or stop it.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to execute." }),
      background: Type.Boolean({
        description: "Keep the command running after this call (dev server, watcher). Returns a job id and its first output.",
      }),
    }, { required: ["command"] }),
    async execute(toolCallId, params, ctx) {
      const command = String(params.command ?? "");
      if (params.background === true) {
        return startBackgroundJob(command, cwd, childEnv);
      }
      const result = await runCommand(command, cwd, ctx?.signal, childEnv, toolCallId);
      let driftNote = "";
      if (pathPolicy && readSet && readSet.size > 0) {
        const policy = await pathPolicy.catch(() => undefined);
        if (policy) {
          const notices = await readSet.collectDriftNotices(policy.workspaceRoot);
          if (notices.length > 0) {
            driftNote = `\n\n${formatStaleReadNotices(notices)}`;
          }
        }
      }
      // The stop note rides on the first line: a later length cap on tool results keeps the head, and an
      // exit code alone would read as the command's own failure.
      const status = `exit_code=${result.exitCode}${result.stoppedBy ? ` (${result.stoppedBy})` : ""}`;
      const leftovers = result.leftoversStopped
        ? "\nnote: processes this command left running were stopped when it ended; "
          + "to keep a server or watcher running, call bash with background: true."
        : "";
      const body = `${status}${leftovers}\n\nstdout:\n${result.stdout}\n\nstderr:\n${result.stderr}${driftNote}`;
      if (result.exitCode !== 0) {
        return errorResult("bash", body);
      }
      return textResult(body);
    },
  });
}

const SLICE_SYMBOL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\(/,
];

function extractSliceSymbols(lines: readonly string[]): string[] {
  const symbols = new Set<string>();
  for (const line of lines) {
    for (const pattern of SLICE_SYMBOL_PATTERNS) {
      const match = pattern.exec(line);
      if (match?.[1]) {
        symbols.add(match[1]);
        break;
      }
    }
  }
  return [...symbols];
}

function formatMutationDriftError(
  tool: "edit" | "write",
  drift: Readonly<{ path: string; expectedRev: string; currentRev: string; compactDiff?: string }>,
): string {
  const header = `${tool} blocked: file changed on disk since last read (${drift.path}: expected rev ${drift.expectedRev}, current rev ${drift.currentRev})`;
  return drift.compactDiff ? `${header}\n\n${drift.compactDiff}` : header;
}

function formatStaleReadNotices(
  notices: readonly Readonly<{ path: string; previousRev: string; currentRev: string; reason: string; compactDiff?: string }>[],
): string {
  const blocks = notices.map((notice) => {
    const line = `- ${notice.path} (${notice.reason}: ${notice.previousRev} → ${notice.currentRev})`;
    if (!notice.compactDiff) return line;
    const indented = notice.compactDiff.split("\n").map((row) => `  ${row}`).join("\n");
    return `${line}\n${indented}`;
  });
  return `[kernel session-view: previously read file(s) changed during command]\n${blocks.join("\n")}`;
}

async function startBackgroundJob(command: string, cwd: string, childEnv: NodeJS.ProcessEnv) {
  const session = await kernelSessionIfAvailable(cwd);
  if (!session) {
    return errorResult(
      "bash",
      "background commands need the kernel process layer, which is off for this session (see /kernel); nothing was started",
    );
  }
  if (session.confinement.enabled) {
    return errorResult(
      "bash",
      "background commands cannot run under write confinement (/confine off lifts it); nothing was started",
    );
  }
  const env = Object.fromEntries(
    Object.entries(childEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  try {
    const { job, output } = await session.jobs.start({ command, cwd, env });
    const body = `${describeJob(job)}\nlog: ${job.logPath}\n\noutput so far:\n${output}`;
    return job.state === "exited" && job.exit?.code !== 0 ? errorResult("bash", body) : textResult(body);
  } catch (error) {
    return errorResult("bash", `background command could not be started: ${errorMessage(error)}`);
  }
}

function createJobsTool(cwd: string): ToolDefinition {
  return defineTool({
    name: "jobs",
    description:
      "Manage background commands started with bash background: true. action list shows them; "
      + "output returns the end of a job's log; stop stops a job (confirmed by the kernel).",
    parameters: Type.Object({
      action: { ...Type.String({ description: "list, output or stop." }), enum: ["list", "output", "stop"] },
      id: Type.String({ description: "Job id (job-N), required for output and stop." }),
    }, { required: ["action"] }),
    async execute(_toolCallId, params) {
      const session = await kernelSessionIfAvailable(cwd);
      if (!session) {
        return errorResult("jobs", "background jobs need the kernel process layer, which is off for this session");
      }
      try {
        if (params.action === "list") {
          const jobs = session.jobs.list();
          return textResult(jobs.length > 0 ? jobs.map(describeJob).join("\n") : "no background jobs");
        }
        const id = String(params.id ?? "");
        if (params.action === "output") {
          // output() throws for an unknown id, naming the known ones
          const text = session.jobs.output(id);
          return textResult(`${describeJob(session.jobs.get(id)!)}\n\n${text}`);
        }
        const stopped = await session.jobs.stop(id);
        return stopped.state === "stop_unconfirmed"
          ? errorResult("jobs", `${describeJob(stopped)}: the kernel could not confirm the stop; see /kernel`)
          : textResult(describeJob(stopped));
      } catch (error) {
        return errorResult("jobs", errorMessage(error));
      }
    },
  });
}

function describeJob(job: BackgroundJobInfo): string {
  const exit = job.exit ? ` exit_code=${job.exit.code ?? "none"}${job.exit.signal ? ` signal=${job.exit.signal}` : ""}` : "";
  return `${job.id} ${job.state}${exit}: ${job.command}`;
}

function createGrepTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  searchOverride?: string | null,
  grepSeen?: GrepSeenState,
): ToolDefinition {
  return defineTool({
    name: "grep",
    description:
      "Search file contents with a regular expression. "
      + "Uses host tools in order: ugrep → rg → grep → node. "
      + "Appends a lightweight structure outline per hit file (heuristic; omitted on repeat).",
    parameters: Type.Object({
      pattern: Type.String({ description: "Regular expression pattern." }),
      path: Type.String({ description: "File or directory to search (optional)." }),
      glob: Type.String({ description: "Glob filter (optional)." }),
    }, { required: ["pattern"] }),
    async execute(id, params, ctx) {
      const pattern = String(params.pattern ?? "");
      const requestedRoot = params.path ? String(params.path) : ".";
      try {
        const policy = await pathPolicy;
        const searchScope = await policy.resolve("search", requestedRoot, id);
        const searchRoot = searchScope.canonicalPath;
        const searchCwd = policy.cwd;
        const globFilter = typeof params.glob === "string" ? params.glob : undefined;
        const withOutline = (text: string): Promise<string> =>
          grepSeen
            ? annotateGrepOutput(text, {
              cwd: searchCwd,
              seen: grepSeen,
              readText: async (filePath) =>
                (await policy.readFileWithin(searchScope, filePath)).toString("utf8"),
            })
            : Promise.resolve(text);
        const engine = await resolveGrepEngine(searchOverride);
        if (engine.kind !== "node") {
          const result = await runGrepWithEngine(engine, {
            cwd: searchCwd,
            pattern,
            searchRoot,
            globFilter,
            signal: ctx?.signal,
          });
          if (result.kind === "ok") {
            const filtered = await filterGrepOutput(result.text, searchCwd, searchScope, policy);
            return textResult(await withOutline(filtered));
          }
          if (result.kind === "error") {
            return errorResult("grep", result.text);
          }
          // spawn failure → Node fallback
        }
        const nodeText = await grepWithNode(searchCwd, pattern, searchScope, globFilter, policy);
        return textResult(`${nodeBackendNote("grep")}\n${await withOutline(nodeText)}`);
      } catch (error) {
        return errorResult("grep", errorMessage(error));
      }
    },
  });
}

function createGlobTool(
  cwd: string,
  pathPolicy: Promise<WorkspacePathPolicy>,
  searchOverride?: string | null,
): ToolDefinition {
  return defineTool({
    name: "glob",
    description:
      "Find files matching a glob pattern. "
      + "Uses host tools in order: ugrep → rg → bfs → find → node.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern, e.g. **/*.ts" }),
      path: Type.String({ description: "Root directory (optional)." }),
    }, { required: ["pattern"] }),
    async execute(id, params, ctx) {
      const pattern = String(params.pattern ?? "");
      const requestedRoot = params.path ? String(params.path) : ".";
      try {
        const policy = await pathPolicy;
        const searchScope = await policy.resolve("search", requestedRoot, id);
        const root = searchScope.canonicalPath;
        const searchCwd = policy.cwd;
        const engine = await resolveGlobEngine(searchOverride);
        if (engine.kind !== "node") {
          const result = await runGlobWithEngine(engine, {
            cwd: searchCwd,
            pattern,
            root,
            signal: ctx?.signal,
          });
          if (result.kind === "ok") {
            return textResult(await filterGlobOutput(result.text, searchCwd, searchScope, policy));
          }
          if (result.kind === "error") {
            return errorResult("glob", result.text);
          }
        }
        const nodeText = await globWithNode(searchCwd, pattern, searchScope, policy);
        return textResult(`${nodeBackendNote("glob")}\n${nodeText}`);
      } catch (error) {
        return errorResult("glob", errorMessage(error));
      }
    },
  });
}

async function grepWithNode(
  cwd: string,
  pattern: string,
  searchScope: CheckedWorkspacePath,
  globFilter: string | undefined,
  pathPolicy: WorkspacePathPolicy,
): Promise<string> {
  const regex = new RegExp(pattern);
  const matches: string[] = [];
  for await (const file of walkFiles(searchScope, globFilter, pathPolicy)) {
    let content: string;
    try {
      content = (await pathPolicy.readFileWithin(searchScope, file)).toString("utf8");
    } catch {
      continue;
    }
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!regex.test(line)) {
        continue;
      }
      matches.push(`${path.relative(cwd, file)}:${i + 1}:${line}`);
      if (matches.length >= 100) {
        return matches.join("\n");
      }
    }
  }
  return matches.length > 0 ? matches.join("\n") : "no matches";
}

async function globWithNode(
  cwd: string,
  pattern: string,
  searchScope: CheckedWorkspacePath,
  pathPolicy: WorkspacePathPolicy,
): Promise<string> {
  const files: string[] = [];
  for await (const file of walkFiles(searchScope, pattern, pathPolicy)) {
    files.push(path.relative(cwd, file));
    if (files.length >= 500) {
      break;
    }
  }
  return files.length > 0 ? files.join("\n") : "no files";
}

function textResult(text: string, isError = false, tool?: string) {
  const body = isError && tool ? withFixHint(tool, text) : text;
  return {
    content: [{ type: "text" as const, text: body }],
    isError,
  };
}

/** Error result with Fix: guidance for the model. */
function errorResult(tool: string, text: string) {
  return textResult(text, true, tool);
}

function resolvePath(cwd: string, target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(cwd, target);
}

async function filterGrepOutput(
  text: string,
  cwd: string,
  searchScope: CheckedWorkspacePath,
  pathPolicy: WorkspacePathPolicy,
): Promise<string> {
  if (text === "no matches") return text;
  const accepted: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^(.*?):(\d+):(.*)$/.exec(line);
    if (!match) continue;
    const candidate = path.isAbsolute(match[1]!)
      ? match[1]!
      : path.resolve(cwd, match[1]!);
    try {
      const checked = await pathPolicy.resolveWithin(searchScope, "read-file", candidate);
      accepted.push(`${path.relative(cwd, checked.canonicalPath)}:${match[2]}:${match[3]}`);
    } catch {
      // A host backend may emit a stale/escaped path; never return it or its line content.
    }
  }
  return accepted.length > 0 ? accepted.join("\n") : "no matches";
}

async function filterGlobOutput(
  text: string,
  cwd: string,
  searchScope: CheckedWorkspacePath,
  pathPolicy: WorkspacePathPolicy,
): Promise<string> {
  if (text === "no files") return text;
  const accepted: string[] = [];
  for (const line of text.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
    const candidate = path.isAbsolute(line) ? line : path.resolve(cwd, line);
    try {
      const checked = await pathPolicy.resolveWithin(searchScope, "read-file", candidate);
      accepted.push(path.relative(cwd, checked.canonicalPath));
    } catch {
      // Post-filter every host result against the same no-symlink capability.
    }
  }
  return accepted.length > 0 ? accepted.join("\n") : "no files";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  spawnError?: boolean;
  /** Set when XioCode ended the command itself; the exit code is then not the command's. */
  stoppedBy?: string;
  /** The kernel stopped processes the command left running when it ended. */
  leftoversStopped?: boolean;
};

async function runCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  toolCallId?: string,
): Promise<CommandResult> {
  if (signal?.aborted) {
    return { exitCode: 1, stdout: "", stderr: "bash cancelled: AbortSignal aborted before start" };
  }
  return runArgv("/bin/sh", ["-c", command], cwd, signal, {
    abortedMessage: "bash cancelled: AbortSignal aborted",
    env,
    // Stable kernel identity: a resumed session looks up what this call did.
    ...(toolCallId ? { operationKey: toolCallId } : {}),
    // Only the proven read-only allowlist skips the workspace write lease.
    access: classifyCommandExecution(command, homedir()).kind === "safe" ? "read" : "write",
  });
}

async function runArgv(
  command: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  options?: Readonly<{
    abortedMessage?: string;
    env?: NodeJS.ProcessEnv;
    operationKey?: string;
    access?: "read" | "write";
  }>,
): Promise<CommandResult> {
  const result = await runSupervisedProcessGated({
    command,
    args,
    cwd,
    env: options?.env ?? buildChildEnv(process.env),
    signal,
    output: OUTPUT_BUDGET_PRESETS.bash,
    ...(options?.operationKey ? { operationKey: options.operationKey } : {}),
    ...(options?.access ? { access: options.access } : {}),
  });
  if (result.termination === "spawn_error") {
    return {
      exitCode: 1,
      stdout: result.stdout,
      stderr: result.stderr,
      spawnError: true,
    };
  }
  const stderr = result.aborted && result.stderr.length === 0
    ? (options?.abortedMessage ?? "cancelled: AbortSignal aborted")
    : result.stderr;
  const limitedNote = result.outputLimited
    ? `${stderr.length > 0 ? `${stderr}\n` : ""}[process_output limited: aggregate hard cap]`
    : stderr;
  return {
    exitCode: result.code ?? 1,
    stdout: result.stdout,
    stderr: limitedNote,
    ...(result.outputLimited
      ? { stoppedBy: "stopped by XioCode: its output exceeded the hard cap, so the command did not run to completion" }
      : {}),
    ...(result.leftoversStopped ? { leftoversStopped: true } : {}),
  };
}

async function* walkFiles(
  searchScope: CheckedWorkspacePath,
  globFilter: string | undefined,
  pathPolicy: WorkspacePathPolicy,
): AsyncGenerator<string> {
  const root = searchScope.canonicalPath;
  if (searchScope.kind === "regular-file") {
    if (!globFilter || matchGlob(path.basename(root), globFilter)) {
      yield root;
    }
    return;
  }
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        try {
          const checked = await pathPolicy.resolveWithin(searchScope, "search", full);
          if (checked.kind === "directory") stack.push(checked.canonicalPath);
        } catch {
          // Entry changed or escaped after readdir; skip it.
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      let checked: CheckedWorkspacePath;
      try {
        checked = await pathPolicy.resolveWithin(searchScope, "read-file", full);
      } catch {
        continue;
      }
      const relative = path.relative(root, full);
      if (!globFilter || matchGlob(relative, globFilter) || matchGlob(entry.name, globFilter)) {
        yield checked.canonicalPath;
      }
    }
  }
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
