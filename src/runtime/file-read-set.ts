import fs from "node:fs";
import path from "node:path";

import type {
  MutationValidationFailure,
  SessionView as KernelSessionView,
  SessionViewOptions,
  StaleReadNotice,
} from "@xioflow/kernel";

import { resolveWriteQueueKey } from "./file-write-queue.ts";

type SessionViewConstructor = new (
  workspaceRoot: string,
  sessionId?: string,
  options?: SessionViewOptions,
) => KernelSessionView;

let sessionViewCtorPromise: Promise<SessionViewConstructor | null> | undefined;

function supportsKernelModule(): boolean {
  const [major = 0, minor = 0] = process.versions.node
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  return major > 22 || (major === 22 && minor >= 13);
}

function loadSessionViewCtor(): Promise<SessionViewConstructor | null> {
  if (!supportsKernelModule()) {
    return Promise.resolve(null);
  }
  if (!sessionViewCtorPromise) {
    sessionViewCtorPromise = import("@xioflow/kernel")
      .then((mod) => mod.SessionView)
      .catch(() => null);
  }
  return sessionViewCtorPromise;
}

export type MarkReadOptions = Readonly<{
  workspaceRoot?: string;
  startLine?: number;
  endLine?: number;
  symbols?: readonly string[];
  kind?: "read" | "write";
}>;

export type ValidateMutationOptions = Readonly<{
  workspaceRoot?: string;
  mode?: "edit" | "write";
}>;

/**
 * Tracks paths successfully observed via `read` (and successful write/edit)
 * within a session run, backed by `@xioflow/kernel` `SessionView` for causal
 * stale-read prevention, symbol-slice Early Cutoff, and compact drift notices.
 *
 * Policy:
 * - Kept across abort / hard-steer hops inside the same `runPrompt`.
 * - Cleared on each new user turn (`beforePrompt`) so a fresh prompt does not
 *   inherit stale "already read" state from a prior task.
 */
export class FileReadSet {
  readonly #keys = new Set<string>();
  readonly #views = new Map<string, KernelSessionView>();
  readonly #viewOptions: SessionViewOptions | undefined;
  #defaultWorkspaceRoot: string | undefined;

  constructor(options?: SessionViewOptions) {
    this.#viewOptions = options;
  }

  async #viewFor(workspaceRoot?: string): Promise<KernelSessionView | null> {
    const root = workspaceRoot ?? this.#defaultWorkspaceRoot;
    if (!root) return null;
    let resolvedRoot = path.resolve(root);
    try {
      resolvedRoot = fs.realpathSync(resolvedRoot);
    } catch {
      // Keep lexical path if directory does not exist yet
    }
    if (!this.#defaultWorkspaceRoot) {
      this.#defaultWorkspaceRoot = resolvedRoot;
    }
    const existing = this.#views.get(resolvedRoot);
    if (existing) return existing;
    const Ctor = await loadSessionViewCtor();
    if (!Ctor) return null;
    try {
      const created = new Ctor(resolvedRoot, "xiocode-session", this.#viewOptions);
      this.#views.set(resolvedRoot, created);
      this.#views.set(created.workspaceRoot, created);
      return created;
    } catch {
      return null;
    }
  }

  async mark(filePath: string, options?: MarkReadOptions): Promise<void> {
    this.#keys.add(await resolveWriteQueueKey(filePath));
    const view = await this.#viewFor(options?.workspaceRoot);
    if (!view) return;
    try {
      if (options?.kind === "write") {
        view.recordWrite(filePath);
      } else {
        view.recordRead(filePath, {
          ...(options?.startLine !== undefined ? { startLine: options.startLine } : {}),
          ...(options?.endLine !== undefined ? { endLine: options.endLine } : {}),
          ...(options?.symbols && options.symbols.length > 0 ? { symbols: [...options.symbols] } : {}),
        });
      }
    } catch {
      // Paths outside workspaceRoot (e.g. one-time external read grants) stay tracked in #keys only.
    }
  }

  async has(filePath: string): Promise<boolean> {
    return this.#keys.has(await resolveWriteQueueKey(filePath));
  }

  /**
   * Validates that a previously-read workspace file has not drifted on disk
   * due to an external editor or shell command since this session last observed
   * or mutated it.
   *
   * - `edit` uses symbol-slice & comment/whitespace Early Cutoff.
   * - `write` (full-file overwrite) checks exact byte revision so external edits
   *   in other regions/comments are never silently overwritten.
   */
  async validateMutation(
    filePath: string,
    options?: ValidateMutationOptions,
  ): Promise<MutationValidationFailure | null> {
    const view = await this.#viewFor(options?.workspaceRoot);
    if (!view) return null;
    try {
      if (options?.mode === "write") {
        const expectedRev = view.getRecordedRev(filePath);
        if (expectedRev === undefined) return null;
        return view.validateMutationTarget(filePath, expectedRev);
      }
      return view.validateMutationTarget(filePath);
    } catch {
      return null;
    }
  }

  /**
   * Emits compact drift notices (at most once per new disk revision) for files
   * read earlier in this turn that changed during a shell command.
   */
  async collectDriftNotices(workspaceRoot?: string): Promise<readonly StaleReadNotice[]> {
    const view = await this.#viewFor(workspaceRoot);
    if (!view) return [];
    try {
      return view.checkStaleReads();
    } catch {
      return [];
    }
  }

  async causalStats(
    workspaceRoot?: string,
  ): Promise<{ trackedFiles: number; earlyCutoffHits: number; totalExcerptBytes: number }> {
    const view = await this.#viewFor(workspaceRoot);
    return view ? view.getStats() : { trackedFiles: 0, earlyCutoffHits: 0, totalExcerptBytes: 0 };
  }

  clear(): void {
    this.#keys.clear();
    this.#views.clear();
    this.#defaultWorkspaceRoot = undefined;
  }

  get size(): number {
    return this.#keys.size;
  }
}
