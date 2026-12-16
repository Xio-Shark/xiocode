import { readFile } from "node:fs/promises";
import path from "node:path";

import type { JsonSchema } from "./types.ts";

export async function loadJsonSchemaFile(cwd: string, schemaPath: string): Promise<JsonSchema> {
  const abs = path.isAbsolute(schemaPath) ? path.resolve(schemaPath) : path.resolve(cwd, schemaPath);
  const raw = await readFile(abs, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--output-schema must be a JSON object: ${schemaPath}`);
  }
  return parsed as JsonSchema;
}

export function extractJsonCandidate(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim());
    }
    throw new Error("output is not valid JSON");
  }
}

export function validateAgainstJsonSchema(value: unknown, schema: JsonSchema, at = "$"): string[] {
  const errors: string[] = [];
  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${at}: value must match enum ${JSON.stringify(schema.enum)}`);
    return errors;
  }

  const allowedTypes = schema.type === undefined
    ? undefined
    : Array.isArray(schema.type)
      ? schema.type
      : [schema.type];

  if (allowedTypes && !allowedTypes.some((typeName) => matchesJsonType(value, typeName))) {
    errors.push(`${at}: expected type ${allowedTypes.join("|")}, got ${describeType(value)}`);
    return errors;
  }

  if (typeof value === "string" && typeof schema.minLength === "number" && value.length < schema.minLength) {
    errors.push(`${at}: string length ${value.length} < minLength ${schema.minLength}`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${at}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${at}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      errors.push(...validateAgainstJsonSchema(value[i], schema.items, `${at}[${i}]`));
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record) || record[key] === undefined) {
        errors.push(`${at}.${key}: missing required property`);
      }
    }
    const props = schema.properties ?? {};
    for (const [key, propVal] of Object.entries(record)) {
      if (props[key]) {
        errors.push(...validateAgainstJsonSchema(propVal, props[key]!, `${at}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${at}.${key}: additional property not allowed`);
      }
    }
  }

  return errors;
}

export function formatOutputSchemaInstruction(schema: JsonSchema): string {
  return [
    "",
    "<output_schema_requirement>",
    "Return ONLY valid raw JSON matching this JSON Schema (no prose outside JSON):",
    JSON.stringify(schema, null, 2),
    "</output_schema_requirement>",
  ].join("\n");
}

function matchesJsonType(value: unknown, typeName: string): boolean {
  if (typeName === "null") return value === null;
  if (typeName === "array") return Array.isArray(value);
  if (typeName === "integer") return typeof value === "number" && Number.isInteger(value);
  if (typeName === "number") return typeof value === "number" && Number.isFinite(value);
  if (typeName === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === typeName;
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
