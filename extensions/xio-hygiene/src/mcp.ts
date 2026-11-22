import { access, constants } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { ExtensionContext } from "../../xio-evolve/src/types.ts";
import type { JsonSchema, ToolDefinition, ToolExecuteResult } from "../../../src/runtime/types.ts";
import {
  createHygieneResourcePolicy,
  readUserResourceText,
  isMissingResource,
  readAuthorizedResourceText,
} from "./project-resource-read.ts";
import { resolveMcpEnvEntries } from "../../../src/runtime/secret-environment.ts";
import {
  BoundedOutputCollector,
  OUTPUT_BUDGET_PRESETS,
  forceKillProcessTree,
  notifyKernelFallback,
  resolveKernelSession,
  resolveProcessBackend,
} from "../../../src/runtime/process/index.ts";
import { KernelStdioTransport } from "./kernel-stdio-transport.ts";
import { detectRail } from "../../../src/runtime/rail-bridge.ts";

/** Prefer package.json over a hardcoded wire version so MCP identify stays in sync with releases. */
function readXioPackageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../../../package.json") as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type McpConfig = Readonly<{
  enabled: boolean;
  readClaude: boolean;
  readCursor: boolean;
  /** When true, first connect failure aborts peers (notify + close). Default false = skip + warn. */
  failClosed: boolean;
  /** When true, skip Claude/Cursor user auto-import (config + project only). */
  unknownSourceFailClosed: boolean;
  timeoutMs: number;
  /** Xio-native servers from config.toml; override same-name entries from disk. */
  servers?: Readonly<Record<string, McpServerSpec>>;
}>;

export const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: true,
  readClaude: true,
  readCursor: true,
  failClosed: false,
  unknownSourceFailClosed: false,
  timeoutMs: 30_000,
};

/**
 * Bound exit latency for graceful MCP close.
 * After this, stdio children are force-killed so Node is not held open by pipes.
 */
export const MCP_CLOSE_TIMEOUT_MS = 1_500;

export type McpTransportKind = "stdio" | "sse" | "http";

export type McpStdioServerSpec = Readonly<{
  transport: "stdio";
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  /** Server-reported tool names to expose; omit to expose all. Unknown names are ignored. */
  tools?: readonly string[];
}>;

export type McpUrlServerSpec = Readonly<{
  transport: "sse" | "http";
  url: string;
  headers?: Readonly<Record<string, string>>;
  /** Server-reported tool names to expose; omit to expose all. Unknown names are ignored. */
  tools?: readonly string[];
}>;

export type McpServerSpec = McpStdioServerSpec | McpUrlServerSpec;

export type McpServerSource =
  | "claude-user"
  | "cursor-user"
  | "project"
  | "config";

export type ResolvedMcpServer = Readonly<{
  name: string;
  spec: McpServerSpec;
  source: McpServerSource;
  sourcePath?: string;
}>;

export type LoadedMcpConfigs = Readonly<{
  servers: readonly ResolvedMcpServer[];
  warnings: readonly string[];
  sources: readonly string[];
}>;

export type McpConnectionStatus = Readonly<{
  name: string;
  ok: boolean;
  toolNames: readonly string[];
  error?: string;
  source: McpServerSource;
}>;

export type McpServerState = "connecting" | "ok" | "failed";

/** Payload of the `mcp.status` runtime event: one entry per configured server. */
export type McpStatusPayload = Readonly<{
  servers: readonly Readonly<{
    name: string;
    source: McpServerSource;
    state: McpServerState;
    tools: number;
    error?: string;
  }>[];
}>;

export function mcpStatusPayload(statuses: readonly McpConnectionStatus[]): McpStatusPayload {
  return {
    servers: statuses.map((status) => ({
      name: status.name,
      source: status.source,
      state: status.ok ? "ok" : status.error !== undefined ? "failed" : "connecting",
      tools: status.toolNames.length,
      ...(status.error !== undefined ? { error: status.error } : {}),
    })),
  };
}

export type McpBridgeRegistration = Readonly<{
  getLoaded: () => LoadedMcpConfigs | undefined;
  getStatuses: () => readonly McpConnectionStatus[];
  getToolNames: () => readonly string[];
  /** Resolves when background connect+register finishes (or immediately if idle). */
  waitUntilSettled: () => Promise<void>;
  close: () => Promise<void>;
}>;

export type LoadMcpConfigsOptions = Readonly<{
  cwd: string;
  home?: string;
  config: McpConfig;
  /** When false, skip project `.mcp.json` (user Claude/Cursor + config.toml still load). */
  includeProject?: boolean;
  /** Environment override for rail auto-discovery (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}>;

export type RegisterMcpBridgeOptions = Readonly<{
  cwd: string;
  home?: string;
  config: McpConfig;
  /** When false, skip project `.mcp.json`. */
  includeProject?: boolean;
  registerTool: (tool: ToolDefinition) => void;
  warn?: (message: string) => void;
  /** Called after each successful server registers its tools (hot-add). */
  onToolsChanged?: () => void;
  /** Injectable connect for tests. */
  connectServer?: typeof connectMcpServer;
  /**
   * Resolve `${NAME}` in stdio `spec.env` (SecretEnvironment / parent bootstrap).
   * When omitted, whole-string refs fail closed.
   */
  resolveEnvReference?: (name: string) => string | undefined;
  /** Register resolved sensitive MCP env values for redaction. */
  registerSecretValue?: (value: string) => void;
}>;

type LiveConnection = {
  name: string;
  client: Client;
  close: () => Promise<void>;
  /** Best-effort force-kill (stdio pid); always safe to call more than once. */
  forceKill: () => void;
  toolNames: string[];
  /** stdio child pid when known (for force-kill after timeout). */
  pid: number | null;
};

/**
 * Sanitize a segment for `mcp__<server>__<tool>` names.
 */
export function sanitizeMcpSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitizeMcpSegment(server)}__${sanitizeMcpSegment(tool)}`;
}

/**
 * Load and merge MCP server configs.
 * Order (later wins): Claude user → Cursor user → project `.mcp.json` → config.toml servers.
 */
export async function loadMcpConfigs(options: LoadMcpConfigsOptions): Promise<LoadedMcpConfigs> {
  const config = options.config;
  if (!config.enabled) {
    return { servers: [], warnings: [], sources: [] };
  }

  const home = options.home ?? homedir();
  const cwd = path.resolve(options.cwd);
  const warnings: string[] = [];
  const sources: string[] = [];
  const merged = new Map<string, ResolvedMcpServer>();

  const policy = await createHygieneResourcePolicy({
    cwd,
    home,
    includeUserClaude: false,
    includeUserCursor: config.readCursor,
    includeUserHome: config.readClaude,
  });

  const applyFile = async (
    filePath: string,
    source: McpServerSource,
    extract: (data: unknown) => Record<string, unknown> | undefined,
  ): Promise<void> => {
    const loaded = source === "claude-user" || source === "cursor-user"
      ? await readUserResourceText(filePath)
      : await readAuthorizedResourceText(policy, filePath);
    if (!loaded.ok) {
      if (isMissingResource(loaded)) {
        return;
      }
      const message = `mcp: ${loaded.code} for ${filePath}: ${loaded.message}`;
      warnings.push(message);
      options.warn?.(message);
      return;
    }
    const raw = loaded.text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      const message = `mcp: invalid JSON in ${filePath}: ${errorMessage(error)}`;
      warnings.push(message);
      options.warn?.(message);
      return;
    }

    const serversTable = extract(parsed);
    if (!serversTable) {
      return;
    }

    sources.push(loaded.canonicalPath);
    for (const [name, value] of Object.entries(serversTable)) {
      const parsedSpec = parseServerSpec(name, value, warnings, options.warn);
      if (!parsedSpec) {
        continue;
      }
      merged.set(name, {
        name,
        spec: parsedSpec,
        source,
        sourcePath: loaded.canonicalPath,
      });
    }
  };

  if (config.readClaude && !config.unknownSourceFailClosed) {
    await applyFile(path.join(home, ".claude.json"), "claude-user", (data) => {
      const root = asRecord(data);
      return root ? asRecord(root.mcpServers) : undefined;
    });
  } else if (config.readClaude && config.unknownSourceFailClosed) {
    const message = "mcp: unknown_source_fail_closed skips Claude user MCP auto-import";
    warnings.push(message);
    options.warn?.(message);
  }

  if (config.readCursor && !config.unknownSourceFailClosed) {
    await applyFile(path.join(home, ".cursor", "mcp.json"), "cursor-user", (data) => {
      const root = asRecord(data);
      if (!root) {
        return undefined;
      }
      return asRecord(root.mcpServers) ?? asRecord(root.servers);
    });
  } else if (config.readCursor && config.unknownSourceFailClosed) {
    const message = "mcp: unknown_source_fail_closed skips Cursor user MCP auto-import";
    warnings.push(message);
    options.warn?.(message);
  }

  if (options.includeProject !== false) {
    await applyFile(path.join(cwd, ".mcp.json"), "project", (data) => {
      const root = asRecord(data);
      if (!root) {
        return undefined;
      }
      return asRecord(root.mcpServers) ?? asRecord(root.servers);
    });

    if (!merged.has("rail")) {
      const railEnv = options.env ?? process.env;
      const rail = detectRail(cwd, railEnv, home);
      if (rail) {
        merged.set("rail", {
          name: "rail",
          spec: {
            transport: "stdio",
            command: rail.bin,
            args: ["mcp", "--cwd", rail.root],
            cwd: rail.root,
            ...(railEnv.RAIL_HOME ? { env: { RAIL_HOME: railEnv.RAIL_HOME } } : {}),
          },
          source: "project",
          sourcePath: path.join(rail.root, ".rail", "config.json"),
        });
      }
    }
  }

  if (config.servers) {
    for (const [name, spec] of Object.entries(config.servers)) {
      merged.set(name, { name, spec, source: "config" });
    }
  }

  return {
    servers: [...merged.values()],
    warnings,
    sources,
  };
}

/**
 * Register MCP bridge: load configs on session_start, connect servers in the background
 * (parallel, per-server timeout), hot-register `mcp__*` tools, close on session_end.
 */
export function registerMcpBridge(
  ctx: ExtensionContext,
  options: RegisterMcpBridgeOptions,
): McpBridgeRegistration {
  const config = options.config;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const connect = options.connectServer ?? ((server, connectOptions) => connectMcpServer(server, {
    ...connectOptions,
    resolveEnvReference: options.resolveEnvReference,
    registerSecretValue: options.registerSecretValue,
  }));

  let loaded: LoadedMcpConfigs | undefined;
  let statuses: McpConnectionStatus[] = [];
  const live: LiveConnection[] = [];
  let closed = false;
  let settlePromise: Promise<void> = Promise.resolve();
  /** Aborts connects still in their handshake when the session ends. */
  let connecting = new AbortController();

  const forceKillAll = (entries: readonly LiveConnection[]): void => {
    for (const entry of entries) {
      try {
        entry.forceKill();
      } catch {
        // ignore
      }
    }
  };

  const closeAll = async (): Promise<void> => {
    closed = true;
    const pending = live.splice(0);
    if (pending.length === 0) {
      return;
    }
    try {
      await withTimeout(
        Promise.all(pending.map(async (entry) => {
          try {
            await entry.close();
          } catch (error) {
            warn(`mcp: error closing server "${entry.name}": ${errorMessage(error)}`);
          }
        })),
        MCP_CLOSE_TIMEOUT_MS + 500,
        "closeAll",
      );
    } catch (error) {
      warn(`mcp: closeAll timed out: ${errorMessage(error)}`);
    } finally {
      // Always force-kill: timed-out Promise.race leaves stdio children holding pipes.
      forceKillAll(pending);
    }
  };

  const registration: McpBridgeRegistration = {
    getLoaded: () => loaded,
    getStatuses: () => statuses,
    getToolNames: () => statuses.flatMap((status) => status.toolNames),
    waitUntilSettled: () => settlePromise,
    close: closeAll,
  };

  if (!config.enabled) {
    return registration;
  }

  ctx.on?.("session_start", async (_payload, eventCtx) => {
    closed = false;
    connecting = new AbortController();
    loaded = await loadMcpConfigs({
      cwd: options.cwd,
      home: options.home,
      config,
      includeProject: options.includeProject,
      warn,
    });

    const planned = loaded.servers.map((server) => server.name);
    const ui = eventCtx?.ui;
    if (planned.length > 0) {
      ui?.setStatus?.("mcp", `mcp:connecting(${planned.length})`);
      // Status only — final `mcp: N ready` notice fires after all connects.
    } else {
      ui?.setStatus?.("mcp", undefined);
    }

    settlePromise = connectServersInBackground({
      servers: loaded.servers,
      config,
      cwd: options.cwd,
      connect,
      signal: connecting.signal,
      warn,
      registerTool: options.registerTool,
      onToolsChanged: options.onToolsChanged,
      isClosed: () => closed,
      closeAll,
      setStatuses: (next) => {
        statuses = next;
        // Hosts without a status line (the web console) follow connections through the event bus.
        ctx.getRuntimeEvents?.()?.emit("mcp.status", mcpStatusPayload(next));
      },
      getLive: () => live,
      ui,
    });

    // Do not await connections — interactive prompt must not wait on MCP.
    return {
      mcp: {
        enabled: true,
        deferred: true,
        servers: planned,
        warnings: loaded.warnings,
        sources: loaded.sources,
      },
    };
  });

  ctx.on?.("session_end", async () => {
    closed = true;
    // A server still in its handshake is not in `live` yet: abort it and wait for its
    // teardown, or its process (a kernel service) outlives the session.
    connecting.abort(new Error("session ended"));
    try {
      await withTimeout(settlePromise, MCP_CLOSE_TIMEOUT_MS + 800, "mcp settle before close");
    } catch (error) {
      warn(`mcp: servers still connecting did not stop in time: ${errorMessage(error)}`);
    }
    try {
      await withTimeout(closeAll(), MCP_CLOSE_TIMEOUT_MS + 800, "mcp closeAll");
    } catch (error) {
      warn(`mcp: session_end close timed out: ${errorMessage(error)}`);
      forceKillAll(live.splice(0));
    }
    return { mcp: { closed: true } };
  });

  return registration;
}

async function connectServersInBackground(options: Readonly<{
  servers: readonly ResolvedMcpServer[];
  config: McpConfig;
  cwd: string;
  connect: typeof connectMcpServer;
  signal: AbortSignal;
  warn: (message: string) => void;
  registerTool: (tool: ToolDefinition) => void;
  onToolsChanged?: () => void;
  isClosed: () => boolean;
  closeAll: () => Promise<void>;
  setStatuses: (statuses: McpConnectionStatus[]) => void;
  getLive: () => LiveConnection[];
  ui?: Readonly<{
    notify?: (message: string, level?: string) => unknown;
    setStatus?: (key: string, text: string | undefined) => unknown;
  }>;
}>): Promise<void> {
  const nextStatuses: McpConnectionStatus[] = options.servers.map((server) => ({
    name: server.name,
    ok: false,
    toolNames: [],
    source: server.source,
  }));
  options.setStatuses([...nextStatuses]);

  let aborted = false;

  const removeLive = (connection: LiveConnection): void => {
    const live = options.getLive();
    const index = live.indexOf(connection);
    if (index >= 0) {
      live.splice(index, 1);
    }
  };

  const connectOne = async (server: ResolvedMcpServer, index: number): Promise<void> => {
    if (options.isClosed() || aborted) {
      return;
    }
    let connection: LiveConnection | undefined;
    try {
      connection = await options.connect(server, {
        cwd: options.cwd,
        timeoutMs: options.config.timeoutMs,
        signal: options.signal,
      });
      if (options.isClosed() || aborted) {
        await connection.close().catch(() => undefined);
        return;
      }
      options.getLive().push(connection);

      let listed: Awaited<ReturnType<Client["listTools"]>>;
      try {
        listed = await withTimeout(
          connection.client.listTools(),
          options.config.timeoutMs,
          `listTools(${server.name})`,
        );
      } catch (listError) {
        removeLive(connection);
        await connection.close().catch(() => undefined);
        connection = undefined;
        throw listError;
      }
      if (options.isClosed() || aborted) {
        removeLive(connection);
        await connection.close().catch(() => undefined);
        return;
      }

      const allowlist = server.spec.tools && server.spec.tools.length > 0
        ? new Set(server.spec.tools.map((name) => sanitizeMcpSegment(name)))
        : undefined;
      const registered: string[] = [];
      const dropped: string[] = [];
      for (const tool of listed.tools ?? []) {
        // Client-side allowlist: the server may not offer one (e.g. Playwright MCP
        // exposes 24 tools with no trim flag), and the resident tool block is a
        // per-request cost on every turn.
        if (allowlist && !allowlist.has(sanitizeMcpSegment(tool.name))) {
          dropped.push(tool.name);
          continue;
        }
        const name = mcpToolName(server.name, tool.name);
        registered.push(name);
        options.registerTool(createMcpToolDefinition({
          toolName: name,
          serverName: server.name,
          mcpToolName: tool.name,
          description: tool.description ?? `MCP tool ${tool.name} from ${server.name}`,
          parameters: toJsonSchema(tool.inputSchema),
          client: connection.client,
          timeoutMs: options.config.timeoutMs,
          isClosed: options.isClosed,
        }));
      }
      if (dropped.length > 0) {
        options.warn(
          `mcp: server "${server.name}" tool allowlist keeps ${registered.length}, drops ${dropped.length} (${dropped.slice(0, 6).join(", ")}${dropped.length > 6 ? ", …" : ""})`,
        );
      }

      const toolNames = registered;

      connection.toolNames = toolNames;
      nextStatuses[index] = {
        name: server.name,
        ok: true,
        toolNames,
        source: server.source,
      };
      options.setStatuses([...nextStatuses]);
      options.onToolsChanged?.();
      // Per-server ready stays in status only — avoid N transcript spam (Claude-quiet).
    } catch (error) {
      if (connection) {
        removeLive(connection);
        await connection.close().catch(() => undefined);
      }
      // Torn down because the session ended, not a connection failure.
      if (options.isClosed()) return;
      const message = `mcp: failed to connect server "${server.name}": ${errorMessage(error)}`;
      options.warn(message);
      nextStatuses[index] = {
        name: server.name,
        ok: false,
        toolNames: [],
        error: errorMessage(error),
        source: server.source,
      };
      options.setStatuses([...nextStatuses]);
      options.ui?.notify?.(message, "warning");
      if (options.config.failClosed) {
        aborted = true;
        await options.closeAll();
        // closeAll took every server down, including ones that had connected or were still connecting.
        nextStatuses.forEach((status, i) => {
          if (status.error === undefined) {
            nextStatuses[i] = { ...status, ok: false, toolNames: [], error: `closed: fail_closed after "${server.name}" failed` };
          }
        });
        options.setStatuses([...nextStatuses]);
        options.ui?.notify?.(`mcp: fail_closed — aborting after "${server.name}"`, "error");
        options.ui?.setStatus?.("mcp", `mcp:failed(${server.name})`);
      }
    }
  };

  await Promise.allSettled(options.servers.map((server, index) => connectOne(server, index)));

  if (options.isClosed()) {
    return;
  }
  options.setStatuses([...nextStatuses]);
  const ready = nextStatuses.filter((status) => status.ok).length;
  const failed = nextStatuses.filter((status) => !status.ok).length;
  if (aborted) {
    return;
  }
  if (options.servers.length === 0) {
    options.ui?.setStatus?.("mcp", undefined);
    return;
  }
  options.ui?.setStatus?.(
    "mcp",
    failed > 0 ? `mcp:${ready}ok/${failed}fail` : `mcp:ready(${ready})`,
  );
  if (ready > 0 && failed === 0) {
    options.ui?.notify?.(`mcp: ${ready} ready`, "info");
  } else if (ready > 0 && failed > 0) {
    options.ui?.notify?.(`mcp: ${ready} ready, ${failed} failed`, "warning");
  }
}

type ConnectOptions = Readonly<{
  cwd: string;
  timeoutMs: number;
  /** Aborting stops the handshake and tears the server down (session end). */
  signal?: AbortSignal;
  resolveEnvReference?: (name: string) => string | undefined;
  registerSecretValue?: (value: string) => void;
}>;

export async function connectMcpServer(
  server: ResolvedMcpServer,
  options: ConnectOptions,
): Promise<LiveConnection> {
  if (server.spec.transport === "stdio") {
    await assertStdioCommandExists(server.spec.command);
    const viaKernel = await connectStdioViaKernel(server, server.spec, options);
    if (viaKernel) return viaKernel;
  }

  const client = new Client({ name: "xiocode", version: readXioPackageVersion() });
  const transport = createTransport(server.spec, options.cwd, {
    resolveEnvReference: options.resolveEnvReference,
    registerSecretValue: options.registerSecretValue,
  });

  // Ownership starts at transport creation — connect timeout must still tear down the child.
  let initialPid: number | null = null;
  const forceKill = (): void => {
    const pid = readTransportPid(transport) ?? initialPid;
    // SDK stdio spawn is not detached; use best-effort tree kill (not -pid group).
    forceKillProcessTree(pid, { processGroup: false });
  };

  // Drain stderr so an unread pipe cannot stall the MCP child.
  const stderrStream =
    transport &&
    typeof transport === "object" &&
    "stderr" in transport
      ? (transport as { stderr?: NodeJS.ReadableStream | null }).stderr
      : null;
  if (stderrStream && typeof stderrStream.on === "function") {
    const stderrCollector = new BoundedOutputCollector(OUTPUT_BUDGET_PRESETS.mcpStderr);
    stderrStream.on("data", (chunk: Buffer | string) => {
      if (stderrCollector.push("stderr", chunk)) {
        forceKill();
      }
    });
    stderrStream.on("error", () => {
      // ignore — process exit handles lifecycle
    });
  }

  const close = async (): Promise<void> => {
    try {
      await withTimeout(
        (async () => {
          await client.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        })(),
        MCP_CLOSE_TIMEOUT_MS,
        `close(${server.name})`,
      );
    } catch {
      // Graceful close hung — force-kill below.
    } finally {
      forceKill();
      await withTimeout(
        transport.close().catch(() => undefined),
        300,
        `transport.close(${server.name})`,
      ).catch(() => undefined);
    }
  };

  try {
    await withTimeout(
      untilAborted(() => client.connect(transport), options.signal),
      options.timeoutMs,
      `connect(${server.name})`,
    );
  } catch (error) {
    await close();
    throw error;
  }

  // Capture pid before close() nulls transport._process.
  initialPid = readTransportPid(transport);

  return {
    name: server.name,
    client,
    toolNames: [],
    pid: initialPid,
    forceKill,
    close,
  };
}

type StdioSpec = McpStdioServerSpec;

/**
 * Kernel executor: the server runs as a kernel service. Returns undefined when
 * the legacy executor is selected (`XIOCODE_PROCESS_KERNEL=0`) or the kernel
 * session cannot open (reported once), so the SDK transport takes over.
 */
async function connectStdioViaKernel(
  server: ResolvedMcpServer,
  spec: StdioSpec,
  options: ConnectOptions,
): Promise<LiveConnection | undefined> {
  if (resolveProcessBackend().backend !== "kernel") return undefined;
  let session;
  try {
    session = await resolveKernelSession(options.cwd);
  } catch (error) {
    notifyKernelFallback(`kernel session could not open: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const transport = new KernelStdioTransport(session, {
    name: server.name,
    command: spec.command,
    args: spec.args ?? [],
    cwd: spec.cwd ? path.resolve(options.cwd, spec.cwd) : options.cwd,
    // Same environment the SDK stdio transport builds: its safe defaults + declared keys.
    env: { ...getDefaultEnvironment(), ...(mergeStdioEnv(spec.env, options) ?? {}) },
  });
  const client = new Client({ name: "xiocode", version: readXioPackageVersion() });
  const close = async (): Promise<void> => {
    try {
      await withTimeout(
        (async () => {
          await client.close().catch(() => undefined);
          await transport.close();
        })(),
        MCP_CLOSE_TIMEOUT_MS,
        `close(${server.name})`,
      );
    } catch {
      // Graceful close hung or failed: the kernel's confirmed stop takes over,
      // and an unconfirmed stop is kept as indeterminate in the journal (/kernel).
      await transport.forceStop();
    }
  };
  try {
    await withTimeout(untilAborted(() => client.connect(transport), options.signal), options.timeoutMs, `connect(${server.name})`);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    name: server.name,
    client,
    toolNames: [],
    pid: null,
    forceKill: () => {
      void transport.forceStop().catch(() => {
        // The kernel journals an unconfirmed stop (SERVICE_FAILED stop_unconfirmed); /kernel shows it.
      });
    },
    close,
  };
}

/** Read stdio child pid from MCP SDK transport when available. */
export function readTransportPid(transport: unknown): number | null {
  if (!transport || typeof transport !== "object") return null;
  const pid = (transport as { pid?: number | null }).pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Force-kill a hung MCP stdio child so open pipes do not pin the Node event loop.
 * Best-effort process tree kill (SDK spawn is not detached — no POSIX process-group claim).
 * Windows uses taskkill /T. Errors ignored (process may already be gone).
 */
export function forceKillPid(pid: number | null | undefined): void {
  forceKillProcessTree(pid, { processGroup: false });
}

/** Fail fast when a stdio command path is missing (common Cursor leftover). */
export async function assertStdioCommandExists(command: string): Promise<void> {
  const looksLikePath = command.includes("/") || command.startsWith(".") || path.isAbsolute(command);
  if (!looksLikePath) {
    return;
  }
  const resolved = path.resolve(command);
  try {
    await access(resolved, constants.F_OK);
  } catch {
    const err = new Error(`spawn ${command} ENOENT`);
    (err as NodeJS.ErrnoException).code = "ENOENT";
    throw err;
  }
}

function createTransport(
  spec: McpServerSpec,
  cwd: string,
  envOptions: Readonly<{
    resolveEnvReference?: (name: string) => string | undefined;
    registerSecretValue?: (value: string) => void;
  }> = {},
) {
  if (spec.transport === "stdio") {
    return new StdioClientTransport({
      command: spec.command,
      args: spec.args ? [...spec.args] : undefined,
      env: mergeStdioEnv(spec.env, envOptions),
      cwd: spec.cwd ? path.resolve(cwd, spec.cwd) : cwd,
      stderr: "pipe",
    });
  }

  const url = new URL(spec.url);
  const requestInit: RequestInit | undefined = spec.headers
    ? { headers: { ...spec.headers } }
    : undefined;

  if (spec.transport === "sse") {
    return new SSEClientTransport(url, { requestInit });
  }

  return new StreamableHTTPClientTransport(url, { requestInit });
}

/**
 * Custom MCP env: resolve declared keys only — never copy full process.env.
 * When `extra` is omitted, return undefined so the SDK uses its safe default.
 */
function mergeStdioEnv(
  extra: Readonly<Record<string, string>> | undefined,
  options: Readonly<{
    resolveEnvReference?: (name: string) => string | undefined;
    registerSecretValue?: (value: string) => void;
  }> = {},
): Record<string, string> | undefined {
  if (!extra) {
    return undefined;
  }
  return resolveMcpEnvEntries(
    extra,
    (name) => options.resolveEnvReference?.(name),
    {
      onResolvedSecret: (_dest, value) => options.registerSecretValue?.(value),
    },
  );
}

/**
 * Argument aliases models reach for that the server schema does not accept.
 * Applied only when the schema declares the canonical name and not the alias, so
 * a server that legitimately takes `ref` (or anything else) is left untouched.
 */
const MCP_ARG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  target: ["ref"],
};

/** Normalize common argument-name mistakes against the declared schema. */
export function applyMcpArgAliases(
  params: unknown,
  schema: JsonSchema | undefined,
): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params) || !schema) {
    return params;
  }
  const properties = schema.properties ?? {};
  const record = params as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  for (const [canonical, aliases] of Object.entries(MCP_ARG_ALIASES)) {
    if (!(canonical in properties)) continue;
    for (const alias of aliases) {
      if (alias in properties || !(alias in record)) continue;
      const value = record[alias];
      if (value === undefined || value === null || value === "") continue;
      next ??= { ...record };
      if (!(canonical in next)) next[canonical] = value;
      delete next[alias];
    }
  }
  return next ?? params;
}

function createMcpToolDefinition(options: Readonly<{
  toolName: string;
  serverName: string;
  mcpToolName: string;
  description: string;
  parameters: JsonSchema;
  client: Client;
  timeoutMs: number;
  isClosed: () => boolean;
}>): ToolDefinition {
  return {
    name: options.toolName,
    label: options.toolName,
    description: options.description,
    promptSnippet: `MCP tool from server "${options.serverName}"`,
    parameters: options.parameters,
    async execute(_toolCallId, params, ctx): Promise<ToolExecuteResult> {
      if (options.isClosed()) {
        return {
          content: [{ type: "text", text: `MCP server "${options.serverName}" is closed` }],
          isError: true,
        };
      }

      try {
        const result = await withTimeout(
          options.client.callTool(
            {
              name: options.mcpToolName,
              arguments: applyMcpArgAliases(params, options.parameters) as Record<string, unknown>,
            },
            undefined,
            { signal: ctx?.signal, timeout: options.timeoutMs },
          ),
          options.timeoutMs,
          `callTool(${options.toolName})`,
        );

        const content = normalizeToolContent(result);
        const isError = Boolean((result as { isError?: boolean }).isError);
        return {
          content,
          details: {
            mcp_server: options.serverName,
            mcp_tool: options.mcpToolName,
            structured: (result as { structuredContent?: unknown }).structuredContent,
          },
          isError,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `MCP call failed: ${errorMessage(error)}` }],
          isError: true,
        };
      }
    },
  };
}

function normalizeToolContent(result: unknown): ToolExecuteResult["content"] {
  const record = asRecord(result);
  const content = record?.content;
  if (!Array.isArray(content) || content.length === 0) {
    return [{ type: "text", text: JSON.stringify(result ?? null) }];
  }

  const parts: Array<{ type: "text"; text: string }> = [];
  for (const item of content) {
    const part = asRecord(item);
    if (!part) {
      continue;
    }
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    parts.push({ type: "text", text: JSON.stringify(part) });
  }
  return parts.length > 0 ? parts : [{ type: "text", text: JSON.stringify(result) }];
}

function toJsonSchema(inputSchema: unknown): JsonSchema {
  const schema = asRecord(inputSchema);
  if (!schema) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  return {
    type: typeof schema.type === "string" ? schema.type : "object",
    ...schema,
    properties: asRecord(schema.properties) as JsonSchema["properties"] ?? {},
  } as JsonSchema;
}

/**
 * Parse a Claude/Cursor-style server entry into a transport spec.
 */
export function parseServerSpec(
  name: string,
  value: unknown,
  warnings: string[],
  warn?: (message: string) => void,
): McpServerSpec | undefined {
  const entry = asRecord(value);
  if (!entry) {
    const message = `mcp: server "${name}" must be an object`;
    warnings.push(message);
    warn?.(message);
    return undefined;
  }

  // Cursor/Claude often leave stale servers with disable/disabled=true.
  if (entry.disabled === true || entry.disable === true || entry.enabled === false) {
    return undefined;
  }

  const transportHint = typeof entry.type === "string"
    ? entry.type
    : typeof entry.transport === "string"
      ? entry.transport
      : undefined;

  if (typeof entry.command === "string" && entry.command.length > 0) {
    if (transportHint && !["stdio", "Stdio", "STDIO"].includes(transportHint)) {
      const message = `mcp: server "${name}" has command but type=${transportHint}; treating as stdio`;
      warnings.push(message);
      warn?.(message);
    }
    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === "string")
      : undefined;
    const env = asStringRecord(entry.env);
    const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
    return {
      transport: "stdio",
      command: entry.command,
      args,
      env,
      cwd,
      tools: asStringArray(entry.tools),
    };
  }

  if (typeof entry.url === "string" && entry.url.length > 0) {
    const kind = normalizeUrlTransport(transportHint);
    const headers = asStringRecord(entry.headers);
    return {
      transport: kind,
      url: entry.url,
      headers,
      tools: asStringArray(entry.tools),
    };
  }

  const message = `mcp: server "${name}" needs command (stdio) or url (sse/http); skipped`;
  warnings.push(message);
  warn?.(message);
  return undefined;
}

function normalizeUrlTransport(hint: string | undefined): "sse" | "http" {
  if (!hint) {
    return "http";
  }
  const lower = hint.toLowerCase();
  if (lower === "sse" || lower === "http+sse") {
    return "sse";
  }
  if (
    lower === "http"
    || lower === "streamable-http"
    || lower === "streamablehttp"
    || lower === "streamable_http"
  ) {
    return "http";
  }
  // Unknown url type → streamable HTTP (current MCP default).
  return "http";
}

/** Tool-name allowlist from config; undefined when absent or empty. */
function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

function asStringRecord(value: unknown): Readonly<Record<string, string>> | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") {
      out[key] = item;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Rejects with the abort reason as soon as `signal` aborts; the caller tears down. */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  const promise = start();
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`mcp timeout after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
