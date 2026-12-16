import { defineTool } from "../define-tool.ts";
import { Type } from "../schema.ts";
import type { ToolDefinition } from "../types.ts";
import type { SubagentManager, SubagentRole, SubagentSnapshot } from "./manager.ts";

function formatSnapshot(snap: SubagentSnapshot): string {
  const nameBit = snap.name ? ` (${snap.name})` : "";
  const header = `[${snap.id}${nameBit}] role=${snap.role} model=${snap.model} status=${snap.status} turns=${snap.turns}`;
  if (snap.error) return `${header}\nerror: ${snap.error}`;
  if (snap.lastReply !== undefined && snap.lastReply.trim().length > 0) {
    return `${header}\nreply:\n${snap.lastReply}`;
  }
  return header;
}

export function createSubagentTools(manager: SubagentManager): readonly ToolDefinition[] {
  const spawnAgent = defineTool({
    name: "spawn_agent",
    description:
      "Spawn a concurrent Codex-style subagent with its own isolated context. "
      + "Roles: 'explorer' (read-only research), 'reviewer' (read-only bug/security review), "
      + "or 'worker' (scoped workspace file edits without bash). Returns an agent id immediately.",
    parameters: Type.Object({
      message: Type.String({ description: "Clear task brief / prompt for the subagent." }),
      role: {
        ...Type.String({ description: "Subagent role: explorer | reviewer | worker (default explorer)." }),
        enum: ["explorer", "reviewer", "worker"],
      },
      name: Type.String({ description: "Optional human-readable label for this agent." }),
      model: Type.String({ description: "Optional model id override on current provider." }),
    }, { required: ["message"] }),
    async execute(_id, params) {
      const message = String(params.message ?? "").trim();
      if (!message) {
        return { content: [{ type: "text", text: "spawn_agent failed: message must be non-empty" }], isError: true };
      }
      const role = typeof params.role === "string" && ["explorer", "reviewer", "worker"].includes(params.role)
        ? (params.role as SubagentRole)
        : "explorer";
      const name = typeof params.name === "string" && params.name.trim().length > 0 ? params.name.trim() : undefined;
      const modelId = typeof params.model === "string" && params.model.trim().length > 0 ? params.model.trim() : undefined;
      try {
        const snap = await manager.spawn({ message, role, name, modelId });
        return {
          content: [{ type: "text", text: `Spawned ${formatSnapshot(snap)}` }],
          details: snap,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `spawn_agent failed: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  });

  const sendInput = defineTool({
    name: "send_input",
    description: "Send a follow-up instruction to an existing subagent, preserving its conversation history.",
    parameters: Type.Object({
      id: Type.String({ description: "Subagent id returned by spawn_agent." }),
      message: Type.String({ description: "Follow-up instruction for the subagent." }),
      interrupt: Type.Boolean({ description: "If true, abort any active turn before sending." }),
    }, { required: ["id", "message"] }),
    async execute(_id, params) {
      const id = String(params.id ?? "").trim();
      const message = String(params.message ?? "").trim();
      if (!id || !message) {
        return { content: [{ type: "text", text: "send_input failed: id and message are required" }], isError: true };
      }
      try {
        const snap = await manager.sendInput({ id, message, interrupt: params.interrupt === true });
        return { content: [{ type: "text", text: `Sent input to ${formatSnapshot(snap)}` }], details: snap };
      } catch (error) {
        return {
          content: [{ type: "text", text: `send_input failed: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  });

  const waitAgent = defineTool({
    name: "wait_agent",
    description:
      "Wait for one or more spawned subagents to finish their current turn (default waits until any target settles; set wait_all=true to wait for all).",
    parameters: Type.Object({
      ids: Type.Array(Type.String({ description: "Subagent id." }), {
        description: "List of subagent ids to wait on.",
      }),
      wait_all: Type.Boolean({ description: "Wait until all listed agents settle instead of the first one." }),
      timeout_ms: Type.Number({ description: "Max wait duration in ms (100-120000, default 60000)." }),
    }, { required: ["ids"] }),
    async execute(_id, params) {
      const ids = Array.isArray(params.ids)
        ? params.ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
      if (ids.length === 0) {
        return { content: [{ type: "text", text: "wait_agent failed: ids must contain at least one subagent id" }], isError: true };
      }
      try {
        const res = await manager.wait({
          ids,
          waitAll: params.wait_all === true,
          timeoutMs: typeof params.timeout_ms === "number" ? params.timeout_ms : undefined,
        });
        const prefix = res.timedOut ? "Timed out waiting; current subagent states:" : "Subagent update:";
        const body = [prefix, ...res.snapshots.map(formatSnapshot)].join("\n\n");
        return { content: [{ type: "text", text: body }], details: res };
      } catch (error) {
        return {
          content: [{ type: "text", text: `wait_agent failed: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  });

  const closeAgent = defineTool({
    name: "close_agent",
    description: "Stop and release a spawned subagent when its work is no longer needed.",
    parameters: Type.Object({
      id: Type.String({ description: "Subagent id to close." }),
    }, { required: ["id"] }),
    async execute(_id, params) {
      const id = String(params.id ?? "").trim();
      if (!id) {
        return { content: [{ type: "text", text: "close_agent failed: id is required" }], isError: true };
      }
      try {
        const snap = await manager.close(id);
        return { content: [{ type: "text", text: `Closed ${formatSnapshot(snap)}` }], details: snap };
      } catch (error) {
        return {
          content: [{ type: "text", text: `close_agent failed: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  });

  return [spawnAgent, sendInput, waitAgent, closeAgent];
}
