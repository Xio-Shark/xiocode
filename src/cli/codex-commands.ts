import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  extractJsonCandidate,
  formatOutputSchemaInstruction,
  loadJsonSchemaFile,
  validateAgainstJsonSchema,
} from "../runtime/json-schema.ts";
import { resolveDefaultModel } from "../runtime/provider-registry.ts";
import { prepareSession, type SessionOptions } from "../runtime/session.ts";
import type { JsonSchema, ModelInfo } from "../runtime/types.ts";
import type { XioRuntimeConfig } from "./config-parser.ts";

export async function readPipedStdin(
  stdin: NodeJS.ReadableStream = process.stdin,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function resolveCliModelOverride(
  config: XioRuntimeConfig,
  baseModel: ModelInfo | undefined,
  rawModel: string | undefined,
  rawProvider: string | undefined,
): ModelInfo | undefined {
  if (!rawModel && !rawProvider) {
    return baseModel;
  }
  const fallback = baseModel ?? resolveDefaultModel(config);
  if (rawModel) {
    const slash = rawModel.indexOf("/");
    if (!rawProvider && slash > 0) {
      const prefix = rawModel.slice(0, slash);
      const rest = rawModel.slice(slash + 1);
      if (rest && config.providers[prefix]) {
        return { provider: prefix, id: rest, name: rest };
      }
    }
    const provider = rawProvider ?? fallback.provider;
    return { provider, id: rawModel, name: rawModel };
  }
  const provider = rawProvider!;
  const id = config.providers[provider]?.model ?? fallback.id;
  return { provider, id, name: id };
}

export async function writeOutputLastMessageFile(
  cwd: string,
  targetPath: string,
  text: string,
): Promise<string> {
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(cwd, targetPath);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, text, "utf8");
  return abs;
}

export async function runSessionWithCodexOptions(
  sessionOptions: SessionOptions,
  extras: Readonly<{
    cwd: string;
    outputSchemaPath?: string;
    outputLastMessagePath?: string;
  }>,
): Promise<number> {
  const schema: JsonSchema | undefined = extras.outputSchemaPath
    ? await loadJsonSchemaFile(extras.cwd, extras.outputSchemaPath)
    : undefined;

  const basePrompt = sessionOptions.promptOnce ?? "";
  const effectivePrompt = schema
    ? `${basePrompt}${formatOutputSchemaInstruction(schema)}`
    : basePrompt;

  const session = await prepareSession({
    ...sessionOptions,
    promptOnce: effectivePrompt,
  });

  try {
    let result = await session.runPrompt(
      effectivePrompt,
      sessionOptions.promptImages && sessionOptions.promptImages.length > 0
        ? { images: sessionOptions.promptImages }
        : undefined,
    );

    if (result.success && schema) {
      let validationErrors = validateTextAgainstSchema(result.text, schema);
      if (validationErrors.length > 0) {
        const repairPrompt = [
          "Your previous output did not match the required JSON Schema:",
          ...validationErrors.map((err) => `- ${err}`),
          "",
          "Reply ONLY with corrected valid raw JSON matching the schema.",
        ].join("\n");
        result = await session.runPrompt(repairPrompt);
        validationErrors = validateTextAgainstSchema(result.text, schema);
        if (validationErrors.length > 0) {
          process.stderr.write(
            `[error] output schema validation failed:\n${validationErrors.map((err) => `  - ${err}`).join("\n")}\n`,
          );
          if (extras.outputLastMessagePath) {
            await writeOutputLastMessageFile(extras.cwd, extras.outputLastMessagePath, result.text);
          }
          return 1;
        }
      }
    }

    if (extras.outputLastMessagePath) {
      await writeOutputLastMessageFile(extras.cwd, extras.outputLastMessagePath, result.text);
    }
    return result.success ? 0 : 1;
  } finally {
    await session.close();
  }
}

function validateTextAgainstSchema(text: string, schema: JsonSchema): string[] {
  let parsed: unknown;
  try {
    parsed = extractJsonCandidate(text);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  return validateAgainstJsonSchema(parsed, schema);
}
