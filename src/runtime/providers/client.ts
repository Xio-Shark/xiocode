import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
  LlmClient,
  LlmCompleteOptions,
  ProviderModelConfig,
  ProviderRegistration,
  StreamEvent,
  TokenUsage,
} from "../types.ts";
import { emptyTokenUsage, normalizeProviderUsage } from "../usage.ts";
import {
  anthropicThinkingConfig,
  deepseekThinkingToggle,
  openAiReasoningEffort,
} from "../thinking.ts";
import { resolveRequestControls } from "./request-controls.ts";
import { withProviderGuidance } from "./error-guidance.ts";
import { fetchWithRetry, type FetchRetryOptions } from "./fetch-retry.ts";
import { createOpenAiResponsesClient } from "./openai-responses.ts";
import { resolveModelApi } from "./wire-api.ts";

/** Who is calling: sent on every request so gateways can tell clients and conversations apart. */
export type ClientIdentity = Readonly<{
  /** e.g. `xiocode/1.6.0`; gateways such as OpenCode Go ask for a client-specific agent string. */
  userAgent?: string;
  /** Stable id of the conversation; sent in the registration's `sessionHeader`. */
  sessionId?: string;
}>;

export type ProviderClientOptions = Readonly<{
  registration: ProviderRegistration;
  apiKey: string;
  fetchImpl?: typeof fetch;
  fetchRetryOptions?: FetchRetryOptions;
  identity?: ClientIdentity;
}>;

/**
 * Request headers in increasing precedence: wire defaults, our user agent, the
 * provider's configured static headers, then the conversation id — a static
 * header with the session header's name must not pin every session to one id.
 */
export function providerRequestHeaders(
  options: ProviderClientOptions,
  wire: Readonly<Record<string, string>>,
): Record<string, string> {
  const sessionHeader = options.registration.sessionHeader;
  const sessionId = options.identity?.sessionId;
  return {
    ...wire,
    ...(options.identity?.userAgent ? { "user-agent": options.identity.userAgent } : {}),
    ...options.registration.models[0]?.headers,
    ...(sessionHeader && sessionId ? { [sessionHeader]: sessionId } : {}),
  };
}

/**
 * One client per provider that picks the request format per model
 * (`resolveModelApi`), so a gateway serving models on different APIs works
 * through a single `[providers.*]` entry.
 */
export function createLlmClient(options: ProviderClientOptions): LlmClient {
  const byApi = new Map<string, LlmClient>();
  const forModel = (modelId: string): LlmClient => {
    const api = resolveModelApi(options.registration, modelId);
    let client = byApi.get(api);
    if (!client) {
      client = createWireClient(api, options);
      byApi.set(api, client);
    }
    return client;
  };
  return {
    complete: (request, completeOptions) => forModel(request.model).complete(request, completeOptions),
    completeStream: (request, completeOptions) => forModel(request.model).completeStream!(request, completeOptions),
  };
}

function createWireClient(api: string, options: ProviderClientOptions): LlmClient {
  if (api === "anthropic-messages") return createAnthropicClient(options);
  if (api === "openai-responses") return createOpenAiResponsesClient(options);
  return createOpenAiCompatibleClient(options);
}

/** `{base}/v1/messages`, unless the base already ends in `/v1` (OpenCode, other gateways). */
function anthropicMessagesUrl(baseUrl: string): string {
  return /\/v1$/.test(baseUrl) ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
}

function createOpenAiCompatibleClient(options: ProviderClientOptions): LlmClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.registration.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const headers = providerRequestHeaders(options, {
    "content-type": "application/json",
    authorization: `Bearer ${options.apiKey}`,
  });

  async function complete(
    request: ChatCompletionRequest,
    completeOptions?: LlmCompleteOptions,
  ): Promise<ChatCompletionResponse> {
    const response = await fetchWithRetry(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(openAiBody(
        request,
        false,
        modelConfig(options.registration, request.model),
        options.registration,
      )),
      signal: completeOptions?.signal,
    }, { fetchImpl, ...options.fetchRetryOptions });
    if (!response.ok) {
      throw await httpStatusError(response);
    }
    const json = await response.json() as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    const message = json.choices?.[0]?.message;
    const toolCalls: ChatToolCall[] = (message?.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function?.name ?? "",
      ...toolCallArguments(call.function?.arguments),
    }));
    return {
      content: message?.content ?? "",
      toolCalls,
      usage: normalizeProviderUsage("openai-completions", json),
      raw: json,
    };
  }

  async function* completeStream(
    request: ChatCompletionRequest,
    completeOptions?: LlmCompleteOptions,
  ): AsyncIterable<StreamEvent> {
    const response = await fetchWithRetry(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(openAiBody(
        request,
        true,
        modelConfig(options.registration, request.model),
        options.registration,
      )),
      signal: completeOptions?.signal,
    }, { fetchImpl, ...options.fetchRetryOptions });
    if (!response.ok) {
      throw await httpStatusError(response);
    }
    if (!response.body) {
      throw new Error("LLM stream failed: response body is empty");
    }

    const toolBuffers = new Map<number, { id: string; name: string; arguments: string }>();
    let content = "";
    let usage: TokenUsage = emptyTokenUsage();
    let raw: unknown;
    const emitThinking = options.registration.thinkingDisplay !== "omitted";

    for await (const data of readSseDataLines(response.body, completeOptions?.signal)) {
      if (data === "[DONE]") {
        break;
      }
      let json: OpenAiStreamChunk;
      try {
        json = JSON.parse(data) as OpenAiStreamChunk;
      } catch (error) {
        throw new Error(`LLM stream parse failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      raw = json;
      const choice = json.choices?.[0];
      const delta = choice?.delta;
      const reasoning = openAiReasoningText(delta);
      if (emitThinking && reasoning) {
        yield { type: "thinking_delta", text: reasoning };
      }
      if (typeof delta?.content === "string" && delta.content.length > 0) {
        content += delta.content;
        yield { type: "text_delta", text: delta.content };
      }
      for (const toolDelta of delta?.tool_calls ?? []) {
        const index = toolDelta.index ?? 0;
        const current = toolBuffers.get(index) ?? { id: "", name: "", arguments: "" };
        if (toolDelta.id) {
          current.id = toolDelta.id;
        }
        if (toolDelta.function?.name) {
          current.name = toolDelta.function.name;
        }
        if (toolDelta.function?.arguments) {
          current.arguments += toolDelta.function.arguments;
        }
        toolBuffers.set(index, current);
        yield {
          type: "tool_call_delta",
          index,
          id: toolDelta.id,
          name: toolDelta.function?.name,
          argumentsDelta: toolDelta.function?.arguments,
        };
      }
      if (json.usage) {
        usage = normalizeProviderUsage("openai-completions", json) ?? emptyTokenUsage();
        yield { type: "usage", usage };
      }
    }

    const toolCalls = [...toolBuffers.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => ({
        id: value.id,
        name: value.name,
        ...toolCallArguments(value.arguments),
      }));
    if (toolCalls.length > 0) {
      yield { type: "tool_calls_done", toolCalls };
    }
    yield { type: "done", content, toolCalls, usage, raw };
  }

  return { complete, completeStream };
}

function openAiBody(
  request: ChatCompletionRequest,
  stream: boolean,
  model: ProviderModelConfig | undefined,
  registration?: ProviderRegistration,
): Record<string, unknown> {
  const controls = resolveRequestControls({
    registration,
    modelId: request.model,
    request,
  });
  const maxTokens = request.maxTokens ?? controls.maxTokens;
  const body: Record<string, unknown> = {
    model: request.model,
    messages: buildOpenAiMessages(request.messages, modelAcceptsImageInput(model)),
    tools: request.tools,
    max_tokens: maxTokens,
    temperature: request.temperature,
    stream,
  };
  if (request.parallelToolCalls !== undefined) {
    body.parallel_tool_calls = request.parallelToolCalls;
  }
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  if (controls.toolChoiceWire.kind === "openai") {
    body.tool_choice = controls.toolChoiceWire.value;
  }
  const effort = openAiReasoningEffort(request.thinkingLevel, model);
  if (effort !== undefined) {
    body.reasoning_effort = effort;
  }
  // DeepSeek V4: thinking toggle + effort (see api-docs.deepseek.com/guides/thinking_mode)
  const thinking = deepseekThinkingToggle(request.thinkingLevel, model);
  if (thinking) {
    body.thinking = thinking;
  }
  return body;
}

function createAnthropicClient(options: ProviderClientOptions): LlmClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.registration.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const headers = providerRequestHeaders(options, {
    "content-type": "application/json",
    "x-api-key": options.apiKey,
    "anthropic-version": "2023-06-01",
  });

  async function complete(
    request: ChatCompletionRequest,
    completeOptions?: LlmCompleteOptions,
  ): Promise<ChatCompletionResponse> {
    return completeAnthropic(request, {
      baseUrl,
      headers,
      fetchImpl,
      signal: completeOptions?.signal,
      stream: false,
      model: modelConfig(options.registration, request.model),
      thinkingDisplay: options.registration.thinkingDisplay,
      registration: options.registration,
      fetchRetryOptions: options.fetchRetryOptions,
    });
  }

  async function* completeStream(
    request: ChatCompletionRequest,
    completeOptions?: LlmCompleteOptions,
  ): AsyncIterable<StreamEvent> {
    const response = await fetchWithRetry(anthropicMessagesUrl(baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(anthropicBody(
        request,
        true,
        modelConfig(options.registration, request.model),
        options.registration.thinkingDisplay,
        options.registration,
      )),
      signal: completeOptions?.signal,
    }, { fetchImpl, ...options.fetchRetryOptions });
    if (!response.ok) {
      throw await httpStatusError(response);
    }
    if (!response.body) {
      throw new Error("LLM stream failed: response body is empty");
    }

    const toolBuffers = new Map<number, { id: string; name: string; inputJson: string }>();
    let content = "";
    let usage: TokenUsage = emptyTokenUsage();
    let raw: unknown;
    const emitThinking = options.registration.thinkingDisplay !== "omitted";

    for await (const event of readSseEvents(response.body, completeOptions?.signal)) {
      let json: AnthropicStreamEvent;
      try {
        json = JSON.parse(event.data) as AnthropicStreamEvent;
      } catch (error) {
        throw new Error(`LLM stream parse failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      raw = json;
      if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
        const index = json.index ?? 0;
        toolBuffers.set(index, {
          id: json.content_block.id ?? "",
          name: json.content_block.name ?? "",
          inputJson: "",
        });
        yield {
          type: "tool_call_delta",
          index,
          id: json.content_block.id,
          name: json.content_block.name,
        };
      } else if (json.type === "content_block_start" && json.content_block?.type === "thinking") {
        const seed = json.content_block.thinking;
        if (emitThinking && typeof seed === "string" && seed.length > 0) {
          yield { type: "thinking_delta", text: seed };
        }
      } else if (json.type === "content_block_delta") {
        const index = json.index ?? 0;
        if (json.delta?.type === "text_delta" && typeof json.delta.text === "string") {
          content += json.delta.text;
          yield { type: "text_delta", text: json.delta.text };
        } else if (json.delta?.type === "thinking_delta") {
          const thinkingText = typeof json.delta.thinking === "string"
            ? json.delta.thinking
            : typeof json.delta.text === "string"
              ? json.delta.text
              : undefined;
          if (emitThinking && thinkingText && thinkingText.length > 0) {
            yield { type: "thinking_delta", text: thinkingText };
          }
        } else if (json.delta?.type === "input_json_delta" && typeof json.delta.partial_json === "string") {
          const current = toolBuffers.get(index) ?? { id: "", name: "", inputJson: "" };
          current.inputJson += json.delta.partial_json;
          toolBuffers.set(index, current);
          yield {
            type: "tool_call_delta",
            index,
            argumentsDelta: json.delta.partial_json,
          };
        }
      } else if (json.type === "message_delta" && json.usage) {
        usage = normalizeProviderUsage("anthropic-messages", { usage: json.usage }) ?? emptyTokenUsage();
        yield { type: "usage", usage };
      } else if (json.type === "message_start" && json.message?.usage) {
        usage = normalizeProviderUsage("anthropic-messages", { usage: json.message.usage }) ?? emptyTokenUsage();
        yield { type: "usage", usage };
      }
    }

    const toolCalls = [...toolBuffers.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => ({
        id: value.id,
        name: value.name,
        ...toolCallArguments(value.inputJson || "{}"),
      }));
    if (toolCalls.length > 0) {
      yield { type: "tool_calls_done", toolCalls };
    }
    yield { type: "done", content, toolCalls, usage, raw };
  }

  return { complete, completeStream };
}

async function completeAnthropic(
  request: ChatCompletionRequest,
  options: Readonly<{
    baseUrl: string;
    headers: Record<string, string>;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    stream: boolean;
    model?: ProviderModelConfig;
    thinkingDisplay?: ProviderRegistration["thinkingDisplay"];
    registration?: ProviderRegistration;
    fetchRetryOptions?: FetchRetryOptions;
  }>,
): Promise<ChatCompletionResponse> {
  const response = await fetchWithRetry(anthropicMessagesUrl(options.baseUrl), {
    method: "POST",
    headers: options.headers,
    body: JSON.stringify(anthropicBody(
      request,
      false,
      options.model,
      options.thinkingDisplay,
      options.registration,
    )),
    signal: options.signal,
  }, { fetchImpl: options.fetchImpl, ...options.fetchRetryOptions });
  if (!response.ok) {
    throw await httpStatusError(response);
  }
  return fromAnthropicResponse(await response.json() as AnthropicResponse);
}

function anthropicBody(
  request: ChatCompletionRequest,
  stream: boolean,
  model: ProviderModelConfig | undefined,
  thinkingDisplay?: ProviderRegistration["thinkingDisplay"],
  registration?: ProviderRegistration,
): Record<string, unknown> {
  const controls = resolveRequestControls({
    registration: registration ?? (model
      ? { name: "", api: "anthropic-messages", models: [model] }
      : undefined),
    modelId: request.model,
    request,
  });
  const { stable, dynamic } = splitSystemMessages(request.messages);
  const system = buildAnthropicSystem(stable, dynamic, controls.promptCache);
  const tools = request.tools?.map((tool, index, list) => {
    const entry: Record<string, unknown> = {
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    };
    // Official Anthropic cache breakpoint on the last tool schema when caching enabled.
    if (controls.promptCache && index === list.length - 1) {
      entry.cache_control = { type: "ephemeral" };
    }
    return entry;
  });
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? controls.maxTokens ?? 8192,
    system,
    messages: buildAnthropicMessages(
      request.messages,
      controls.promptCache,
      modelAcceptsImageInput(model),
    ),
    tools,
    stream,
  };
  if (controls.toolChoiceWire.kind === "anthropic") {
    body.tool_choice = controls.toolChoiceWire.value;
  }
  const thinking = anthropicThinkingConfig(request.thinkingLevel, model, thinkingDisplay);
  if (thinking) {
    body.thinking = thinking;
  }
  return body;
}

/**
 * Leading system messages form the cacheable prefix; system messages that appear
 * after history (e.g. turn_start inject) are dynamic tail and must not own the
 * cache_control breakpoint (design D4: last *stable* system block).
 */
function splitSystemMessages(messages: readonly ChatMessage[]): Readonly<{
  stable: readonly string[];
  dynamic: readonly string[];
}> {
  const stable: string[] = [];
  const dynamic: string[] = [];
  let seenNonSystem = false;
  for (const message of messages) {
    if (message.role === "system") {
      const text = message.content.trim();
      if (text.length === 0) continue;
      if (seenNonSystem) dynamic.push(text);
      else stable.push(text);
      continue;
    }
    seenNonSystem = true;
  }
  return { stable, dynamic };
}

function buildAnthropicSystem(
  stable: readonly string[],
  dynamic: readonly string[],
  promptCache: boolean,
): string | Array<Record<string, unknown>> | undefined {
  const all = [...stable, ...dynamic];
  if (all.length === 0) return undefined;
  // Keep a single stable text when not caching; structured blocks only when cache markers apply.
  if (!promptCache) {
    const joined = all.join("\n\n");
    return joined.length > 0 ? joined : undefined;
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (let index = 0; index < stable.length; index += 1) {
    const block: Record<string, unknown> = { type: "text", text: stable[index] };
    // Breakpoint on last stable block so dynamic injects do not invalidate prefix cache.
    if (index === stable.length - 1) {
      block.cache_control = { type: "ephemeral" };
    }
    blocks.push(block);
  }
  for (const text of dynamic) {
    blocks.push({ type: "text", text });
  }
  return blocks.length > 0 ? blocks : undefined;
}

export function modelConfig(
  registration: ProviderRegistration,
  modelId: string,
): ProviderModelConfig | undefined {
  return registration.models.find((model) => model.id === modelId);
}

export function modelAcceptsImageInput(model: ProviderModelConfig | undefined): boolean {
  if (!model?.input || model.input.length === 0) return true;
  return model.input.includes("image");
}

function buildAnthropicMessages(
  messages: readonly ChatMessage[],
  promptCache: boolean,
  acceptImages = true,
): Array<Record<string, unknown>> {
  const nonSystem = messages.filter((message) => message.role !== "system");
  if (nonSystem.length === 0) return [];
  // When prompt caching is enabled, place a sliding cache breakpoint on the
  // second-to-last message (end of prior turn) so that all accumulated history
  // up to that point is kept in cache across subsequent turns.
  const breakpointIndex = promptCache && nonSystem.length >= 2
    ? nonSystem.length - 2
    : -1;

  // The Messages API wants every tool_result of one assistant turn in the single
  // next message. One user message per result is rejected by compatible
  // endpoints that do not merge consecutive user messages (DeepSeek), as soon
  // as the model calls two tools in one turn.
  const out: Array<Record<string, unknown>> = [];
  nonSystem.forEach((message, index) => {
    const converted = toAnthropicMessage(message, index === breakpointIndex, acceptImages);
    const previous = out[out.length - 1];
    if (message.role === "tool" && index > 0 && nonSystem[index - 1]?.role === "tool" && previous) {
      (previous.content as unknown[]).push(...(converted.content as unknown[]));
    } else {
      out.push(converted);
    }
  });
  return out;
}

function toAnthropicMessage(
  message: ChatMessage,
  withBreakpoint = false,
  acceptImages = true,
): Record<string, unknown> {
  const cacheControl = withBreakpoint ? { type: "ephemeral" } : undefined;
  const images = message.images ?? [];
  if (message.role === "tool") {
    const contentBlocks: Array<Record<string, unknown>> = [];
    if (message.content.length > 0 || images.length === 0) {
      contentBlocks.push({
        type: "text",
        text: images.length > 0 && !acceptImages
          ? `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`
          : message.content,
      });
    }
    if (acceptImages) {
      for (const img of images) {
        contentBlocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.data },
        });
      }
    }
    const resultBlock: Record<string, unknown> = {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      content: contentBlocks.length === 1 && contentBlocks[0]?.type === "text"
        ? String(contentBlocks[0].text ?? "")
        : contentBlocks,
      ...(cacheControl ? { cache_control: cacheControl } : {}),
    };
    return {
      role: "user",
      content: [resultBlock],
    };
  }
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    const blocks: Array<Record<string, unknown>> = [
      ...(message.content ? [{ type: "text", text: message.content }] : []),
      ...message.toolCalls.map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: call.arguments,
      })),
    ];
    if (cacheControl && blocks.length > 0) {
      blocks[blocks.length - 1] = {
        ...blocks[blocks.length - 1]!,
        cache_control: cacheControl,
      };
    }
    return {
      role: "assistant",
      content: blocks,
    };
  }
  if (message.role === "user" && images.length > 0) {
    if (!acceptImages) {
      const text = `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`;
      return cacheControl
        ? { role: "user", content: [{ type: "text", text, cache_control: cacheControl }] }
        : { role: "user", content: text };
    }
    const blocks: Array<Record<string, unknown>> = [
      ...(message.content.length > 0 ? [{ type: "text", text: message.content }] : []),
      ...images.map((img) => ({
        type: "image",
        source: { type: "base64", media_type: img.mimeType, data: img.data },
      })),
    ];
    if (cacheControl && blocks.length > 0) {
      blocks[blocks.length - 1] = { ...blocks[blocks.length - 1]!, cache_control: cacheControl };
    }
    return { role: "user", content: blocks };
  }
  if (cacheControl) {
    return {
      role: message.role === "assistant" ? "assistant" : "user",
      content: [{ type: "text", text: message.content, cache_control: cacheControl }],
    };
  }
  return { role: message.role === "assistant" ? "assistant" : "user", content: message.content };
}

function fromAnthropicResponse(json: AnthropicResponse): ChatCompletionResponse {
  const content = json.content ?? [];
  const toolCalls: ChatToolCall[] = content.filter((part) => part.type === "tool_use").map((part) => ({
    id: part.id ?? "",
    name: part.name ?? "",
    arguments: part.input ?? {},
  }));
  return {
    content: content.filter((part) => part.type === "text").map((part) => part.text ?? "").join(""),
    toolCalls,
    usage: normalizeProviderUsage("anthropic-messages", json),
    raw: json,
  };
}

type AnthropicResponse = {
  content?: Array<{
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  }>;
  usage?: unknown;
};

type OpenAiStreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: unknown;
};

type AnthropicStreamEvent = {
  type?: string;
  index?: number;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
  };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    thinking?: string;
  };
  usage?: unknown;
  message?: {
    usage?: unknown;
  };
};

function openAiReasoningText(
  delta: Readonly<{ reasoning_content?: string | null; reasoning?: string | null }> | undefined,
): string | undefined {
  if (!delta) return undefined;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    return delta.reasoning_content;
  }
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) {
    return delta.reasoning;
  }
  return undefined;
}

function buildOpenAiMessages(
  messages: readonly ChatMessage[],
  acceptImages = true,
): Array<Record<string, unknown>> {
  if (messages.length === 0) return [];
  // For DeepSeek and OpenAI-compatible providers, consolidate consecutive leading system messages
  // into a single canonical system prompt at index 0. This ensures maximum KV cache / prefix-cache
  // reuse and prevents multi-system message fragmentation.
  let leadingSystemCount = 0;
  const leadingTexts: string[] = [];
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]!.role === "system") {
    const text = messages[leadingSystemCount]!.content.trim();
    if (text.length > 0) {
      leadingTexts.push(text);
    }
    leadingSystemCount += 1;
  }

  const result: Array<Record<string, unknown>> = [];
  if (leadingTexts.length > 0) {
    result.push({
      role: "system",
      content: leadingTexts.join("\n\n"),
    });
  }

  for (let i = leadingSystemCount; i < messages.length; i += 1) {
    result.push(...toOpenAiMessages(messages[i]!, acceptImages));
  }
  return result;
}

function toOpenAiMessages(message: ChatMessage, acceptImages = true): Array<Record<string, unknown>> {
  const images = message.images ?? [];
  if (message.role === "tool") {
    if (images.length > 0 && !acceptImages) {
      return [{
        role: "tool",
        tool_call_id: message.toolCallId,
        content: `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`,
      }];
    }
    const items: Array<Record<string, unknown>> = [{
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    }];
    if (images.length > 0 && acceptImages) {
      items.push({
        role: "user",
        content: [
          { type: "text", text: `[attached image from ${message.name ?? "tool"} (${message.toolCallId ?? "call"})]` },
          ...images.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      });
    }
    return items;
  }
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return [{
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      })),
    }];
  }
  if (message.role === "user" && images.length > 0) {
    if (!acceptImages) {
      return [{
        role: "user",
        content: `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`,
      }];
    }
    return [{
      role: "user",
      content: [
        ...(message.content.length > 0 ? [{ type: "text", text: message.content }] : []),
        ...images.map((img) => ({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.data}` },
        })),
      ],
    }];
  }
  return [{
    role: message.role,
    content: message.content,
  }];
}

export function toolCallArguments(value: string | undefined): Pick<ChatToolCall, "arguments" | "argumentError"> {
  const parsed = parseArguments(value);
  if (parsed.ok) {
    return { arguments: parsed.value };
  }
  return { arguments: {}, argumentError: parsed.error };
}

/**
 * Parse provider tool-call JSON. Empty/missing becomes `{}` (valid no-arg call).
 * Malformed JSON or non-object values fail closed — callers must not execute.
 */
function parseArguments(value: string | undefined):
  | Readonly<{ ok: true; value: Record<string, unknown> }>
  | Readonly<{ ok: false; error: string }> {
  if (!value || value.trim().length === 0) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
    const kind = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
    return { ok: false, error: `tool arguments must be a JSON object, got ${kind}` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invalid tool arguments JSON: ${detail}` };
  }
}

async function* readSseDataLines(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  for await (const event of readSseEvents(body, signal)) {
    if (event.data.length > 0) {
      yield event.data;
    }
  }
}

export async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        const parsed = parseSseBlock(part);
        if (parsed) {
          yield parsed;
        }
      }
    }
    if (buffer.trim().length > 0) {
      const parsed = parseSseBlock(buffer);
      if (parsed) {
        yield parsed;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseBlock(block: string): { event?: string; data: string } | undefined {
  const lines = block.split(/\r?\n/);
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) {
    return undefined;
  }
  return { event, data: dataLines.join("\n") };
}

/** Status-only failure — response bodies can echo API keys. */
export async function httpStatusError(response: Response): Promise<Error> {
  await response.text().catch(() => undefined);
  return new Error(withProviderGuidance(
    `LLM request failed (${response.status})`,
    { status: response.status },
  ));
}

export function resolveApiKey(registration: ProviderRegistration, env: NodeJS.ProcessEnv = process.env): string {
  const raw = registration.apiKey ?? "";
  if (raw.startsWith("$")) {
    const envName = raw.slice(1);
    const value = env[envName];
    if (!value) {
      // Env names are case-sensitive; a case-only mismatch between the
      // config's api_key_env and the shell export is otherwise invisible.
      const nearMiss = Object.keys(env).find(
        (name) => name !== envName && name.toUpperCase() === envName.toUpperCase() && env[name],
      );
      const detail = nearMiss ? ` — env has ${nearMiss}, which differs only by case` : "";
      throw new Error(withProviderGuidance(`missing API key env: ${envName}${detail}`));
    }
    return value;
  }
  if (raw.length > 0) {
    return raw;
  }
  throw new Error(withProviderGuidance(`provider ${registration.name} has no apiKey configured`));
}

export type { ChatCompletionRequest, ChatCompletionResponse };
