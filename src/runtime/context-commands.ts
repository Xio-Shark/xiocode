import { estimateMessagesTokens, estimateTextTokens } from "./providers/token-estimate.ts";

import type { ChatMessage, CommandOptions, ContextCompactionMode, ToolDefinition } from "./types.ts";

type ExtensionHostLike = Readonly<{
  registerCommand: (name: string, options: CommandOptions) => void;
  getSystemPrompt?: () => string;
  listTools?: () => readonly ToolDefinition[];
}>;

export type RegisterContextCommandsOptions = Readonly<{
  host: ExtensionHostLike;
  compact: (mode: ContextCompactionMode, focus?: string) => Promise<unknown>;
  getMessages?: () => readonly ChatMessage[];
  getModelId?: () => string;
  getContextWindow?: () => number | undefined;
  getTokenBudget?: () => number | undefined;
  getMaxMessages?: () => number | undefined;
  getGoalSummary?: () => string | undefined;
}>;

export function formatContextBreakdown(input: Readonly<{
  modelId: string;
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  messages: readonly ChatMessage[];
  contextWindow?: number;
  tokenBudget?: number;
  maxMessages?: number;
  goalSummary?: string;
}>): string {
  const systemTokens = estimateTextTokens(input.systemPrompt);
  const toolsJson = JSON.stringify(
    input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  );
  const toolsTokens = estimateTextTokens(toolsJson);

  let userTokens = 0;
  let assistantTokens = 0;
  let toolResultTokens = 0;
  let otherSystemTokens = 0;
  let imageCount = 0;
  for (const msg of input.messages) {
    const tokens = estimateMessagesTokens([msg]);
    imageCount += msg.images?.length ?? 0;
    if (msg.role === "user") userTokens += tokens;
    else if (msg.role === "assistant") assistantTokens += tokens;
    else if (msg.role === "tool") toolResultTokens += tokens;
    else otherSystemTokens += tokens;
  }

  const historyTokens = userTokens + assistantTokens + toolResultTokens + otherSystemTokens;
  const goalTokens = input.goalSummary ? estimateTextTokens(input.goalSummary) : 0;
  const totalTokens = systemTokens + toolsTokens + historyTokens;

  const ctxWin = input.contextWindow;
  const pct = ctxWin && ctxWin > 0 ? ` (${((totalTokens / ctxWin) * 100).toFixed(1)}% of ${ctxWin.toLocaleString()} window)` : "";
  const hasAgentsMd = input.systemPrompt.includes("[agents_md]");
  const hasSkills = input.systemPrompt.includes("Available skills") || input.systemPrompt.includes("<skills");
  const hasGoalAddendum = input.systemPrompt.includes("<persistent_mode_instructions>");

  const lines = [
    `Context Breakdown (model: ${input.modelId}, estimated ~${totalTokens.toLocaleString()} tokens${pct}):`,
    `  System prompt      ~${systemTokens.toLocaleString()} tok  (agents_md=${hasAgentsMd ? "yes" : "no"}, skills=${hasSkills ? "yes" : "no"}, goal=${hasGoalAddendum ? "yes" : "no"})`,
    `  Tool schemas (${input.tools.length.toString().padStart(2)})  ~${toolsTokens.toLocaleString()} tok`,
    `  History (${input.messages.length} msgs)    ~${historyTokens.toLocaleString()} tok  (user ~${userTokens}, assistant ~${assistantTokens}, tool_result ~${toolResultTokens}${imageCount > 0 ? `, images=${imageCount}` : ""})`,
  ];
  if (input.goalSummary) {
    lines.push(`  Active goal        ~${goalTokens.toLocaleString()} tok  (${input.goalSummary})`);
  }
  if (input.tokenBudget || input.maxMessages) {
    lines.push(
      `  Compaction limits: messages=${input.messages.length}/${input.maxMessages ?? "∞"}${input.tokenBudget ? `, token_budget=${input.tokenBudget.toLocaleString()}` : ""}`,
    );
  }
  return lines.join("\n");
}

export function registerContextCommands(options: RegisterContextCommandsOptions): void {
  options.host.registerCommand("compact", {
    description: "Compact older context into a continuation summary.",
    group: "common",
    weight: 70,
    handler: async (args) => {
      const focus = typeof args === "string" && args.trim().length > 0 ? args.trim() : undefined;
      await options.compact("manual", focus);
      return undefined;
    },
  });

  options.host.registerCommand("context", {
    description: "Inspect estimated token breakdown across system prompt, tools, goal, and history.",
    group: "diagnostics",
    weight: 92,
    handler: async (_args, ctx) => formatContextBreakdown({
      modelId: options.getModelId?.() ?? "unknown",
      systemPrompt: ctx?.getSystemPrompt?.() ?? options.host.getSystemPrompt?.() ?? "",
      tools: options.host.listTools?.() ?? [],
      messages: options.getMessages?.() ?? [],
      contextWindow: options.getContextWindow?.(),
      tokenBudget: options.getTokenBudget?.(),
      maxMessages: options.getMaxMessages?.(),
      goalSummary: options.getGoalSummary?.(),
    }),
  });
}
