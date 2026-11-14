/**
 * Zero-dependency CLI typography & semantic colour helper for non-Ink commands
 * (`xio --help`, `xio doctor`, `xio kernel`, `xio models`).
 *
 * Uses the same `COLOR_TOKENS` source of truth as the Ink TUI and Web Console.
 * Falls back to clean plain text whenever stdout is piped, `NO_COLOR` is set,
 * or a caller injects a custom test writer.
 */

import { COLOR_TOKENS, type ColorToken } from "../design/tokens.ts";

export type CliStyle = Readonly<{
  enabled: boolean;
  brand: (text: string) => string;
  accent: (text: string) => string;
  muted: (text: string) => string;
  success: (text: string) => string;
  warn: (text: string) => string;
  danger: (text: string) => string;
  bold: (text: string) => string;
  rule: (width?: number) => string;
}>;

function parseHexRgb(hex: string): readonly [number, number, number] {
  const raw = hex.startsWith("#") ? hex.slice(1) : hex;
  return [
    Number.parseInt(raw.slice(0, 2), 16),
    Number.parseInt(raw.slice(2, 4), 16),
    Number.parseInt(raw.slice(4, 6), 16),
  ] as const;
}

function supportsTrueColor(env: NodeJS.ProcessEnv): boolean {
  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") return true;
  const term = (env.TERM ?? "").toLowerCase();
  return term.includes("kitty") || term.includes("ghostty") || term.includes("wezterm") || term.includes("256color");
}

const ANSI_FALLBACK: Readonly<Record<Exclude<ColorToken, "bg">, string>> = {
  text: "\x1b[1m",
  muted: "\x1b[2m",
  accent: "\x1b[33m",
  success: "\x1b[32m",
  warn: "\x1b[33m",
  danger: "\x1b[31m",
  diffAdd: "\x1b[32m",
  diffDel: "\x1b[31m",
};

export function shouldStyleCli(options: Readonly<{
  env?: NodeJS.ProcessEnv;
  hasCustomWriter?: boolean;
  isTTY?: boolean;
}> = {}): boolean {
  const env = options.env ?? process.env;
  if ("NO_COLOR" in env && env.NO_COLOR !== undefined) return false;
  if (env.FORCE_COLOR === "0") return false;
  if ((env.TERM ?? "").toLowerCase() === "dumb") return false;
  if (options.hasCustomWriter) return false;
  return options.isTTY ?? Boolean(process.stdout.isTTY);
}

export function createCliStyle(options: Readonly<{
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
}> = {}): CliStyle {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? shouldStyleCli({ env });
  if (!enabled) {
    const identity = (text: string): string => text;
    return {
      enabled: false,
      brand: identity,
      accent: identity,
      muted: identity,
      success: identity,
      warn: identity,
      danger: identity,
      bold: identity,
      rule: (width = 56) => "─".repeat(width),
    };
  }

  const scheme: "light" | "dark" = (env.XIO_THEME ?? "").trim().toLowerCase() === "light" ? "light" : "dark";
  const trueColor = supportsTrueColor(env);

  const paint = (token: Exclude<ColorToken, "bg">, bold = false) => (text: string): string => {
    if (!text) return text;
    if (trueColor) {
      const [r, g, b] = parseHexRgb(COLOR_TOKENS[token][scheme]);
      return `${bold ? "\x1b[1;" : "\x1b["}38;2;${r};${g};${b}m${text}\x1b[0m`;
    }
    return `${bold ? "\x1b[1m" : ""}${ANSI_FALLBACK[token]}${text}\x1b[0m`;
  };

  const mutedFn = paint("muted");
  return {
    enabled: true,
    brand: paint("text", true),
    accent: paint("accent", true),
    muted: mutedFn,
    success: paint("success"),
    warn: paint("warn"),
    danger: paint("danger"),
    bold: (text: string) => (text ? `\x1b[1m${text}\x1b[0m` : text),
    rule: (width = 56) => mutedFn("─".repeat(width)),
  };
}
