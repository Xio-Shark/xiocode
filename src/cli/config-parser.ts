import os from "node:os";
import path from "node:path";

import { parse } from "smol-toml";

import { assertMaxSessionMessages } from "../runtime/context-compaction.ts";
import { DEFAULT_GOAL_PERSISTENT_CONFIG, type GoalPersistentConfig } from "../runtime/goal/types.ts";
import { isWireApi, WIRE_APIS, type WireApi } from "../runtime/providers/wire-api.ts";
import { parseThinkingLevel } from "../runtime/thinking.ts";
import { DEFAULT_WORKTREE_CONFIG } from "../../extensions/xio-sandbox/src/worktree-sandbox.ts";

import type { ModelPrice, PricingOverrides } from "../runtime/pricing.ts";
import type { ThinkingLevel } from "../runtime/types.ts";
import type { WorktreeConfig, WorktreeSession } from "../../extensions/xio-sandbox/src/worktree-sandbox.ts";

export type ProviderKind = "openai" | "anthropic" | "mistral" | "google" | "google-vertex" | "bedrock" | string;
export type XioThinkingLevel = ThinkingLevel;
export type XioProviderToolChoice = "auto" | "required" | "any";
export type XioProviderToolChoiceScope = "always" | "non_simple" | "never";
export type XioThinkingDisplay = "summarized" | "omitted";

export type XioGeneralConfig = Readonly<{
  defaultProvider?: string;
  defaultModel?: string;
  runRoot: string;
  /** Message budget that triggers automatic context compaction. Default 80. */
  maxSessionMessages?: number;
  /**
   * Approximate token budget that also triggers automatic compaction.
   * When unset, runtime may derive from the active model's context_window * 0.75.
   * Integer >= 1024 when set.
   */
  maxSessionTokens?: number;
  /** Default session thinking effort (off|low|high|max). */
  defaultThinkingLevel?: XioThinkingLevel;
  /**
   * Per user-prompt agent loop cap (provider requests). Default 24 when unset (agent-loop).
   * Range 1–40.
   */
  maxTurns?: number;
  /**
   * Block identical tool name+args after N consecutive calls. Default 3 when unset.
   * 0 disables. Range 0–20.
   */
  repeatToolLimit?: number;
}>;

export type XioProviderConfig = Readonly<{
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  parallelToolCalls?: boolean;
  toolChoice?: XioProviderToolChoice;
  toolChoiceScope?: XioProviderToolChoiceScope;
  thinkingDisplay?: XioThinkingDisplay;
  input?: readonly ("text" | "image")[];
  headers?: Readonly<Record<string, string>>;
  /** Header carrying the session id on every request; "" turns the default off. */
  sessionHeader?: string;
  /** Model id → request format, for gateways that serve models on different APIs. */
  modelApis?: Readonly<Record<string, WireApi>>;
  thinkingLevelMap?: Readonly<Partial<Record<XioThinkingLevel, string>>>;
  compat?: Readonly<Record<string, unknown>>;
  /** Enable native Responses API background/clock persistent reasoning when supported. */
  persistentReasoning?: boolean;
  persistentDeadline?: string;
}>;

export type XioExtensionConfig = Readonly<{
  enabled: boolean;
  options: Readonly<Record<string, unknown>>;
}>;

export type XioVerifyCommandConfig = Readonly<{
  name: string;
  argv: readonly string[];
  cwd?: string;
}>;

export type XioVerifyConfig = Readonly<{
  enabled: boolean;
  requireAllPass: boolean;
  repairTurns: number;
  commands: readonly XioVerifyCommandConfig[];
}>;

export type XioWorktreeRuntime = WorktreeConfig & Readonly<{
  session?: WorktreeSession;
}>;

export type XioAgentsMdConfig = Readonly<{
  enabled: boolean;
  readClaudeDirs: boolean;
  maxBytes: number;
  maxImportDepth: number;
}>;

export type XioSkillsConfig = Readonly<{
  enabled: boolean;
  readClaude: boolean;
  readCursor: boolean;
  maxBodyBytes: number;
}>;

export type XioHooksConfig = Readonly<{
  enabled: boolean;
  readClaude: boolean;
  timeoutMs: number;
}>;

export type XioMcpServerConfig = Readonly<{
  command?: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  url?: string;
  transport?: string;
  type?: string;
  headers?: Readonly<Record<string, string>>;
  /** Server-reported tool names to expose; omit to expose all. */
  tools?: readonly string[];
}>;

export type XioMcpConfig = Readonly<{
  enabled: boolean;
  readClaude: boolean;
  readCursor: boolean;
  failClosed: boolean;
  /** When true, skip auto-import from Claude/Cursor user configs (config/project only). */
  unknownSourceFailClosed: boolean;
  timeoutMs: number;
  servers: Readonly<Record<string, XioMcpServerConfig>>;
}>;

export type XioPermissionsConfig = Readonly<{
  /** When true, high-risk tools (exec/network/MCP) skip session ask / non-interactive deny. */
  allowHighRisk: boolean;
}>;

/** Builtin coding-tool discipline knobs. */
export type XioToolsConfig = Readonly<{
  /**
   * Require a successful read (or prior write/edit) before edit / overwrite-write.
   * Default true. Set false to rollback the edit-before-read gate.
   */
  requireReadBeforeEdit: boolean;
  /**
   * Extra non-secret env names inherited by bash/hook/verifier children.
   * Provider secrets and sensitive names are still rejected.
   */
  childEnv?: readonly string[];
}>;

/**
 * Harness turn-snapshot / admission knobs.
 * Defaults keep snapshot isolation on; set snapshot=false to rollback.
 */
export type XioHarnessConfig = Readonly<{
  /**
   * When true (default), freeze an immutable TurnSnapshot before each provider request.
   * Live model/tools changes take effect only on the next save-point.
   */
  snapshot: boolean;
}>;

/**
 * Agent-loop execution knobs (tool scheduling, etc.).
 * Optional section; defaults keep legacy post-completion tool batches.
 */
export type XioAgentConfig = Readonly<{
  /**
   * When true, start tool execution as soon as complete tool_calls arrive on the
   * provider stream (overlap with remaining stream events). Default false.
   */
  streamingTools: boolean;
}>;

/**
 * Context / history pressure knobs applied before provider requests.
 */
export type XioContextConfig = Readonly<{
  /**
   * Per tool_result character budget. Over-budget bodies spill to disk and are
   * replaced with a stub + absolute path. Default 16_000. Integer >= 256.
   */
  toolResultMaxChars: number;
  /**
   * Microcompact: keep the newest N tool rounds intact; older tool bodies are
   * truncated. Default 4. 0 disables microcompact.
   */
  keepToolRounds: number;
}>;

/**
 * Provider runtime knobs (not per-provider credentials — those live under `[providers.*]`).
 */
export type XioProviderRuntimeConfig = Readonly<{
  /**
   * Anthropic prompt-cache cold threshold in seconds. When a cache miss follows a hit after
   * this many seconds, emit `provider.cache_cold_warning`. Default 300. 0 disables warnings.
   */
  cacheColdSecs: number;
}>;

/**
 * Per-model price overrides for the cost footer, keyed by `model` or
 * `provider/model`. Built-in rows cover the presets; this table extends or
 * corrects them (custom gateways, negotiated rates, new models).
 *
 * ```toml
 * [pricing."deepseek-chat"]
 * input_per_mtok = 0.27
 * output_per_mtok = 1.1
 * cache_per_mtok = 0.07
 * ```
 */
export type XioPricingConfig = PricingOverrides;

/**
 * Project trust gate — whether to load project-local hooks/skills/MCP and allow write/exec.
 * Persist decisions in ~/.xiocode/trust.json (see `src/runtime/project-trust.ts`).
 */
export type XioTrustConfig = Readonly<{
  /** ask (default) | trust (always) | off (disable gate / dogfood). */
  mode: "ask" | "trust" | "off";
}>;

/** Dogfood defaults for `xio improve` when CLI flags are omitted. */
export type XioImproveConfig = Readonly<{
  /** Opt-in trusted capability gate before MergeGate ask. Default false. */
  capabilityGate: boolean;
  /** Optional private case id, or `"last"` for the durable last-captured pointer. */
  privateCase?: string;
  /** Optional trial repeats per fixture for the capability gate (1-10). Default 1. */
  evalRepeat?: number;
}>;

/**
 * Private regression capture UX. Cases still require an explicit human verdict;
 * this only controls whether failure signals offer one-key capture.
 */
export type XioRegressConfig = Readonly<{
  /** When true, offer capture after rollback / hard steer / turn failure. Default true. */
  offerOnFailure: boolean;
}>;

/**
 * Post-task retrospective: after each full agent task, extract blockers → log → washed report
 * for the primary agent (and optional improve queue).
 */
export type XioRetrospectiveConfig = Readonly<{
  enabled: boolean;
  skipTrivial: boolean;
  minToolCalls: number;
  autoInject: boolean;
  enqueueImprove: boolean;
  /** Reserved for LLM polish; deterministic wash always runs. */
  useLlm: boolean;
  /** Session-end LLM subagent for authoritative report. Default true. */
  sessionEndSubagent: boolean;
  /** Optional model id for session-end subagent. */
  model?: string;
  /** Session-end subagent timeout ms. Default 45000. */
  sessionEndTimeoutMs: number;
  /** Opt-in norms allowlist write after strong confirm. Default false. */
  normsAutoWrite: boolean;
}>;

/**
 * Primary→Flash multi-explore: main agent (e.g. Pro) spawns read-only Flash subagents.
 * Disabled by default; requires `enabled = true` and `model`.
 */
export type XioExploreConfig = Readonly<{
  enabled: boolean;
  /** Explore model id, or `provider/model` when provider is omitted. */
  model?: string;
  /** Provider id; defaults to general.default_provider when model has no provider prefix. */
  provider?: string;
  maxTurns: number;
  timeoutMs: number;
  /**
   * Absolute parallel ceiling (1–16). Default 16.
   * Runtime policy still caps default sessions at 4, max effort at 8+, user-requested high fan-out up to this value.
   */
  maxConcurrency: number;
  maxOutputChars: number;
  /** When true, explore subagents may use bash (host-reaching). Default false. */
  allowBash: boolean;
  /**
   * Soft wave token budget across explore workers (0 = unlimited).
   * Product default: 250_000.
   */
  maxTokens: number;
  /**
   * Soft wave cost budget in USD across explore workers (0 = unlimited).
   * Product default: 1.
   */
  maxCostUsd: number;
  /**
   * Max explore worker starts per rolling 60s (0 = unlimited). Provider-pressure limiter.
   * Product default: 24.
   */
  maxStartsPerMinute: number;
  /**
   * Optional user/project preference for how the primary splits work
   * (e.g. by API surface, feature area, package, layer). Free text.
   */
  partitionHint?: string;
}>;

export type XioConfig = Readonly<{
  general: XioGeneralConfig;
  providers: Readonly<Record<string, XioProviderConfig>>;
  worktree: WorktreeConfig;
  extensions: Readonly<Record<string, XioExtensionConfig>>;
  verify: XioVerifyConfig;
  agentsMd: XioAgentsMdConfig;
  skills: XioSkillsConfig;
  retrospective: XioRetrospectiveConfig;
  hooks: XioHooksConfig;
  mcp: XioMcpConfig;
  permissions: XioPermissionsConfig;
  /** Optional; when omitted, defaults to require_read_before_edit = true. */
  tools?: XioToolsConfig;
  /** Optional; when omitted, defaults to snapshot = true. */
  harness?: XioHarnessConfig;
  /** Optional; when omitted, defaults to streaming_tools = false. */
  agent?: XioAgentConfig;
  /** Optional; when omitted, defaults to tool_result_max_chars = 16000. */
  context?: XioContextConfig;
  /** Optional; when omitted, defaults to cache_cold_secs = 300. */
  providerRuntime?: XioProviderRuntimeConfig;
  /** Per-model price overrides; empty when `[pricing]` is absent. */
  pricing: XioPricingConfig;
  trust: XioTrustConfig;
  improve: XioImproveConfig;
  regress: XioRegressConfig;
  explore: XioExploreConfig;
  persistent?: XioPersistentConfig;
  ui?: XioUiConfig;
}>;

export type XioUiConfig = Readonly<{
  theme?: string;
  /** Interface language: "zh" (default) or "en"; checked at TUI start (src/i18n). */
  language?: string;
  autoThemeSwitching?: boolean;
}>;

export type XioPersistentConfig = GoalPersistentConfig;

export type XioRuntimeConfig = Readonly<{
  providers: Readonly<Record<string, XioProviderConfig>>;
  worktree: XioWorktreeRuntime;
  extensions: Readonly<Record<string, XioExtensionConfig>>;
  general: XioGeneralConfig;
  verify: XioVerifyConfig;
  agentsMd: XioAgentsMdConfig;
  skills: XioSkillsConfig;
  hooks: XioHooksConfig;
  mcp: XioMcpConfig;
  permissions: XioPermissionsConfig;
  /** Optional; when omitted, runtime treats require_read_before_edit as true. */
  tools?: XioToolsConfig;
  /** Optional; when omitted, runtime treats harness.snapshot as true. */
  harness?: XioHarnessConfig;
  /** Optional; when omitted, runtime treats agent.streaming_tools as false. */
  agent?: XioAgentConfig;
  /** Optional; when omitted, runtime treats context.tool_result_max_chars as 16000. */
  context?: XioContextConfig;
  /** Optional; when omitted, runtime treats provider.cache_cold_secs as 300. */
  providerRuntime?: XioProviderRuntimeConfig;
  /** Optional on hand-built fixtures; parseXioConfig always sets `{}` when absent. */
  pricing?: XioPricingConfig;
  /** Optional on hand-built fixtures; parseXioConfig always sets mode=ask default. */
  trust?: XioTrustConfig;
  explore: XioExploreConfig;
  retrospective: XioRetrospectiveConfig;
  regress: XioRegressConfig;
  persistent?: XioPersistentConfig;
  ui?: XioUiConfig;
}>;

export type ParsedXioConfig = Readonly<{
  xio: XioConfig;
  runtimeConfig: XioRuntimeConfig;
}>;

export type ParseConfigOptions = Readonly<{
  cwd?: string;
}>;

const DEFAULT_RUN_ROOT = "~/.xiocode/runs";
const DEFAULT_WORKSPACE_ROOT = process.cwd();
const DEFAULT_AGENTS_MD: XioAgentsMdConfig = {
  enabled: true,
  readClaudeDirs: true,
  maxBytes: 65_536,
  maxImportDepth: 3,
};

const DEFAULT_SKILLS: XioSkillsConfig = {
  enabled: true,
  readClaude: true,
  readCursor: true,
  maxBodyBytes: 32_768,
};

const DEFAULT_HOOKS: XioHooksConfig = {
  enabled: true,
  readClaude: true,
  timeoutMs: 5_000,
};

const DEFAULT_MCP: XioMcpConfig = {
  enabled: true,
  readClaude: true,
  readCursor: true,
  failClosed: false,
  unknownSourceFailClosed: false,
  timeoutMs: 30_000,
  servers: {},
};

const DEFAULT_PERMISSIONS: XioPermissionsConfig = {
  allowHighRisk: false,
};

const DEFAULT_TOOLS: XioToolsConfig = {
  requireReadBeforeEdit: true,
};

const DEFAULT_HARNESS: XioHarnessConfig = {
  snapshot: true,
};

const DEFAULT_AGENT: XioAgentConfig = {
  streamingTools: false,
};

const DEFAULT_CONTEXT: XioContextConfig = {
  toolResultMaxChars: 16_000,
  keepToolRounds: 4,
};

const DEFAULT_PROVIDER_RUNTIME: XioProviderRuntimeConfig = {
  cacheColdSecs: 300,
};

const DEFAULT_TRUST: XioTrustConfig = {
  mode: "ask",
};

const DEFAULT_IMPROVE: XioImproveConfig = {
  capabilityGate: false,
};

const DEFAULT_REGRESS: XioRegressConfig = {
  offerOnFailure: true,
};

const DEFAULT_RETROSPECTIVE: XioRetrospectiveConfig = {
  enabled: true,
  skipTrivial: true,
  minToolCalls: 1,
  autoInject: true,
  enqueueImprove: true,
  useLlm: false,
  sessionEndSubagent: true,
  sessionEndTimeoutMs: 45_000,
  normsAutoWrite: false,
};

const DEFAULT_EXPLORE: XioExploreConfig = {
  enabled: false,
  maxTurns: 12,
  timeoutMs: 180_000,
  /** Hard ceiling only; live policy: default ≤4, max ≥8, user-high ≤16. */
  maxConcurrency: 16,
  /** Large enough for multi-file verbatim excerpts; truncation is always marked, never silent. */
  maxOutputChars: 64_000,
  allowBash: false,
  /** Soft wave budgets — nonzero product defaults; set 0 to disable a limit. */
  maxTokens: 250_000,
  maxCostUsd: 1,
  maxStartsPerMinute: 24,
};

export function parseXioConfig(content: string, options: ParseConfigOptions = {}): ParsedXioConfig {
  const data = asTable(parse(content), "config");
  const cwd = options.cwd ?? DEFAULT_WORKSPACE_ROOT;
  void cwd;
  const general = parseGeneral(getTable(data, "general"));
  const providers = parseProviders(getTable(data, "providers"));
  const worktree = parseWorktree(getTable(data, "worktree"));
  const extensions = parseExtensions(getTable(data, "extensions"));
  const verify = parseVerify(getTable(data, "verify"));
  const agentsMd = parseAgentsMd(getTable(data, "agents_md"));
  const skills = parseSkills(getTable(data, "skills"));
  const hooks = parseHooks(getTable(data, "hooks"));
  const mcp = parseMcp(getTable(data, "mcp"));
  const permissions = parsePermissions(getTable(data, "permissions"));
  const tools = parseTools(getTable(data, "tools"));
  const harness = parseHarness(getTable(data, "harness"));
  const agent = parseAgent(getTable(data, "agent"));
  const context = parseContext(getTable(data, "context"));
  const providerRuntime = parseProviderRuntime(getTable(data, "provider"));
  const pricing = parsePricing(getTable(data, "pricing"));
  const trust = parseTrust(getTable(data, "trust"));
  const improve = parseImprove(getTable(data, "improve"));
  const regress = parseRegress(getTable(data, "regress"));
  const explore = parseExplore(getTable(data, "explore"));
  const retrospective = parseRetrospective(getTable(data, "retrospective"));
  const persistent = parsePersistent(getTable(data, "persistent"));
  const ui = parseUi(getTable(data, "ui"));
  const xio: XioConfig = {
    general,
    providers,
    worktree,
    extensions,
    verify,
    agentsMd,
    skills,
    retrospective,
    hooks,
    mcp,
    permissions,
    tools,
    harness,
    agent,
    context,
    providerRuntime,
    pricing,
    trust,
    improve,
    regress,
    explore,
    persistent,
    ...(ui !== undefined ? { ui } : {}),
  };
  return {
    xio,
    runtimeConfig: toRuntimeConfig(xio),
  };
}

export function toRuntimeConfig(config: XioConfig): XioRuntimeConfig {
  return {
    general: config.general,
    providers: config.providers,
    worktree: { ...config.worktree },
    extensions: config.extensions,
    verify: config.verify,
    agentsMd: config.agentsMd,
    skills: config.skills,
    hooks: config.hooks,
    mcp: config.mcp,
    permissions: config.permissions,
    tools: config.tools,
    harness: config.harness,
    agent: config.agent,
    context: config.context,
    providerRuntime: config.providerRuntime,
    pricing: config.pricing,
    trust: config.trust,
    explore: config.explore,
    retrospective: config.retrospective,
    regress: config.regress,
    ...(config.persistent !== undefined ? { persistent: config.persistent } : {}),
    ...(config.ui !== undefined ? { ui: config.ui } : {}),
  };
}

function parseUi(table: Record<string, unknown> | undefined): XioUiConfig | undefined {
  if (!table) return undefined;
  const theme = getOptionalString(table, "theme");
  const autoThemeSwitching = getOptionalBoolean(table, "auto_theme_switching");
  const language = getOptionalString(table, "language");
  if (theme === undefined && autoThemeSwitching === undefined && language === undefined) return undefined;
  return {
    ...(theme !== undefined ? { theme } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(autoThemeSwitching !== undefined ? { autoThemeSwitching } : {}),
  };
}

export function expandHome(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function parseGeneral(table: Record<string, unknown> | undefined): XioGeneralConfig {
  const maxSessionMessages = getOptionalNumber(table, "max_session_messages");
  if (maxSessionMessages !== undefined) assertMaxSessionMessages(maxSessionMessages);
  const maxSessionTokens = getOptionalNumber(table, "max_session_tokens");
  if (maxSessionTokens !== undefined) {
    if (!Number.isInteger(maxSessionTokens) || maxSessionTokens < 1024) {
      throw new Error("general.max_session_tokens must be an integer >= 1024");
    }
  }
  const maxTurns = getOptionalNumber(table, "max_turns");
  if (maxTurns !== undefined) {
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 40) {
      throw new Error("general.max_turns must be an integer between 1 and 40");
    }
  }
  const repeatToolLimit = getOptionalNumber(table, "repeat_tool_limit");
  if (repeatToolLimit !== undefined) {
    if (!Number.isInteger(repeatToolLimit) || repeatToolLimit < 0 || repeatToolLimit > 20) {
      throw new Error("general.repeat_tool_limit must be an integer between 0 and 20");
    }
  }
  return {
    defaultProvider: getOptionalString(table, "default_provider"),
    defaultModel: getOptionalString(table, "default_model"),
    runRoot: getOptionalString(table, "run_root") ?? DEFAULT_RUN_ROOT,
    maxSessionMessages,
    maxSessionTokens,
    defaultThinkingLevel: getOptionalThinkingLevel(table, "default_thinking_level"),
    maxTurns,
    repeatToolLimit,
  };
}

function parseProviders(table: Record<string, unknown> | undefined): Readonly<Record<string, XioProviderConfig>> {
  if (!table) {
    return {};
  }
  const providers: Record<string, XioProviderConfig> = {};
  for (const [name, value] of Object.entries(table)) {
    const provider = asTable(value, `providers.${name}`);
    providers[name] = {
      name,
      kind: getRequiredString(provider, "kind", `providers.${name}`),
      baseUrl: getOptionalString(provider, "base_url"),
      model: getOptionalString(provider, "model"),
      apiKeyEnv: getOptionalString(provider, "api_key_env"),
      reasoning: getOptionalBoolean(provider, "reasoning"),
      contextWindow: getOptionalNumber(provider, "context_window"),
      maxTokens: getOptionalNumber(provider, "max_tokens"),
      parallelToolCalls: getOptionalBoolean(provider, "parallel_tool_calls"),
      toolChoice: getProviderToolChoice(provider.tool_choice, `providers.${name}.tool_choice`),
      toolChoiceScope: getProviderToolChoiceScope(provider.tool_choice_scope, `providers.${name}.tool_choice_scope`),
      thinkingDisplay: getThinkingDisplay(provider.thinking_display, `providers.${name}.thinking_display`),
      input: getInputTypes(provider.input, `providers.${name}.input`),
      headers: getStringRecord(provider.headers, `providers.${name}.headers`),
      sessionHeader: getOptionalString(provider, "session_header"),
      modelApis: getModelApis(provider.model_apis, `providers.${name}.model_apis`),
      thinkingLevelMap: getThinkingLevelMap(provider.thinking_level_map, `providers.${name}.thinking_level_map`),
      compat: getRecord(provider.compat, `providers.${name}.compat`),
      persistentReasoning: getOptionalBoolean(provider, "persistent_reasoning"),
      persistentDeadline: getOptionalString(provider, "persistent_deadline"),
    };
  }
  return providers;
}

function parseWorktree(table: Record<string, unknown> | undefined): WorktreeConfig {
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_WORKTREE_CONFIG.enabled,
    retainOnReject: getOptionalBoolean(table, "retain_on_reject") ?? DEFAULT_WORKTREE_CONFIG.retainOnReject,
    allowDirty: getOptionalBoolean(table, "allow_dirty") ?? DEFAULT_WORKTREE_CONFIG.allowDirty,
  };
}

function parseExtensions(table: Record<string, unknown> | undefined): Readonly<Record<string, XioExtensionConfig>> {
  const defaults: Record<string, XioExtensionConfig> = {
    evolve: { enabled: true, options: {} },
    sandbox: { enabled: true, options: {} },
  };
  if (!table) {
    return defaults;
  }
  for (const [name, value] of Object.entries(table)) {
    if (name === "ace-tool") {
      continue;
    }
    const extension = asTable(value, `extensions.${name}`);
    const enabled = getOptionalBoolean(extension, "enabled") ?? defaults[name]?.enabled ?? true;
    defaults[name] = { enabled, options: stripEnabled(extension) };
  }
  return defaults;
}

function parseVerify(table: Record<string, unknown> | undefined): XioVerifyConfig {
  const enabled = getOptionalBoolean(table, "enabled") ?? false;
  const requireAllPass = getOptionalBoolean(table, "require_all_pass") ?? true;
  const repairTurns = getOptionalNumber(table, "repair_turns") ?? 3;
  const commands = parseVerifyCommands(table?.commands);
  return { enabled, requireAllPass, repairTurns, commands };
}

function parseAgentsMd(table: Record<string, unknown> | undefined): XioAgentsMdConfig {
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_AGENTS_MD.enabled,
    readClaudeDirs: getOptionalBoolean(table, "read_claude_dirs") ?? DEFAULT_AGENTS_MD.readClaudeDirs,
    maxBytes: getOptionalNumber(table, "max_bytes") ?? DEFAULT_AGENTS_MD.maxBytes,
    maxImportDepth: getOptionalNumber(table, "max_import_depth") ?? DEFAULT_AGENTS_MD.maxImportDepth,
  };
}

function parseSkills(table: Record<string, unknown> | undefined): XioSkillsConfig {
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_SKILLS.enabled,
    readClaude: getOptionalBoolean(table, "read_claude") ?? DEFAULT_SKILLS.readClaude,
    readCursor: getOptionalBoolean(table, "read_cursor") ?? DEFAULT_SKILLS.readCursor,
    maxBodyBytes: getOptionalNumber(table, "max_body_bytes") ?? DEFAULT_SKILLS.maxBodyBytes,
  };
}

function parseHooks(table: Record<string, unknown> | undefined): XioHooksConfig {
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_HOOKS.enabled,
    readClaude: getOptionalBoolean(table, "read_claude") ?? DEFAULT_HOOKS.readClaude,
    timeoutMs: getOptionalNumber(table, "timeout_ms") ?? DEFAULT_HOOKS.timeoutMs,
  };
}

function parseMcp(table: Record<string, unknown> | undefined): XioMcpConfig {
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_MCP.enabled,
    readClaude: getOptionalBoolean(table, "read_claude") ?? DEFAULT_MCP.readClaude,
    readCursor: getOptionalBoolean(table, "read_cursor") ?? DEFAULT_MCP.readCursor,
    failClosed: getOptionalBoolean(table, "fail_closed") ?? DEFAULT_MCP.failClosed,
    unknownSourceFailClosed:
      getOptionalBoolean(table, "unknown_source_fail_closed") ?? DEFAULT_MCP.unknownSourceFailClosed,
    timeoutMs: getOptionalNumber(table, "timeout_ms") ?? DEFAULT_MCP.timeoutMs,
    servers: parseMcpServers(table ? getTable(table, "servers") : undefined),
  };
}

function parsePermissions(table: Record<string, unknown> | undefined): XioPermissionsConfig {
  return {
    allowHighRisk: getOptionalBoolean(table, "allow_high_risk") ?? DEFAULT_PERMISSIONS.allowHighRisk,
  };
}

function parseTools(table: Record<string, unknown> | undefined): XioToolsConfig {
  const childEnvRaw = table?.child_env;
  const childEnv = Array.isArray(childEnvRaw)
    ? childEnvRaw.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
  return {
    requireReadBeforeEdit:
      getOptionalBoolean(table, "require_read_before_edit") ?? DEFAULT_TOOLS.requireReadBeforeEdit,
    ...(childEnv && childEnv.length > 0 ? { childEnv } : {}),
  };
}

function parseHarness(table: Record<string, unknown> | undefined): XioHarnessConfig {
  return {
    snapshot: getOptionalBoolean(table, "snapshot") ?? DEFAULT_HARNESS.snapshot,
  };
}

function parseAgent(table: Record<string, unknown> | undefined): XioAgentConfig {
  return {
    streamingTools: getOptionalBoolean(table, "streaming_tools") ?? DEFAULT_AGENT.streamingTools,
  };
}

function parseContext(table: Record<string, unknown> | undefined): XioContextConfig {
  const toolResultMaxChars = getOptionalNumber(table, "tool_result_max_chars");
  if (toolResultMaxChars !== undefined) {
    if (!Number.isInteger(toolResultMaxChars) || toolResultMaxChars < 256) {
      throw new Error("context.tool_result_max_chars must be an integer >= 256");
    }
  }
  const keepToolRounds = getOptionalNumber(table, "keep_tool_rounds");
  if (keepToolRounds !== undefined) {
    if (!Number.isInteger(keepToolRounds) || keepToolRounds < 0 || keepToolRounds > 40) {
      throw new Error("context.keep_tool_rounds must be an integer between 0 and 40");
    }
  }
  return {
    toolResultMaxChars: toolResultMaxChars ?? DEFAULT_CONTEXT.toolResultMaxChars,
    keepToolRounds: keepToolRounds ?? DEFAULT_CONTEXT.keepToolRounds,
  };
}

function parseProviderRuntime(
  table: Record<string, unknown> | undefined,
): XioProviderRuntimeConfig {
  const cacheColdSecs = getOptionalNumber(table, "cache_cold_secs");
  if (cacheColdSecs !== undefined) {
    if (!Number.isInteger(cacheColdSecs) || cacheColdSecs < 0) {
      throw new Error("provider.cache_cold_secs must be an integer >= 0 (0 disables)");
    }
  }
  return {
    cacheColdSecs: cacheColdSecs ?? DEFAULT_PROVIDER_RUNTIME.cacheColdSecs,
  };
}

/**
 * `[pricing."<model>"]` / `[pricing."<provider>/<model>"]` — USD per 1M tokens.
 * A malformed row is a hard error: a silently dropped rate would show a wrong
 * dollar figure, which is worse than refusing to start.
 */
function parsePricing(table: Record<string, unknown> | undefined): XioPricingConfig {
  if (!table) {
    return {};
  }
  const entries: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(table)) {
    const row = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
    if (!row) {
      throw new Error(`pricing.${key} must be a table of per-1M-token rates`);
    }
    const inputPerMTok = requirePriceRate(row, key, "input_per_mtok");
    const outputPerMTok = requirePriceRate(row, key, "output_per_mtok");
    const cachePerMTok = getOptionalNumber(row, "cache_per_mtok");
    if (cachePerMTok !== undefined && (!Number.isFinite(cachePerMTok) || cachePerMTok < 0)) {
      throw new Error(`pricing.${key}.cache_per_mtok must be a number >= 0`);
    }
    entries[key] = {
      inputPerMTok,
      outputPerMTok,
      ...(cachePerMTok === undefined ? {} : { cachePerMTok }),
    };
  }
  return entries;
}

function requirePriceRate(
  row: Record<string, unknown>,
  key: string,
  field: string,
): number {
  const value = getOptionalNumber(row, field);
  if (value === undefined) {
    throw new Error(`pricing.${key}.${field} is required (USD per 1M tokens)`);
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`pricing.${key}.${field} must be a number >= 0`);
  }
  return value;
}

function parseTrust(table: Record<string, unknown> | undefined): XioTrustConfig {
  const raw = getOptionalString(table, "mode")?.trim().toLowerCase();
  if (raw === undefined) {
    return { ...DEFAULT_TRUST };
  }
  if (raw === "ask" || raw === "trust" || raw === "off") {
    return { mode: raw };
  }
  throw new Error(`trust.mode must be ask|trust|off (got ${JSON.stringify(raw)})`);
}

function parseImprove(table: Record<string, unknown> | undefined): XioImproveConfig {
  const privateCase = getOptionalString(table, "private_case")?.trim();
  if (privateCase !== undefined && privateCase.length === 0) {
    throw new Error("improve.private_case must be a non-empty string when set");
  }
  if (privateCase !== undefined && privateCase !== "last" && !/^[a-f0-9]{64}$/.test(privateCase)) {
    throw new Error('improve.private_case must be "last" or a 64-char hex case id');
  }
  const evalRepeat = getOptionalNumber(table, "eval_repeat");
  if (evalRepeat !== undefined && (!Number.isInteger(evalRepeat) || evalRepeat < 1 || evalRepeat > 10)) {
    throw new Error("improve.eval_repeat must be an integer between 1 and 10");
  }
  return {
    capabilityGate: getOptionalBoolean(table, "capability_gate") ?? DEFAULT_IMPROVE.capabilityGate,
    ...(privateCase ? { privateCase } : {}),
    ...(evalRepeat !== undefined ? { evalRepeat } : {}),
  };
}

function parseRegress(table: Record<string, unknown> | undefined): XioRegressConfig {
  return {
    offerOnFailure: getOptionalBoolean(table, "offer_on_failure") ?? DEFAULT_REGRESS.offerOnFailure,
  };
}

function parseRetrospective(table: Record<string, unknown> | undefined): XioRetrospectiveConfig {
  const minToolCalls = getOptionalNumber(table, "min_tool_calls") ?? DEFAULT_RETROSPECTIVE.minToolCalls;
  if (!Number.isInteger(minToolCalls) || minToolCalls < 0 || minToolCalls > 100) {
    throw new Error("retrospective.min_tool_calls must be an integer between 0 and 100");
  }
  const sessionEndTimeoutMs = getOptionalNumber(table, "session_end_timeout_ms")
    ?? DEFAULT_RETROSPECTIVE.sessionEndTimeoutMs;
  if (!Number.isInteger(sessionEndTimeoutMs) || sessionEndTimeoutMs < 1_000 || sessionEndTimeoutMs > 600_000) {
    throw new Error("retrospective.session_end_timeout_ms must be an integer between 1000 and 600000");
  }
  const model = getOptionalString(table, "model")?.trim();
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_RETROSPECTIVE.enabled,
    skipTrivial: getOptionalBoolean(table, "skip_trivial") ?? DEFAULT_RETROSPECTIVE.skipTrivial,
    minToolCalls,
    autoInject: getOptionalBoolean(table, "auto_inject") ?? DEFAULT_RETROSPECTIVE.autoInject,
    enqueueImprove: getOptionalBoolean(table, "enqueue_improve") ?? DEFAULT_RETROSPECTIVE.enqueueImprove,
    useLlm: getOptionalBoolean(table, "use_llm") ?? DEFAULT_RETROSPECTIVE.useLlm,
    sessionEndSubagent:
      getOptionalBoolean(table, "session_end_subagent") ?? DEFAULT_RETROSPECTIVE.sessionEndSubagent,
    ...(model ? { model } : {}),
    sessionEndTimeoutMs,
    normsAutoWrite: getOptionalBoolean(table, "norms_auto_write") ?? DEFAULT_RETROSPECTIVE.normsAutoWrite,
  };
}

function parseExplore(table: Record<string, unknown> | undefined): XioExploreConfig {
  const maxTurns = getOptionalNumber(table, "max_turns") ?? DEFAULT_EXPLORE.maxTurns;
  const timeoutMs = getOptionalNumber(table, "timeout_ms") ?? DEFAULT_EXPLORE.timeoutMs;
  const maxConcurrency = getOptionalNumber(table, "max_concurrency") ?? DEFAULT_EXPLORE.maxConcurrency;
  const maxOutputChars = getOptionalNumber(table, "max_output_chars") ?? DEFAULT_EXPLORE.maxOutputChars;
  const maxTokens = getOptionalNumber(table, "max_tokens") ?? DEFAULT_EXPLORE.maxTokens;
  const maxCostUsd = getOptionalNumber(table, "max_cost_usd") ?? DEFAULT_EXPLORE.maxCostUsd;
  const maxStartsPerMinute =
    getOptionalNumber(table, "max_starts_per_minute") ?? DEFAULT_EXPLORE.maxStartsPerMinute;
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 40) {
    throw new Error("explore.max_turns must be an integer between 1 and 40");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) {
    throw new Error("explore.timeout_ms must be an integer >= 1000");
  }
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16) {
    throw new Error("explore.max_concurrency must be an integer between 1 and 16");
  }
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 1_000) {
    throw new Error("explore.max_output_chars must be an integer >= 1000");
  }
  if (!Number.isInteger(maxTokens) || maxTokens < 0) {
    throw new Error("explore.max_tokens must be an integer >= 0 (0 = unlimited)");
  }
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
    throw new Error("explore.max_cost_usd must be a number >= 0 (0 = unlimited)");
  }
  if (!Number.isInteger(maxStartsPerMinute) || maxStartsPerMinute < 0) {
    throw new Error("explore.max_starts_per_minute must be an integer >= 0 (0 = unlimited)");
  }
  const enabled = getOptionalBoolean(table, "enabled") ?? DEFAULT_EXPLORE.enabled;
  const model = getOptionalString(table, "model")?.trim();
  const provider = getOptionalString(table, "provider")?.trim();
  const partitionHint = getOptionalString(table, "partition_hint")?.trim();
  if (enabled && (!model || model.length === 0)) {
    throw new Error("explore.model is required when explore.enabled = true");
  }
  if (partitionHint !== undefined && partitionHint.length === 0) {
    throw new Error("explore.partition_hint must be non-empty when set");
  }
  return {
    enabled,
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    maxTurns,
    timeoutMs,
    maxConcurrency,
    maxOutputChars,
    allowBash: getOptionalBoolean(table, "allow_bash") ?? DEFAULT_EXPLORE.allowBash,
    maxTokens,
    maxCostUsd,
    maxStartsPerMinute,
    ...(partitionHint ? { partitionHint } : {}),
  };
}

function parsePersistent(table: Record<string, unknown> | undefined): XioPersistentConfig {
  const defaultMaxRounds = getOptionalNumber(table, "default_max_rounds")
    ?? DEFAULT_GOAL_PERSISTENT_CONFIG.defaultMaxRounds;
  if (!Number.isInteger(defaultMaxRounds) || defaultMaxRounds < 1) {
    throw new Error("persistent.default_max_rounds must be an integer >= 1");
  }
  const defaultDeadlineMinutes = getOptionalNumber(table, "default_deadline_minutes")
    ?? DEFAULT_GOAL_PERSISTENT_CONFIG.defaultDeadlineMinutes;
  if (!Number.isFinite(defaultDeadlineMinutes) || defaultDeadlineMinutes < 1) {
    throw new Error("persistent.default_deadline_minutes must be a number >= 1");
  }
  const defaultMaxCostUsd = getOptionalNumber(table, "default_max_cost_usd");
  if (defaultMaxCostUsd !== undefined && (!Number.isFinite(defaultMaxCostUsd) || defaultMaxCostUsd <= 0)) {
    throw new Error("persistent.default_max_cost_usd must be a number > 0");
  }
  const blockedAfterConsecutiveRounds = getOptionalNumber(table, "blocked_after_consecutive_rounds")
    ?? DEFAULT_GOAL_PERSISTENT_CONFIG.blockedAfterConsecutiveRounds;
  if (!Number.isInteger(blockedAfterConsecutiveRounds) || blockedAfterConsecutiveRounds < 1) {
    throw new Error("persistent.blocked_after_consecutive_rounds must be an integer >= 1");
  }
  const noProgressAfterConsecutiveRounds = getOptionalNumber(table, "no_progress_after_consecutive_rounds")
    ?? DEFAULT_GOAL_PERSISTENT_CONFIG.noProgressAfterConsecutiveRounds;
  if (!Number.isInteger(noProgressAfterConsecutiveRounds) || noProgressAfterConsecutiveRounds < 1) {
    throw new Error("persistent.no_progress_after_consecutive_rounds must be an integer >= 1");
  }
  return {
    enabled: getOptionalBoolean(table, "enabled") ?? DEFAULT_GOAL_PERSISTENT_CONFIG.enabled,
    defaultMaxRounds,
    defaultDeadlineMinutes,
    ...(defaultMaxCostUsd !== undefined ? { defaultMaxCostUsd } : {}),
    blockedAfterConsecutiveRounds,
    noProgressAfterConsecutiveRounds,
    preventIdleSleep: getOptionalBoolean(table, "prevent_idle_sleep") ?? DEFAULT_GOAL_PERSISTENT_CONFIG.preventIdleSleep,
    autoCompactBetweenRounds:
      getOptionalBoolean(table, "auto_compact_between_rounds")
      ?? DEFAULT_GOAL_PERSISTENT_CONFIG.autoCompactBetweenRounds,
    nativeReasoning: getOptionalBoolean(table, "native_reasoning") ?? DEFAULT_GOAL_PERSISTENT_CONFIG.nativeReasoning,
  };
}

function parseMcpServers(table: Record<string, unknown> | undefined): Readonly<Record<string, XioMcpServerConfig>> {
  if (!table) {
    return {};
  }
  const servers: Record<string, XioMcpServerConfig> = {};
  for (const [name, value] of Object.entries(table)) {
    const server = asTable(value, `mcp.servers.${name}`);
    const args = getStringArray(server.args, `mcp.servers.${name}.args`);
    const envTable = getTable(server, "env");
    const headersTable = getTable(server, "headers");
    servers[name] = {
      command: getOptionalString(server, "command"),
      args,
      env: envTable ? stringRecord(envTable, `mcp.servers.${name}.env`) : undefined,
      cwd: getOptionalString(server, "cwd"),
      url: getOptionalString(server, "url"),
      transport: getOptionalString(server, "transport"),
      type: getOptionalString(server, "type"),
      headers: headersTable ? stringRecord(headersTable, `mcp.servers.${name}.headers`) : undefined,
      tools: getStringArray(server.tools, `mcp.servers.${name}.tools`),
    };
  }
  return servers;
}

function stringRecord(table: Record<string, unknown>, label: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(table)) {
    if (typeof value !== "string") {
      throw new Error(`${label}.${key} must be a string`);
    }
    out[key] = value;
  }
  return out;
}

function parseVerifyCommands(value: unknown): readonly XioVerifyCommandConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("verify.commands must be an array of tables");
  }
  return value.map((item, index) => {
    const table = asTable(item, `verify.commands[${index}]`);
    const name = getOptionalString(table, "name") ?? `command_${index + 1}`;
    const argv = getStringArray(table.argv, `verify.commands[${index}].argv`);
    if (!argv || argv.length === 0) {
      throw new Error(`verify.commands[${index}].argv is required`);
    }
    return {
      name,
      argv,
      cwd: getOptionalString(table, "cwd"),
    };
  });
}

function stripEnabled(value: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key !== "enabled") {
      result[key] = item;
    }
  }
  return result;
}

function getTable(data: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = data[key];
  if (value === undefined) {
    return undefined;
  }
  return asTable(value, key);
}

function asTable(value: unknown, name: string): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(`${name} must be a table`);
}

function getRequiredString(table: Record<string, unknown>, key: string, context: string): string {
  const value = getOptionalString(table, key);
  if (value === undefined) {
    throw new Error(`${context}.${key} is required`);
  }
  return value;
}

function getOptionalString(table: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = table?.[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  throw new Error(`${key} must be a string`);
}

function getOptionalBoolean(table: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = table?.[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "boolean") {
    return value;
  }
  throw new Error(`${key} must be a boolean`);
}

function getOptionalNumber(table: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = table?.[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "number") {
    return value;
  }
  throw new Error(`${key} must be a number`);
}

function getStringArray(value: unknown, context: string): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value;
  }
  throw new Error(`${context} must be a string array`);
}

function getInputTypes(value: unknown, context: string): readonly ("text" | "image")[] | undefined {
  const input = getStringArray(value, context);
  if (input === undefined) {
    return undefined;
  }
  if (input.every((item) => item === "text" || item === "image")) {
    return input;
  }
  throw new Error(`${context} must contain only text or image`);
}

function getStringRecord(value: unknown, context: string): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = asTable(value, context);
  for (const [key, item] of Object.entries(record)) {
    if (typeof item !== "string") {
      throw new Error(`${context}.${key} must be a string`);
    }
  }
  return record as Record<string, string>;
}

function getModelApis(value: unknown, context: string): Readonly<Record<string, WireApi>> | undefined {
  const record = getStringRecord(value, context);
  if (record === undefined) return undefined;
  for (const [model, api] of Object.entries(record)) {
    if (!isWireApi(api)) throw new Error(`${context}.${model} must be one of ${WIRE_APIS.join(", ")}`);
  }
  return record as Readonly<Record<string, WireApi>>;
}

function getThinkingLevelMap(value: unknown, context: string): Readonly<Partial<Record<XioThinkingLevel, string>>> | undefined {
  const record = getStringRecord(value, context);
  if (record === undefined) {
    return undefined;
  }
  const mapped: Record<string, string> = {};
  for (const [key, wire] of Object.entries(record)) {
    const level = parseThinkingLevel(key);
    if (!level) {
      throw new Error(`${context} keys must be off, low, high, or max`);
    }
    mapped[level] = wire;
  }
  return mapped as Partial<Record<XioThinkingLevel, string>>;
}

function getProviderToolChoice(value: unknown, context: string): XioProviderToolChoice | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "auto" || value === "required" || value === "any") {
    return value;
  }
  throw new Error(`${context} must be auto, required, or any`);
}

function getProviderToolChoiceScope(value: unknown, context: string): XioProviderToolChoiceScope | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "always" || value === "non_simple" || value === "never") {
    return value;
  }
  throw new Error(`${context} must be always, non_simple, or never`);
}

function getThinkingDisplay(value: unknown, context: string): XioThinkingDisplay | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "summarized" || value === "omitted") {
    return value;
  }
  throw new Error(`${context} must be summarized or omitted`);
}

function getRecord(value: unknown, context: string): Readonly<Record<string, unknown>> | undefined {
  return value === undefined ? undefined : asTable(value, context);
}

function getOptionalThinkingLevel(
  table: Record<string, unknown> | undefined,
  key: string,
): XioThinkingLevel | undefined {
  if (!table || !(key in table)) return undefined;
  const value = table[key];
  const level = typeof value === "string" ? parseThinkingLevel(value) : undefined;
  if (!level) {
    throw new Error(`general.${key} must be off, low, high, or max`);
  }
  return level;
}
