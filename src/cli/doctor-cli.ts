import os from "node:os";
import { readFile } from "node:fs/promises";

import { createCliStyle, shouldStyleCli } from "./cli-style.ts";
import { XIO_VERSION } from "./version.ts";
import { loadCredentials, resolveCredentialsPath } from "./credentials.ts";
import { resolveConfigPath } from "./ensure-config.ts";
import { parseXioConfig } from "./config-parser.ts";
import { PROVIDER_PRESETS } from "./provider-catalog.ts";
import { discoverModels } from "../runtime/providers/discover.ts";
import { providerErrorGuidance } from "../runtime/providers/error-guidance.ts";
import { queryTerminalBackground, type TerminalBackground } from "../tui/theme.ts";

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;
const CONNECT_TIMEOUT_MS = 4_000;

export type DoctorCliOptions = Readonly<{
  env?: NodeJS.ProcessEnv;
  write?: (chunk: string) => void;
  fetchImpl?: typeof fetch;
  /** Skip provider connectivity probes (no network). */
  offline?: boolean;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  /** Terminal background probe (OSC 11); injectable for tests. */
  queryBackground?: () => Promise<TerminalBackground>;
}>;

type CheckStatus = "ok" | "warn" | "fail";

type CheckRow = Readonly<{
  status: CheckStatus;
  name: string;
  detail: string;
  /** Actionable next step shown under a warn/fail row. */
  fix?: string;
}>;

/**
 * `xio doctor` — one-command environment self-check. Output is designed to be
 * pasted into bug reports: no secrets, one line per check, actionable fixes.
 */
export async function runDoctorCli(options: DoctorCliOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const s = createCliStyle({
    enabled: shouldStyleCli({ env, hasCustomWriter: options.write !== undefined }),
    env,
  });
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const platform = options.platform ?? process.platform;
  const rows: CheckRow[] = [];

  rows.push(checkNode(nodeVersion));
  rows.push(checkPlatform(platform));
  rows.push(await checkKernel(nodeVersion, platform, env));
  rows.push(await checkConfig(env));
  rows.push(await checkTheme(env, options.queryBackground ?? (() => queryTerminalBackground({ env }))));

  const keyed = await collectProviderKeys(env);
  rows.push(checkKeys(keyed, env));

  if (!options.offline) {
    rows.push(...await checkConnectivity(keyed, options.fetchImpl));
  }

  write(`${s.brand("XioCode doctor")} ${s.muted(`— v${XIO_VERSION} — paste this output into bug reports`)}\n`);
  write(`${s.muted(`OS: ${os.type()} ${os.release()} ${os.arch()}`)}\n`);
  if (s.enabled) {
    write(`${s.rule(64)}\n`);
  } else {
    write("\n");
  }
  for (const row of rows) {
    const icon = symbol(row.status, s);
    const label = s.enabled ? s.bold(row.name.padEnd(10)) : row.name.padEnd(10);
    write(`${icon} ${label} ${row.detail}\n`);
    if (row.fix && row.status !== "ok") {
      write(`    ${s.accent("→")} ${row.fix}\n`);
    }
  }
  const problems = rows.filter((row) => row.status === "fail").length;
  const warnings = rows.filter((row) => row.status === "warn").length;
  const verdict = problems === 0 ? s.success("no blocking problems") : s.danger(`${problems} problem(s)`);
  const warnSuffix = warnings > 0 ? `, ${s.warn(`${warnings} warning(s)`)}` : "";
  write(`\n${s.bold("Result:")} ${verdict}${warnSuffix}\n`);
  return problems === 0 ? 0 : 1;
}

function checkNode(version: string): CheckRow {
  const [majorRaw, minorRaw] = version.split(".");
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  if (ok) {
    return { status: "ok", name: "node", detail: `v${version} (>= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} required)` };
  }
  return {
    status: "fail",
    name: "node",
    detail: `v${version} is too old (>= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} required)`,
    fix: "Upgrade Node: https://nodejs.org — or rerun install.sh, it prints the one-line command for your platform.",
  };
}

function checkPlatform(platform: NodeJS.Platform): CheckRow {
  if (platform === "darwin" || platform === "linux") {
    return { status: "ok", name: "platform", detail: `${platform} — supported` };
  }
  if (platform === "win32") {
    return {
      status: "warn",
      name: "platform",
      detail: "Windows — untested",
      fix: "Use WSL: https://learn.microsoft.com/windows/wsl/install",
    };
  }
  return { status: "warn", name: "platform", detail: `${platform} — untested` };
}

async function checkKernel(
  nodeVersion: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<CheckRow> {
  const [majorRaw, minorRaw] = nodeVersion.split(".");
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  const nodeOk = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  if (!nodeOk) {
    return {
      status: "warn",
      name: "kernel",
      detail: "skipped — requires Node >= 22.13 (unflagged node:sqlite)",
    };
  }
  if (platform === "win32") {
    return {
      status: "warn",
      name: "kernel",
      detail: "built-in fallback — @xioflow/kernel requires Linux or macOS",
    };
  }
  try {
    const [{ resolveKernelDriver }, {
      probePlatformConfinement,
      probeReaperProtocol,
      resolveSharedWorkspaceDomainPath,
    }] = await Promise.all([
      import("../runtime/process/kernel-driver.ts"),
      import("../runtime/process/kernel-medium-bridge.ts"),
    ]);
    const choice = resolveKernelDriver(env);
    const [confinement, reaper] = await Promise.all([
      probePlatformConfinement(env),
      choice.name === "reaper" ? probeReaperProtocol() : Promise.resolve(undefined),
    ]);
    const proto = reaper?.protocol
      ? ` (${reaper.protocol}, ${reaper.treeScope ?? "tracked_tree"}, vfs=${reaper.vfsTracing ? "shim" : "atime"})`
      : ` (${choice.reason})`;
    const confineLabel = confinement.length > 0 ? confinement.join(", ") : "none";
    const sharedDomain = resolveSharedWorkspaceDomainPath(process.cwd(), env);
    const arbiterSockBytes = Buffer.byteLength(`${sharedDomain}/arb.sock`, "utf8");
    const ipcSuffix = arbiterSockBytes > 96 ? " · arbiter-ipc: short-fallback" : "";
    return {
      status: "ok",
      name: "kernel",
      detail: `@xioflow/kernel · ${choice.name}${proto} · confine: ${confineLabel}${ipcSuffix}`,
    };
  } catch (error) {
    return {
      status: "warn",
      name: "kernel",
      detail: `unavailable (${message(error)})`,
    };
  }
}

async function checkConfig(env: NodeJS.ProcessEnv): Promise<CheckRow> {
  const configPath = await resolveConfigPath(env);
  let content: string;
  try {
    content = await readFile(configPath, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") {
      return {
        status: "warn",
        name: "config",
        detail: `${shortPath(configPath)} missing`,
        fix: "Run `xio init` (or just `xio` — it creates the default config on first run).",
      };
    }
    return {
      status: "fail",
      name: "config",
      detail: `${shortPath(configPath)} unreadable: ${message(error)}`,
      fix: "Fix file permissions, or delete it and run `xio init` again.",
    };
  }
  try {
    parseXioConfig(content);
    return { status: "ok", name: "config", detail: `${shortPath(configPath)} parsed OK` };
  } catch (error) {
    return {
      status: "fail",
      name: "config",
      detail: `${shortPath(configPath)} invalid: ${message(error)}`,
      fix: "Fix the TOML above, or move the file away and run `xio init` to regenerate defaults.",
    };
  }
}

type KeyedProvider = Readonly<{
  id: string;
  kind: string;
  baseUrl?: string;
  apiKey: string;
  source: string;
  sampleModels: readonly string[];
}>;

async function collectProviderKeys(env: NodeJS.ProcessEnv): Promise<readonly KeyedProvider[]> {
  let credentials: Awaited<ReturnType<typeof loadCredentials>>;
  try {
    credentials = await loadCredentials(env);
  } catch {
    credentials = { version: 1, providers: {} };
  }
  const keyed: KeyedProvider[] = [];
  for (const preset of PROVIDER_PRESETS) {
    if (preset.custom) continue;
    const fromEnv = env[preset.apiKeyEnv];
    const stored = credentials.providers[preset.id];
    const apiKey = fromEnv && fromEnv.length > 0 ? fromEnv : stored?.apiKey;
    if (!apiKey) continue;
    keyed.push({
      id: preset.id,
      kind: preset.kind,
      baseUrl: stored?.baseUrl ?? preset.baseUrl,
      apiKey,
      source: fromEnv && fromEnv.length > 0 ? `env ${preset.apiKeyEnv}` : "credentials.json",
      sampleModels: preset.sampleModels,
    });
  }
  // Custom providers stored via /connect (not in the preset catalog).
  for (const [id, entry] of Object.entries(credentials.providers)) {
    if (keyed.some((row) => row.id === id)) continue;
    if (PROVIDER_PRESETS.some((preset) => preset.id === id && !preset.custom)) continue;
    if (!entry.apiKey || !entry.baseUrl) continue;
    keyed.push({
      id,
      kind: "openai",
      baseUrl: entry.baseUrl,
      apiKey: entry.apiKey,
      source: "credentials.json",
      sampleModels: entry.models ?? [],
    });
  }
  return keyed;
}

function checkKeys(keyed: readonly KeyedProvider[], env: NodeJS.ProcessEnv): CheckRow {
  if (keyed.length === 0) {
    return {
      status: "fail",
      name: "keys",
      detail: `no provider API key found (checked env vars and ${shortPath(resolveCredentialsPath(env))})`,
      fix: "Run `xio` and use /connect, or `export DEEPSEEK_API_KEY=sk-...` (any supported provider works).",
    };
  }
  const detail = keyed.map((row) => `${row.id} (${row.source})`).join(", ");
  return { status: "ok", name: "keys", detail };
}

async function checkConnectivity(
  keyed: readonly KeyedProvider[],
  fetchImpl?: typeof fetch,
): Promise<readonly CheckRow[]> {
  if (keyed.length === 0) {
    return [{
      status: "warn",
      name: "connect",
      detail: "skipped — no keys to probe",
      fix: "Add a key first (see the keys check above).",
    }];
  }
  const rows: CheckRow[] = [];
  for (const provider of keyed) {
    try {
      const discovered = await withTimeout(
        discoverModels({
          kind: provider.kind,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          catalogModels: provider.sampleModels,
          fetchImpl,
        }),
        CONNECT_TIMEOUT_MS,
        `connect(${provider.id})`,
      );
      if (discovered.error) {
        rows.push({
          status: "fail",
          name: "connect",
          detail: `${provider.id}: ${discovered.error}`,
          fix: connectivityFix(discovered.error),
        });
      } else {
        rows.push({
          status: "ok",
          name: "connect",
          detail: `${provider.id}: reachable (${discovered.models.length} models)`,
        });
      }
    } catch (error) {
      rows.push({
        status: "fail",
        name: "connect",
        detail: `${provider.id}: ${message(error)}`,
        fix: connectivityFix(message(error)),
      });
    }
  }
  return rows;
}

function connectivityFix(error: string): string {
  return providerErrorGuidance({ message: error })
    ?? "Retry `xio doctor`; if it persists, open an issue with this output attached.";
}

function symbol(status: CheckStatus, s: ReturnType<typeof createCliStyle>): string {
  if (status === "ok") return s.success("✔");
  if (status === "warn") return s.warn("⚠");
  return s.danger("✖");
}

function shortPath(value: string): string {
  const home = os.homedir();
  return value.startsWith(home) ? `~${value.slice(home.length)}` : value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timeout after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const BACKGROUND_UNKNOWN: Readonly<Record<string, string>> = {
  "not-a-tty": "not run in a terminal, so the background was not asked for",
  "no-color": "colour is off (NO_COLOR or TERM=dumb)",
  unsupported: "the terminal does not answer OSC 11 background queries",
  timeout: "the terminal did not answer the OSC 11 background query in time",
};

async function checkTheme(
  env: NodeJS.ProcessEnv,
  query: () => Promise<TerminalBackground>,
): Promise<CheckRow> {
  if (env.TERM === "dumb") {
    return { status: "warn", name: "theme", detail: "TERM=dumb lacks color support; theme styling is disabled" };
  }
  const source = env.XIO_THEME ? `XIO_THEME=${env.XIO_THEME}` : "config.toml [ui] theme, else picked from the terminal background";
  const { background, reason } = await query();
  if (background) {
    return { status: "ok", name: "theme", detail: `${source}; terminal background is ${background}${env.TMUX ? " (via tmux)" : ""}` };
  }
  const why = reason && reason in BACKGROUND_UNKNOWN ? BACKGROUND_UNKNOWN[reason] : reason;
  return {
    status: "ok",
    name: "theme",
    detail: `${source}; background unknown (${why}), so the dark theme is the default — on a light terminal run /theme light`,
  };
}
