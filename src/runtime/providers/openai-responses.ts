import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
  LlmClient,
  LlmCompleteOptions,
  StreamEvent,
  TokenUsage,
} from "../types.ts";
import { openAiReasoningEffort } from "../thinking.ts";
import { emptyTokenUsage, normalizeProviderUsage } from "../usage.ts";
import { fetchWithRetry } from "./fetch-retry.ts";
import { resolveRequestControls } from "./request-controls.ts";
import {
  httpStatusError,
  modelAcceptsImageInput,
  modelConfig,
  providerRequestHeaders,
  readSseEvents,
  toolCallArguments,
  type ProviderClientOptions,
} from "./client.ts";

/**
 * OpenAI Responses API (`POST {base}/responses`), stateless: every request carries
 * the whole conversation and `store: false`, like the chat-completions client.
 */
export function createOpenAiResponsesClient(options: ProviderClientOptions): LlmClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${(options.registration.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "")}/responses`;
  const headers = providerRequestHeaders(options, {
    "content-type": "application/json",
    authorization: `Bearer ${options.apiKey}`,
  });
  const emitThinking = options.registration.thinkingDisplay !== "omitted";

  const post = async (
    request: ChatCompletionRequest,
    stream: boolean,
    signal: AbortSignal | undefined,
    persistent: PersistentReasoningResolved,
  ): Promise<Response> => {
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers,
      body: JSON.stringify(responsesBody(request, stream, options, emitThinking, persistent)),
      signal,
    }, { fetchImpl, ...options.fetchRetryOptions });
    if (!response.ok) throw await httpStatusError(response);
    return response;
  };

  const pollUntilTerminal = async (
    initial: ResponsesResult,
    signal: AbortSignal | undefined,
    pollIntervalMs: number,
  ): Promise<ResponsesResult> => {
    let current = initial;
    while (current.status === "queued" || current.status === "in_progress") {
      if (!current.id) {
        throw new Error(`LLM background response status="${current.status}" missing id for polling`);
      }
      await waitWithSignal(pollIntervalMs, signal);
      const pollUrl = `${url}/${encodeURIComponent(current.id)}`;
      const res = await fetchWithRetry(
        pollUrl,
        { method: "GET", headers, signal },
        { fetchImpl, ...options.fetchRetryOptions },
      );
      if (!res.ok) throw await httpStatusError(res);
      current = await res.json() as ResponsesResult;
    }
    return current;
  };

  async function complete(request: ChatCompletionRequest, completeOptions?: LlmCompleteOptions): Promise<ChatCompletionResponse> {
    const persistent = resolvePersistentReasoning(request, options);
    const response = await post(request, false, completeOptions?.signal, persistent);
    const initial = await response.json() as ResponsesResult;
    const finalJson = persistent.enabled
      ? await pollUntilTerminal(initial, completeOptions?.signal, persistent.pollIntervalMs)
      : initial;
    return fromResponse(finalJson);
  }

  async function* completeStream(
    request: ChatCompletionRequest,
    completeOptions?: LlmCompleteOptions,
  ): AsyncIterable<StreamEvent> {
    const persistent = resolvePersistentReasoning(request, options);
    if (persistent.enabled) {
      const response = await post(request, false, completeOptions?.signal, persistent);
      const initial = await response.json() as ResponsesResult;
      const finalJson = await pollUntilTerminal(initial, completeOptions?.signal, persistent.pollIntervalMs);
      const parsed = fromResponse(finalJson);
      if (emitThinking) {
        const summary = extractReasoningSummary(finalJson);
        if (summary) yield { type: "thinking_delta", text: summary };
      }
      if (parsed.content) yield { type: "text_delta", text: parsed.content };
      if (parsed.toolCalls.length > 0) {
        for (let i = 0; i < parsed.toolCalls.length; i += 1) {
          const call = parsed.toolCalls[i]!;
          yield {
            type: "tool_call_delta",
            index: i,
            id: call.id,
            name: call.name,
            argumentsDelta: JSON.stringify(call.arguments),
          };
        }
        yield { type: "tool_calls_done", toolCalls: [...parsed.toolCalls] };
      }
      const usage = parsed.usage ?? emptyTokenUsage();
      yield { type: "usage", usage };
      yield { type: "done", content: parsed.content, toolCalls: [...parsed.toolCalls], usage, raw: finalJson };
      return;
    }
    const response = await post(request, true, completeOptions?.signal, persistent);
    if (!response.body) throw new Error("LLM stream failed: response body is empty");

    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    let content = "";
    let usage: TokenUsage = emptyTokenUsage();
    let raw: unknown;
    let completed = false;
    for await (const event of readSseEvents(response.body, completeOptions?.signal)) {
      if (event.data.trim() === "[DONE]") {
        break;
      }
      let json: ResponsesStreamEvent;
      try {
        json = JSON.parse(event.data) as ResponsesStreamEvent;
      } catch (error) {
        throw new Error(`LLM stream parse failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      raw = json;
      const index = json.output_index ?? 0;
      if (json.type === "response.output_text.delta" && json.delta) {
        content += json.delta;
        yield { type: "text_delta", text: json.delta };
      } else if (
        (json.type === "response.reasoning_summary_text.delta" || json.type === "response.reasoning_text.delta")
        && json.delta && emitThinking
      ) {
        yield { type: "thinking_delta", text: json.delta };
      } else if (json.type === "response.output_item.added" && json.item?.type === "function_call") {
        calls.set(index, { id: json.item.call_id ?? "", name: json.item.name ?? "", arguments: json.item.arguments ?? "" });
        yield { type: "tool_call_delta", index, id: json.item.call_id, name: json.item.name };
      } else if (json.type === "response.function_call_arguments.delta" && json.delta) {
        const call = calls.get(index) ?? { id: "", name: "", arguments: "" };
        call.arguments += json.delta;
        calls.set(index, call);
        yield { type: "tool_call_delta", index, argumentsDelta: json.delta };
      } else if (json.type === "response.function_call_arguments.done" && typeof json.arguments === "string") {
        const call = calls.get(index);
        if (call) call.arguments = json.arguments;
      } else if (json.type === "response.output_item.done" && json.item?.type === "function_call") {
        const existing = calls.get(index);
        if (existing) {
          if (!existing.id && json.item.call_id) existing.id = json.item.call_id;
          if (!existing.name && json.item.name) existing.name = json.item.name;
          if (!existing.arguments && json.item.arguments) existing.arguments = json.item.arguments;
        } else {
          const itemId = json.item.call_id ?? "";
          const itemName = json.item.name ?? "";
          const itemArgs = json.item.arguments ?? "";
          calls.set(index, { id: itemId, name: itemName, arguments: itemArgs });
          yield { type: "tool_call_delta", index, id: itemId, name: itemName, argumentsDelta: itemArgs };
        }
      } else if (json.type === "response.completed" || json.type === "response.incomplete") {
        completed = true;
        const output = json.response?.output ?? [];
        if (content.length === 0) {
          const fallbackText = output
            .filter((item) => item.type === "message")
            .flatMap((item) => item.content ?? [])
            .filter((part) => part.type === "output_text")
            .map((part) => part.text ?? "")
            .join("");
          if (fallbackText.length > 0) {
            content = fallbackText;
            yield { type: "text_delta", text: fallbackText };
          }
        }
        if (calls.size === 0) {
          output
            .filter((item) => item.type === "function_call")
            .forEach((item, callIdx) => {
              const itemId = item.call_id ?? "";
              const itemName = item.name ?? "";
              const itemArgs = item.arguments ?? "";
              calls.set(callIdx, { id: itemId, name: itemName, arguments: itemArgs });
            });
        }
        usage = normalizeProviderUsage("openai-responses", json.response ?? {});
        yield { type: "usage", usage };
      } else if (json.type === "response.failed" || json.type === "error") {
        throw new Error(`LLM stream failed: ${json.response?.error?.message ?? json.message ?? json.type}`);
      }
    }

    if (!completed) throw new Error("LLM stream failed: Responses stream ended before a terminal response event");

    const toolCalls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({ id: call.id, name: call.name, ...toolCallArguments(call.arguments) }));
    if (toolCalls.length > 0) yield { type: "tool_calls_done", toolCalls };
    yield { type: "done", content, toolCalls, usage, raw };
  }

  return { complete, completeStream };
}

type PersistentReasoningResolved = Readonly<{
  enabled: boolean;
  deadline?: string;
  pollIntervalMs: number;
}>;

function resolvePersistentReasoning(
  request: ChatCompletionRequest,
  options: ProviderClientOptions,
): PersistentReasoningResolved {
  const reqOpt = request.persistentReasoning;
  const cfg = modelConfig(options.registration, request.model);
  if (reqOpt === false) {
    return { enabled: false, pollIntervalMs: 500 };
  }
  if (reqOpt && typeof reqOpt === "object") {
    return {
      enabled: reqOpt.enabled,
      deadline: reqOpt.deadline ?? cfg?.persistentDeadline ?? options.registration.persistentDeadline ?? "24h",
      pollIntervalMs: reqOpt.pollIntervalMs ?? 500,
    };
  }
  const enabled =
    reqOpt === true
    || cfg?.persistentReasoning === true
    || options.registration.persistentReasoning === true;
  return {
    enabled,
    deadline: cfg?.persistentDeadline ?? options.registration.persistentDeadline ?? "24h",
    pollIntervalMs: 500,
  };
}

function responsesBody(
  request: ChatCompletionRequest,
  stream: boolean,
  options: ProviderClientOptions,
  emitThinking: boolean,
  persistent: PersistentReasoningResolved,
): Record<string, unknown> {
  const model = modelConfig(options.registration, request.model);
  const acceptImages = modelAcceptsImageInput(model);
  const controls = resolveRequestControls({ registration: options.registration, modelId: request.model, request });
  const functionTools: Array<Record<string, unknown>> = request.tools?.map((tool) => ({
    type: "function",
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  })) ?? [];
  const tools = persistent.enabled
    ? [...functionTools, { type: "clock" }]
    : (request.tools ? functionTools : undefined);
  const body: Record<string, unknown> = {
    model: request.model,
    input: buildResponsesInput(request.messages, acceptImages),
    tools,
    max_output_tokens: request.maxTokens ?? controls.maxTokens,
    temperature: request.temperature,
    stream: persistent.enabled ? false : stream,
    store: persistent.enabled,
  };
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  if (controls.toolChoiceWire.kind === "openai") body.tool_choice = controls.toolChoiceWire.value;
  if (options.identity?.sessionId && request.promptCache !== false) {
    body.prompt_cache_key = options.identity.sessionId;
  }
  if (persistent.enabled) {
    body.background = true;
    body.reasoning = {
      experimental: {
        persistent: persistent.deadline ? { deadline: persistent.deadline } : {},
      },
      ...(emitThinking ? { summary: "auto" } : {}),
    };
  } else {
    const effort = openAiReasoningEffort(request.thinkingLevel, model);
    if (effort !== undefined) {
      body.reasoning = { effort, ...(emitThinking && effort !== "none" ? { summary: "auto" } : {}) };
    }
  }
  return body;
}

/** Chat history → Responses input items; a tool call and its result are items of their own. */
export function buildResponsesInput(
  messages: readonly ChatMessage[],
  acceptImages = true,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const images = message.images ?? [];
    if (message.role === "tool") {
      if (images.length > 0 && acceptImages) {
        input.push({
          type: "function_call_output",
          call_id: message.toolCallId,
          output: [
            ...(message.content.length > 0 ? [{ type: "input_text", text: message.content }] : []),
            ...images.map((img) => ({
              type: "input_image",
              image_url: `data:${img.mimeType};base64,${img.data}`,
            })),
          ],
        });
      } else {
        const fallbackNote = images.length > 0
          ? `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`
          : message.content;
        input.push({ type: "function_call_output", call_id: message.toolCallId, output: fallbackNote });
      }
      continue;
    }
    if (images.length > 0 && message.role === "user") {
      if (acceptImages) {
        input.push({
          role: "user",
          content: [
            ...(message.content.length > 0 ? [{ type: "input_text", text: message.content }] : []),
            ...images.map((img) => ({
              type: "input_image",
              image_url: `data:${img.mimeType};base64,${img.data}`,
            })),
          ],
        });
      } else {
        input.push({
          role: "user",
          content: `${message.content}${message.content ? "\n" : ""}[image omitted: active model does not support image input]`,
        });
      }
      continue;
    }
    if (message.content.length > 0 || !message.toolCalls?.length) {
      input.push({ role: message.role, content: message.content });
    }
    for (const call of message.toolCalls ?? []) {
      input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
    }
  }
  return input;
}

function fromResponse(json: ResponsesResult): ChatCompletionResponse {
  if (json.status === "failed" || json.status === "cancelled" || json.error) {
    throw new Error(`LLM response failed: ${json.error?.message ?? json.status}`);
  }
  const output = json.output ?? [];
  const content = output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("");
  const toolCalls: ChatToolCall[] = output
    .filter((item) => item.type === "function_call")
    .map((item) => ({ id: item.call_id ?? "", name: item.name ?? "", ...toolCallArguments(item.arguments) }));
  return { content, toolCalls, usage: normalizeProviderUsage("openai-responses", json), raw: json };
}

function extractReasoningSummary(json: ResponsesResult): string {
  return (json.output ?? [])
    .filter((item) => item.type === "reasoning")
    .flatMap((item) => item.summary ?? [])
    .map((part) => part.text ?? "")
    .join("");
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (err?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err !== undefined) reject(err);
      else resolve();
    };
    const onAbort = () => finish(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => finish(), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

type ResponsesOutputItem = {
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  summary?: Array<{ type?: string; text?: string }>;
};

type ResponsesResult = {
  id?: string;
  status?: string;
  output?: ResponsesOutputItem[];
  usage?: unknown;
  error?: { message?: string } | null;
};

type ResponsesStreamEvent = {
  type?: string;
  output_index?: number;
  delta?: string;
  arguments?: string;
  item?: ResponsesOutputItem;
  response?: ResponsesResult;
  message?: string;
};
