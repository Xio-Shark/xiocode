import { randomUUID } from "node:crypto";

import { runAgentLoop } from "../agent-loop.ts";
import { ExtensionHost } from "../extension-host.ts";
import { FileReadSet } from "../file-read-set.ts";
import { FileShiftRegistry, type FileShiftInfo } from "../file-shift.ts";
import { FileWriteQueue } from "../file-write-queue.ts";
import type { PermissionMode } from "../permission-mode.ts";
import { allowsProjectResources, type TrustDecision } from "../project-trust.ts";
import { resolveModelApi } from "../providers/wire-api.ts";
import { createBuiltinTools } from "../tools/builtin.ts";
import type { ChatMessage, LlmClient, ModelInfo, ProviderRegistration, ToolDefinition } from "../types.ts";
import {
  PERCEPTION_TOOL_NAMES,
  registerPerceptionCapability,
  WorkspacePerceptionService,
} from "../workspace/index.ts";
import { WorkspacePathPolicy } from "../workspace-path-policy.ts";

export type SubagentRole = "explorer" | "reviewer" | "worker";
export type SubagentLifecycleStatus = "running" | "completed" | "errored" | "cancelled" | "closed";

export type SubagentSnapshot = Readonly<{
  id: string;
  name?: string;
  role: SubagentRole;
  model: string;
  status: SubagentLifecycleStatus;
  turns: number;
  lastReply?: string;
  error?: string;
}>;

export type SubagentManagerOptions = Readonly<{
  cwd: string;
  workspaceRoot: string;
  pathPolicy?: WorkspacePathPolicy;
  getClient: () => LlmClient;
  getModel: () => ModelInfo;
  getProviderRegistration?: () => ProviderRegistration | undefined;
  getPermissionMode?: () => PermissionMode;
  getTrust?: () => TrustDecision;
  fileWriteQueue?: FileWriteQueue;
  fileShift?: FileShiftRegistry;
  onFileShift?: (info: FileShiftInfo) => void;
  workspacePerception?: WorkspacePerceptionService;
  childEnv?: NodeJS.ProcessEnv;
  maxAgents?: number;
  defaultMaxTurns?: number;
}>;

type ManagedAgent = {
  id: string;
  name?: string;
  role: SubagentRole;
  model: ModelInfo;
  status: SubagentLifecycleStatus;
  turns: number;
  messages: ChatMessage[];
  lastReply?: string;
  error?: string;
  abortController?: AbortController;
  inFlight?: Promise<void>;
};

const READ_ONLY_TOOLS = new Set(["read", "view_image", "grep", "glob", ...PERCEPTION_TOOL_NAMES]);
const WORKER_TOOLS = new Set([
  "read",
  "view_image",
  "write",
  "edit",
  "apply_patch",
  "grep",
  "glob",
  ...PERCEPTION_TOOL_NAMES,
]);

function systemPromptForRole(role: SubagentRole): string {
  if (role === "explorer") {
    return [
      "You are a focused read-only codebase explorer subagent spawned by the main XioCode agent.",
      "Inspect only the assigned files/modules using read/grep/glob/query_workspace and return concise factual findings with exact paths and symbol names.",
      "Never claim changes were made and do not expand beyond scope.",
    ].join("\n");
  }
  if (role === "reviewer") {
    return [
      "You are a strict read-only code reviewer subagent spawned by the main XioCode agent.",
      "Analyze the target code/changes for correctness bugs, security/path-escape risks, race conditions, and missing tests.",
      "Report ordered findings ([P0]/[P1]/[P2]) with file paths and line numbers.",
    ].join("\n");
  }
  return [
    "You are a focused implementation worker subagent spawned by the main XioCode agent.",
    "Complete ONLY the assigned scoped task using read, write, edit, apply_patch, grep, and glob.",
    "Read existing files before modifying them and summarize every modified path and verification check performed.",
  ].join("\n");
}

export class SubagentManager {
  readonly #options: SubagentManagerOptions;
  readonly #agents = new Map<string, ManagedAgent>();
  readonly #maxAgents: number;
  readonly #defaultMaxTurns: number;
  readonly #listeners = new Set<() => void>();
  #closed = false;

  constructor(options: SubagentManagerOptions) {
    this.#options = options;
    this.#maxAgents = Math.max(1, options.maxAgents ?? 8);
    this.#defaultMaxTurns = Math.max(1, options.defaultMaxTurns ?? 16);
  }

  async spawn(input: Readonly<{
    message: string;
    role?: SubagentRole;
    name?: string;
    modelId?: string;
    maxTurns?: number;
  }>): Promise<SubagentSnapshot> {
    if (this.#closed) {
      throw new Error("subagent manager is closed");
    }
    const role: SubagentRole = input.role ?? "explorer";
    if (role === "worker") {
      if (this.#options.getPermissionMode?.() === "strict") {
        throw new Error("cannot spawn write-capable 'worker' subagent in strict/read-only permission mode");
      }
      const trust = this.#options.getTrust?.();
      if (trust && !allowsProjectResources(trust)) {
        throw new Error("cannot spawn write-capable 'worker' subagent in an untrusted workspace");
      }
    }

    const activeCount = [...this.#agents.values()].filter((a) => a.status !== "closed").length;
    if (activeCount >= this.#maxAgents) {
      throw new Error(`subagent limit reached (${activeCount}/${this.#maxAgents}); close completed agents first`);
    }

    const parentModel = this.#options.getModel();
    const model: ModelInfo = input.modelId
      ? { ...parentModel, id: input.modelId, name: input.modelId }
      : parentModel;
    const id = `agent-${randomUUID().slice(0, 8)}`;
    const agent: ManagedAgent = {
      id,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      role,
      model,
      status: "running",
      turns: 0,
      messages: [],
    };
    this.#agents.set(id, agent);
    this.#startTurn(agent, input.message, input.maxTurns ?? this.#defaultMaxTurns);
    return this.#snapshot(agent);
  }

  async sendInput(input: Readonly<{
    id: string;
    message: string;
    interrupt?: boolean;
    maxTurns?: number;
  }>): Promise<SubagentSnapshot> {
    const agent = this.#requireAgent(input.id);
    if (agent.status === "closed") {
      throw new Error(`subagent ${input.id} is already closed`);
    }
    if (agent.role === "worker" && this.#options.getPermissionMode?.() === "strict") {
      throw new Error("cannot continue 'worker' subagent while strict/read-only permission mode is active");
    }
    if (agent.inFlight) {
      if (input.interrupt) {
        agent.abortController?.abort();
      }
      await agent.inFlight.catch(() => undefined);
    }
    if (this.#closed || this.#agents.get(input.id)?.status === "closed") {
      throw new Error(`subagent ${input.id} was closed`);
    }
    agent.status = "running";
    agent.error = undefined;
    this.#startTurn(agent, input.message, input.maxTurns ?? this.#defaultMaxTurns);
    return this.#snapshot(agent);
  }

  async wait(input: Readonly<{
    ids: readonly string[];
    waitAll?: boolean;
    timeoutMs?: number;
  }>): Promise<Readonly<{ snapshots: readonly SubagentSnapshot[]; timedOut: boolean }>> {
    if (input.ids.length === 0) {
      return { snapshots: [], timedOut: false };
    }
    const targets = input.ids.map((id) => this.#requireAgent(id));
    const timeoutMs = Math.min(Math.max(100, input.timeoutMs ?? 60_000), 120_000);
    const waitAll = input.waitAll === true;

    const isSatisfied = () =>
      waitAll
        ? targets.every((a) => a.status !== "running")
        : targets.some((a) => a.status !== "running");

    if (!isSatisfied()) {
      const timedOut = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.#listeners.delete(onChange);
          resolve(true);
        }, timeoutMs);
        const onChange = () => {
          if (isSatisfied()) {
            clearTimeout(timer);
            this.#listeners.delete(onChange);
            resolve(false);
          }
        };
        this.#listeners.add(onChange);
      });
      return {
        snapshots: targets.map((a) => this.#snapshot(a)),
        timedOut,
      };
    }

    return {
      snapshots: targets.map((a) => this.#snapshot(a)),
      timedOut: false,
    };
  }

  async close(id: string): Promise<SubagentSnapshot> {
    const agent = this.#requireAgent(id);
    if (agent.abortController && !agent.abortController.signal.aborted) {
      agent.abortController.abort();
    }
    if (agent.inFlight) {
      await agent.inFlight.catch(() => undefined);
    }
    agent.status = "closed";
    this.#notify();
    return this.#snapshot(agent);
  }

  list(): readonly SubagentSnapshot[] {
    return [...this.#agents.values()].map((a) => this.#snapshot(a));
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const running = [...this.#agents.values()];
    for (const agent of running) {
      agent.abortController?.abort();
    }
    await Promise.allSettled(running.map((agent) => agent.inFlight ?? Promise.resolve()));
    for (const agent of running) {
      if (agent.status !== "closed") {
        agent.status = "closed";
      }
    }
    this.#notify();
  }

  #requireAgent(id: string): ManagedAgent {
    const found = this.#agents.get(id);
    if (!found) {
      throw new Error(`unknown subagent id: ${id}`);
    }
    return found;
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }

  #snapshot(agent: ManagedAgent): SubagentSnapshot {
    return {
      id: agent.id,
      ...(agent.name ? { name: agent.name } : {}),
      role: agent.role,
      model: agent.model.id,
      status: agent.status,
      turns: agent.turns,
      ...(agent.lastReply !== undefined ? { lastReply: agent.lastReply } : {}),
      ...(agent.error !== undefined ? { error: agent.error } : {}),
    };
  }

  #startTurn(agent: ManagedAgent, prompt: string, maxTurns: number): void {
    const abortController = new AbortController();
    agent.abortController = abortController;

    const promise = (async () => {
      try {
        const host = new ExtensionHost({
          initialModel: agent.model,
          initialThinkingLevel: "low",
        });
        const allowedTools: ReadonlySet<string> = agent.role === "worker" ? WORKER_TOOLS : READ_ONLY_TOOLS;
        const tools = createBuiltinTools({
          cwd: this.#options.cwd,
          workspaceRoot: this.#options.workspaceRoot,
          ...(this.#options.pathPolicy ? { pathPolicy: this.#options.pathPolicy } : {}),
          writeQueue: this.#options.fileWriteQueue ?? new FileWriteQueue(),
          readSet: new FileReadSet(),
          fileShift: this.#options.fileShift,
          contextId: `subagent:${agent.id}`,
          onFileShift: this.#options.onFileShift,
          childEnv: this.#options.childEnv,
        });
        for (const tool of tools) {
          if (allowedTools.has(tool.name)) {
            host.registerTool(tool);
          }
        }
        const perception = this.#options.workspacePerception
          ?? new WorkspacePerceptionService({ root: this.#options.workspaceRoot });
        registerPerceptionCapability(host, { service: perception, injectPrompt: false });

        const reg = this.#options.getProviderRegistration?.();
        const result = await runAgentLoop(prompt, {
          host,
          client: this.#options.getClient(),
          model: agent.model.id,
          providerName: agent.model.provider,
          providerApi: reg ? resolveModelApi(reg, agent.model.id) : agent.model.api,
          systemPrompt: systemPromptForRole(agent.role),
          maxTurns,
          parallelToolCalls: true,
          ...(agent.messages.length > 0 ? { priorMessages: agent.messages } : {}),
          signal: abortController.signal,
        });
        agent.messages = [...result.messages];
        agent.turns += result.turns;
        agent.lastReply = result.finalText;
        if (result.cancelled) {
          agent.status = "cancelled";
        } else if (result.success) {
          agent.status = "completed";
        } else {
          agent.status = "errored";
          agent.error = result.finalText || "subagent run did not succeed";
        }
      } catch (error) {
        if (abortController.signal.aborted) {
          agent.status = "cancelled";
        } else {
          agent.status = "errored";
          agent.error = error instanceof Error ? error.message : String(error);
        }
      } finally {
        if (agent.abortController === abortController) {
          agent.abortController = undefined;
        }
        agent.inFlight = undefined;
        this.#notify();
      }
    })();

    agent.inFlight = promise;
  }
}

export function registerSubagentToolsOnHost(
  host: { registerTool: (tool: ToolDefinition) => void },
  manager: SubagentManager,
  createTools: (m: SubagentManager) => readonly ToolDefinition[],
): void {
  for (const tool of createTools(manager)) {
    host.registerTool(tool);
  }
}
