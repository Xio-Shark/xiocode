export type ThinkingLevel = "off" | "low" | "high" | "max";

/** Provider thinking transcript visibility (orthogonal to ThinkingLevel effort). */
export type ThinkingDisplay = "summarized" | "omitted";

export type JsonSchema = Readonly<{
  type?: string | readonly string[];
  description?: string;
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
  enum?: readonly unknown[];
  [key: string]: unknown;
}>;

export type ImageAttachment = Readonly<{
  mimeType: string;
  data: string;
  label?: string;
  bytes?: number;
}>;

export type ToolContentPart = Readonly<{
  type: "text";
  text: string;
}>;

export type ToolExecuteResult = Readonly<{
  content: readonly ToolContentPart[];
  images?: readonly ImageAttachment[];
  details?: unknown;
  isError?: boolean;
}>;

export type ToolExecuteContext = Readonly<{
  signal?: AbortSignal;
}>;

export type ToolDefinition = Readonly<{
  name: string;
  label?: string;
  description: string;
  promptSnippet?: string;
  parameters: JsonSchema;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    ctx?: ToolExecuteContext,
  ) => Promise<ToolExecuteResult> | ToolExecuteResult;
}>;

export type ToolInfo = Readonly<{
  name: string;
}>;

export type ModelInfo = Readonly<{
  provider: string;
  id: string;
  name?: string;
  api?: string;
}>;

export type CommandUi = Readonly<{
  notify?: (message: string, level?: string, detail?: string) => unknown;
  setStatus?: (key: string, text: string | undefined) => unknown;
  setWidget?: (key: string, content: readonly string[] | undefined, options?: unknown) => unknown;
}>;

export type CommandHandlerContext = Readonly<{
  ui?: CommandUi;
  model?: ModelInfo;
  modelRegistry?: Readonly<{
    find?: (provider: string, modelId: string) => ModelInfo | undefined;
  }>;
  setModel?: (model: ModelInfo) => Promise<boolean>;
  getThinkingLevel?: () => ThinkingLevel;
  setThinkingLevel?: (level: ThinkingLevel) => void;
  getSystemPrompt?: () => string;
  hasUI?: boolean;
}>;

export type SlashCommandGroup = "common" | "session" | "diagnostics";

export type CommandOptions = Readonly<{
  description?: string;
  group?: SlashCommandGroup;
  weight?: number;
  aliases?: readonly string[];
  aliasFor?: string;
  handler: (args?: unknown, ctx?: CommandHandlerContext) => unknown;
}>;

export type ProviderModelConfig = Readonly<{
  id: string;
  name: string;
  reasoning?: boolean;
  thinkingLevelMap?: Readonly<Partial<Record<ThinkingLevel, string>>>;
  input?: readonly ("text" | "image")[];
  cost?: Readonly<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
  contextWindow?: number;
  maxTokens?: number;
  headers?: Readonly<Record<string, string>>;
  compat?: Readonly<Record<string, unknown>>;
  /** Optional provider-native async persistent reasoning mode. */
  persistentReasoning?: boolean;
  persistentDeadline?: string;
}>;

/** Configured tool_choice vocabulary (config.toml / provider registration). */
export type ProviderToolChoice = "auto" | "required" | "any";

/** When to attach tool_choice to a request. */
export type ProviderToolChoiceScope = "always" | "non_simple" | "never";

export type ProviderRegistration = Readonly<{
  name: string;
  api: string;
  baseUrl?: string;
  apiKey?: string;
  authHeader?: boolean;
  /** When `omitted`, UI does not receive thinking text deltas (wire may still enable thinking). */
  thinkingDisplay?: ThinkingDisplay;
  /** Optional wire tool_choice; omitted when unsupported by the client API. */
  toolChoice?: ProviderToolChoice;
  /** Gate for toolChoice attachment. Default treat as always when toolChoice is set. */
  toolChoiceScope?: ProviderToolChoiceScope;
  /**
   * Header that carries the conversation id on every request (OpenCode Go:
   * `x-opencode-session`). Unset or empty: no session header is sent.
   */
  sessionHeader?: string;
  /** Per-model request format overriding `api` (model id → wire API, see providers/wire-api.ts). */
  modelApis?: Readonly<Record<string, string>>;
  /** Default provider-native persistent reasoning opt-in and deadline. */
  persistentReasoning?: boolean;
  persistentDeadline?: string;
  models: readonly ProviderModelConfig[];
}>;

export type ToolCallEvent = Readonly<{
  toolName: string;
  input: unknown;
}>;

export type TokenUsage = Readonly<{
  inputTokens: number | null;
  outputTokens: number | null;
  cacheTokens: number | null;
  cacheCreationTokens?: number | null;
  cacheReadTokens?: number | null;
  reasoningTokens: number | null;
}>;

export type ContextCompactionMode = "manual" | "automatic";

export type ContextCompactionUiEvent =
  | Readonly<{ stage: "start"; mode: ContextCompactionMode; before: number }>
  | Readonly<{
    stage: "success";
    mode: ContextCompactionMode;
    before: number;
    after: number;
    usage: TokenUsage;
  }>
  | Readonly<{
    stage: "skip";
    mode: ContextCompactionMode;
    before: number;
    after: number;
    usage: TokenUsage;
  }>
  | Readonly<{ stage: "failure"; mode: ContextCompactionMode; before: number; error: string }>;

export type ProviderResponseEvent = Readonly<{
  providerApi: string;
  model: string;
  usage: TokenUsage;
}>;

export type UserBashEvent = Readonly<{
  command: string;
}>;

export type SessionStartPayload = Readonly<{
  provider?: string;
  model?: string;
  provenance?: Readonly<{
    schema_version: "xio-run-provenance.v1";
    workspace_root: string;
    main_root: string;
    base_commit: string;
    branch: string | null;
    dirty: boolean;
    dirty_summary_sha: string;
    xiocode_revision: string | null;
    created_at: string;
  }>;
}>;

/**
 * Agent-loop → trajectory / sinks: end-of-user-turn contract.
 * turnIndex is **1-based** per session user prompt (prior user messages + 1).
 * message is a summary only (no secret dumps / full workspace bodies).
 */
export type TurnEndToolResultSummary = Readonly<{
  toolCallId?: string;
  toolName: string;
  content: string;
  isError: boolean;
}>;

export type TurnEndOutcome = "success" | "cancelled" | "error";

export type TurnEndPayload = Readonly<{
  turnIndex: number;
  prompt: string | null;
  message: Readonly<{ content: string }> | null;
  toolResults: readonly TurnEndToolResultSummary[];
  outcome: TurnEndOutcome;
  error_class?: string;
}>;

export type ExtensionEventMap = {
  session_start: SessionStartPayload;
  session_end: unknown;
  before_agent_start: unknown;
  before_provider_request: unknown;
  provider_response: ProviderResponseEvent;
  turn_start: unknown;
  turn_end: TurnEndPayload;
  tool_call: ToolCallEvent | Record<string, unknown>;
  tool_result: unknown;
  user_bash: UserBashEvent;
  context_compaction: ContextCompactionUiEvent;
  agent_end: unknown;
  agent_start: unknown;
};

export type ExtensionEventName = keyof ExtensionEventMap;

export type ExtensionHandler<T = unknown, R = unknown> = (
  payload: T,
  ctx?: CommandHandlerContext,
) => R | Promise<R | undefined> | undefined;

export type XioExtensionAPI = {
  on: <E extends ExtensionEventName | string>(event: E, handler: ExtensionHandler) => void;
  registerTool: (tool: ToolDefinition) => void;
  registerCommand: (name: string, options: CommandOptions) => void;
  registerProvider: (name: string, config: ProviderRegistration) => void;
  getActiveTools: () => readonly string[];
  getAllTools: () => readonly ToolInfo[];
  setActiveTools: (toolNames: readonly string[]) => void;
  setModel: (model: ModelInfo) => Promise<boolean>;
  getThinkingLevel: () => ThinkingLevel;
  setThinkingLevel: (level: ThinkingLevel) => void;
  readonly model: ModelInfo | undefined;
  /**
   * Optional RuntimeEvent.v1 bus for this session/run.
   * Extensions (e.g. evolve trajectory) may subscribe as product sinks.
   */
  getRuntimeEvents?: () => import("./events/types.ts").RuntimeEventEmitter | undefined;
};

export type ChatRole = "system" | "user" | "assistant" | "tool";

export type ChatToolCall = Readonly<{
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Set when the provider tool-call JSON could not be parsed as an object.
   * Agent loop must fail closed (isError tool_result) and must not execute.
   */
  argumentError?: string;
}>;

export type ChatMessage = Readonly<{
  role: ChatRole;
  content: string;
  images?: readonly ImageAttachment[];
  toolCallId?: string;
  name?: string;
  toolCalls?: readonly ChatToolCall[];
}>;

export type ChatCompletionRequest = Readonly<{
  model: string;
  messages: readonly ChatMessage[];
  tools?: readonly Readonly<{
    type: "function";
    function: Readonly<{
      name: string;
      description: string;
      parameters: JsonSchema;
    }>;
  }>[];
  maxTokens?: number;
  temperature?: number;
  parallelToolCalls?: boolean;
  /** Session thinking effort; providers map/clamp before the wire. */
  thinkingLevel?: ThinkingLevel;
  /** Optional provider-native persistent reasoning request override. */
  persistentReasoning?: boolean | Readonly<{
    enabled: boolean;
    deadline?: string;
    pollIntervalMs?: number;
  }>;
  /**
   * Provider tool_choice preference. Clients map/omit per API compatibility;
   * unsupported values are not guessed on the wire.
   */
  toolChoice?: ProviderToolChoice;
  /** Optional scope hint consumed by request builders when deciding attachment. */
  toolChoiceScope?: ProviderToolChoiceScope;
  /**
   * When true (default for anthropic), attach official cache_control markers
   * on stable system/tool prefix blocks.
   */
  promptCache?: boolean;
}>;

export type ChatCompletionResponse = Readonly<{
  content: string;
  toolCalls: readonly ChatToolCall[];
  usage?: TokenUsage;
  raw?: unknown;
}>;

export type StreamEvent =
  | Readonly<{ type: "text_delta"; text: string }>
  | Readonly<{ type: "thinking_delta"; text: string }>
  | Readonly<{ type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta?: string }>
  | Readonly<{ type: "tool_calls_done"; toolCalls: readonly ChatToolCall[] }>
  | Readonly<{ type: "usage"; usage: TokenUsage }>
  | Readonly<{
    type: "done";
    content: string;
    toolCalls: readonly ChatToolCall[];
    usage: TokenUsage;
    raw?: unknown;
  }>;

export type LlmCompleteOptions = Readonly<{
  signal?: AbortSignal;
}>;

export type LlmClient = Readonly<{
  complete: (request: ChatCompletionRequest, options?: LlmCompleteOptions) => Promise<ChatCompletionResponse>;
  completeStream?: (
    request: ChatCompletionRequest,
    options?: LlmCompleteOptions,
  ) => AsyncIterable<StreamEvent>;
}>;
