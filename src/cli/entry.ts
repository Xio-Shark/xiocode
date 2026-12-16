#!/usr/bin/env node

/**
 * Production CLI entry — keep the static import graph minimal.
 * Do not re-export launch/session/tui modules from this file.
 */

import { realpathSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Side effect, and must stay first: chalk (inside Ink) reads FORCE_COLOR at import.
import "./color-env.ts";
import { beginBootDiagnostics } from "../tui/boot-diagnostics.ts";
import { handleXioFlag } from "./router-help.ts";

// Buffer extension / MCP warnings from the start: they would otherwise print
// above the Ink boot frame. The App folds them into one notice; anything the App
// never receives is replayed on exit.
beginBootDiagnostics();

if (isDirectRun()) {
  await main();
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);

  // Fast path before any dynamic import (including perf origin mark).
  if (rawArgs.length === 1 && handleXioFlag(rawArgs, writeStdout, { styled: shouldStyleStdout() })) {
    return;
  }

  const { markProcessOrigin } = await import("../runtime/perf/tracer.ts");
  markProcessOrigin();

  const head = rawArgs[0];
  if (head === "init") {
    const { ensureConfigFile } = await import("./ensure-config.ts");
    const result = await ensureConfigFile(process.env, { write: writeStdout });
    if (!result.created) {
      writeStdout(`Config already exists: ${result.path}\n`);
      const { formatRecommendedCliToolsNotice } = await import("../runtime/tools/search-backend.ts");
      writeStdout(`\n${await formatRecommendedCliToolsNotice()}`);
    }
    process.exitCode = 0;
    return;
  }
  if (head === "doctor") {
    const { runDoctorCli } = await import("./doctor-cli.ts");
    process.exitCode = await runDoctorCli({
      offline: rawArgs.includes("--offline"),
    });
    return;
  }
  if (head === "feedback") {
    const { runFeedbackCli } = await import("./feedback-cli.ts");
    process.exitCode = await runFeedbackCli(rawArgs.slice(1));
    return;
  }
  if (head === "improve") {
    writeStdout("xio improve is deprecated in Route B (focus on core coding agent resilience).\n");
    process.exitCode = 0;
    return;
  }
  if (head === "eval") {
    writeStdout("xio eval is deprecated in Route B (focus on core coding agent resilience).\n");
    process.exitCode = 0;
    return;
  }
  if (head === "regress") {
    writeStdout("xio regress is deprecated in Route B; see /immunity for automatic zero-friction failure distillation.\n");
    process.exitCode = 0;
    return;
  }
  if (head === "bench") {
    const { runBenchCli } = await import("./bench-cli.ts");
    process.exitCode = await runBenchCli(rawArgs.slice(1));
    return;
  }
  if (head === "models") {
    const { runModelsCli } = await import("./models-cli.ts");
    process.exitCode = await runModelsCli({
      catalogOnly: rawArgs.includes("--catalog-only"),
      refresh: rawArgs.includes("--refresh"),
    });
    return;
  }
  if (head === "web") {
    const { runWebCli } = await import("./web-cli.ts");
    process.exitCode = await runWebCli(rawArgs.slice(1));
    return;
  }
  if (head === "kernel") {
    const { runKernelCli } = await import("./kernel-cli.ts");
    process.exitCode = await runKernelCli(rawArgs.slice(1));
    return;
  }

  try {
    const { parseXioArgs, CliUsageError } = await import("./cli-args.ts");
    let xioArgs = parseXioArgs(rawArgs);
    if (handleXioFlag(xioArgs.passthrough, writeStdout)) {
      return;
    }

    if (
      xioArgs.promptFromStdin
      || (xioArgs.subcommand === "exec" && xioArgs.promptOnce === undefined && !process.stdin.isTTY)
    ) {
      const { readPipedStdin } = await import("./codex-commands.ts");
      const stdinText = (await readPipedStdin()).trim();
      if (!stdinText) {
        throw new CliUsageError("Expected prompt input on stdin, but stdin was empty.", 2);
      }
      xioArgs = { ...xioArgs, promptOnce: stdinText, promptFromStdin: false };
    }
    if (xioArgs.subcommand === "exec" && xioArgs.promptOnce === undefined) {
      throw new CliUsageError("xio exec requires a prompt argument or piped stdin (use '-' to read stdin).", 2);
    }

    const isInteractive =
      xioArgs.promptOnce === undefined &&
      xioArgs.subcommand !== "exec" &&
      xioArgs.subcommand !== "review" &&
      xioArgs.resume?.action !== "list" &&
      xioArgs.resume?.action !== "delete";

    if (
      isInteractive &&
      (!process.stdin.isTTY || !process.stdout.isTTY) &&
      process.env.XIO_PERF_BOOT_EXIT !== "1" &&
      process.env.XIO_FORCE_INK !== "1"
    ) {
      throw new CliUsageError(
        'Interactive mode requires a TTY terminal.\nTo run a prompt non-interactively, use: xio -p "<prompt>"',
        1,
      );
    }

    // Early operable boot (no Ink) marks first_frame before heavy agent imports.
    // Ink boot shell upgrades later and inherits the same input buffer.
    const { shouldUseInk } = await import("./cli-args.ts");
    const wantInk = shouldUseInk(
      xioArgs,
      {
        stdinIsTTY: process.stdin.isTTY,
        stdoutIsTTY: process.stdout.isTTY,
      },
      process.env,
    );
    const skipEarlyBoot = xioArgs.resume?.action === "list" || xioArgs.resume?.action === "delete";

    // Background npm update check — never blocks first_frame.
    const { scheduleUpdateCheck } = await import("./update-check.ts");
    const updateNotice = scheduleUpdateCheck({ env: process.env });

    let earlyBoot: import("../tui/early-boot.ts").EarlyBootHandle | undefined;
    const agentImport = import("./run-agent-cli.ts");
    if (wantInk && !skipEarlyBoot) {
      // early-boot only depends on version + theme helpers — keep graph tiny.
      const { startEarlyBoot } = await import("../tui/early-boot.ts");
      earlyBoot = startEarlyBoot({ cwd: process.cwd(), env: process.env });
      const frameReady = earlyBoot.firstFrameReady();
      const { runAgentCli } = await agentImport;
      await frameReady;
      earlyBoot.setStatus("loading session…");
      const code = await runAgentCli(xioArgs, writeStdout, { earlyBoot, updateNotice });
      const { exitCli } = await import("./process-exit.ts");
      exitCli(code ?? 0);
      return;
    }

    const { runAgentCli } = await agentImport;
    const code = await runAgentCli(xioArgs, writeStdout, { updateNotice });
    const { exitCli } = await import("./process-exit.ts");
    exitCli(code ?? 0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    const { exitCli } = await import("./process-exit.ts");
    const exitCode = typeof (error as { exitCode?: unknown })?.exitCode === "number"
      ? (error as { exitCode: number }).exitCode
      : 1;
    exitCli(exitCode);
  }
}

export function isDirectRunEntry(entry: string | undefined, modulePath: string = fileURLToPath(import.meta.url)): boolean {
  if (entry === undefined) {
    return false;
  }
  return realpathSync(entry) === realpathSync(modulePath);
}

function isDirectRun(): boolean {
  return isDirectRunEntry(process.argv[1]);
}

function writeStdout(chunk: string): void {
  writeSync(process.stdout.fd, chunk);
}

function shouldStyleStdout(): boolean {
  if ("NO_COLOR" in process.env && process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === "0") return false;
  return Boolean(process.stdout.isTTY);
}
