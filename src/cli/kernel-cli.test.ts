import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExecutionDomain } from "@xioflow/kernel";

import { runKernelCli } from "./kernel-cli.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempRoot(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xio-kernel-cli-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A domain holding one indeterminate operation that keeps its lease. */
function seedIndeterminate(domainPath: string, domainId: string, opId: string): ExecutionDomain {
  const domain = ExecutionDomain.acquire(domainPath, domainId);
  const store = domain.getStore();
  store.saveTask({ id: "t", domainId, name: "t", createdAt: new Date().toISOString() });
  store.saveRun({ id: "r", taskId: "t", domainId, owner: "o", status: "running", startedAt: new Date().toISOString() });
  domain.registerOperationIntent({
    id: opId, runId: "r", kind: "process", name: "process:/bin/sh",
    inputFingerprint: "fp", requiredResources: [`workspace:write:/w/${opId}`], status: "pending",
  });
  store.recordOperationResult(opId, {
    kind: "indeterminate", status: "indeterminate", reason: "stop not confirmed",
    recoveryGuidance: "inspect", durationMs: 1, completedAt: new Date().toISOString(),
  }, false);
  return domain;
}

async function cli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runKernelCli(args, { env, write: (c) => { out += c; }, writeErr: (c) => { err += c; } });
  return { code, out, err };
}

describe("xio kernel", () => {
  it("status lists domains that need attention under XIOCODE_KERNEL_DOMAIN_ROOT", async () => {
    const root = tempRoot();
    const env = { XIOCODE_KERNEL_DOMAIN_ROOT: root };
    seedIndeterminate(path.join(root, "closed-domain"), "closed", "op-closed").close();
    const live = seedIndeterminate(path.join(root, "live-domain"), "live", "op-live");
    cleanups.push(() => live.close());
    ExecutionDomain.acquire(path.join(root, "clean-domain"), "clean").close();

    const { code, out } = await cli(["status"], env);
    expect(code).toBe(0);
    expect(out).toContain(`kernel domains: ${root} (3 total)`);
    expect(out).toContain(`xio kernel adjudicate op-closed --domain ${path.join(root, "closed-domain")}`);
    expect(out).toContain(`live session pid ${process.pid}`);
    expect(out).toContain("/kernel adjudicate op-live  (in that session)");
    expect(out).not.toContain("clean-domain");
    expect((await cli(["status", "--all"], env)).out).toContain("clean-domain");
  });

  it("adjudicates by searching the configured root, and points to /kernel when a live session owns the domain", async () => {
    const root = tempRoot();
    const env = { XIOCODE_KERNEL_DOMAIN_ROOT: root };
    seedIndeterminate(path.join(root, "closed-domain"), "closed", "op-closed").close();
    const live = seedIndeterminate(path.join(root, "live-domain"), "live", "op-live");
    cleanups.push(() => live.close());

    const done = await cli(["adjudicate", "op-closed", "--note", "checked"], env);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Verdict:            confirmed_stopped");

    const blocked = await cli(["adjudicate", "op-live"], env);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain(`running XioCode session (pid ${process.pid})`);
    expect(blocked.err).toContain("/kernel adjudicate op-live");

    const missing = await cli(["adjudicate", "op-nowhere"], env);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`no execution domain under ${root}`);
  });

  it("arbiter inspects and manages the workspace UDS Micro-Arbiter", async () => {
    const shortRoot = fs.realpathSync(fs.mkdtempSync("/tmp/xio-kcli-"));
    cleanups.push(() => fs.rmSync(shortRoot, { recursive: true, force: true }));
    const ws = path.join(shortRoot, "ws");
    const domain = path.join(shortRoot, "dom");
    fs.mkdirSync(ws);

    const idle = await cli(["arbiter", "--workspace", ws, "--domain", domain], process.env);
    expect(idle.code).toBe(0);
    expect(idle.out).toContain(`workspace: ${ws}`);
    expect(idle.out).toContain("arbiter:   on-demand (idle");

    const ensured = await cli(["arbiter", "--workspace", ws, "--domain", domain, "--ensure"], process.env);
    expect(ensured.code).toBe(0);
    expect(ensured.out).toContain("arbiter:   live");

    const stopped = await cli(["arbiter", "--workspace", ws, "--domain", domain, "--shutdown"], process.env);
    expect(stopped.code).toBe(0);
    expect(stopped.out).toContain("arbiter stopped");
  });

  it("prune cleans ended domain artifacts and skips live domains holding domain.lock", async () => {
    const root = tempRoot();
    const ws = path.join(root, "ws");
    const domainRoot = path.join(root, "kroot");
    const xioflowHome = path.join(root, "xfhome");
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);

    const closedDom = path.join(domainRoot, "ws-closed");
    ExecutionDomain.acquire(closedDom, "closed-id").close();
    const endedFork = path.join(closedDom, "forks", "tx-old");
    fs.mkdirSync(endedFork, { recursive: true });
    const forkFile = path.join(endedFork, "leftover.txt");
    fs.writeFileSync(forkFile, "stale fork\n");
    fs.utimesSync(forkFile, oldTime, oldTime);
    fs.utimesSync(endedFork, oldTime, oldTime);

    const bgDir = path.join(closedDom, "background");
    fs.mkdirSync(bgDir, { recursive: true });
    const oldLog = path.join(bgDir, "job-1.log");
    fs.writeFileSync(oldLog, "stale log\n");
    fs.utimesSync(oldLog, oldTime, oldTime);

    const liveDom = path.join(domainRoot, "ws-live");
    fs.mkdirSync(path.join(liveDom, "background"), { recursive: true });
    const liveLog = path.join(liveDom, "background", "live.log");
    fs.writeFileSync(liveLog, "live log\n");
    fs.utimesSync(liveLog, oldTime, oldTime);
    fs.mkdirSync(ws, { recursive: true });

    const live = ExecutionDomain.acquire(liveDom, "live-id");
    try {
      const env = { ...process.env, XIOCODE_KERNEL_DOMAIN_ROOT: domainRoot, XIOFLOW_RUNTIME_HOME: xioflowHome };
      const res = await cli(["prune", "--workspace", ws, "--all", "--max-age-hours", "0", "--json"], env);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.out) as {
        prunedDomains: number;
        skippedLiveDomains: number;
        deletedForks: number;
        deletedLogs: number;
        compactJournal: boolean;
        compactedOperations: number;
        compactedJournalEvents: number;
      };
      expect(parsed.skippedLiveDomains).toBe(1);
      expect(parsed.prunedDomains).toBeGreaterThanOrEqual(1);
      expect(parsed.deletedForks).toBe(1);
      expect(parsed.deletedLogs).toBe(1);
      expect(parsed.compactJournal).toBe(true);
      expect(typeof parsed.compactedOperations).toBe("number");
      expect(fs.existsSync(endedFork)).toBe(false);
      expect(fs.existsSync(oldLog)).toBe(false);
      expect(fs.existsSync(liveLog)).toBe(true);
    } finally {
      live.close();
    }
  });

  it("prune supports --keep-ops compaction and --no-compact", async () => {
    const root = tempRoot();
    const ws = path.join(root, "ws");
    const domainRoot = path.join(root, "kroot");
    const xioflowHome = path.join(root, "xfhome");
    fs.mkdirSync(ws, { recursive: true });

    const domPath = path.join(domainRoot, "ws-compact");
    const dom = ExecutionDomain.acquire(domPath, "compact-cli");
    try {
      const store = dom.getStore();
      const oldTs = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
      store.saveTask({ id: "t1", domainId: "compact-cli", name: "t1", createdAt: oldTs });
      store.saveRun({ id: "r1", taskId: "t1", domainId: "compact-cli", owner: "o", status: "running", startedAt: oldTs });
      for (let i = 1; i <= 4; i += 1) {
        const opId = `op-${i}`;
        dom.registerOperationIntent({
          id: opId, runId: "r1", kind: "process", name: `cmd-${i}`,
          inputFingerprint: `fp-${i}`, requiredResources: [], status: "pending",
        });
        store.recordOperationResult(opId, {
          kind: "process", status: "succeeded", exitCode: 0, signal: null,
          stdout: "ok", stderr: "", isTruncated: false, identityVerification: "is_original_process",
          durationMs: 1, completedAt: oldTs,
        }, true);
      }
      store.reportRunSucceeded("r1");
    } finally {
      dom.close();
    }

    const env = { ...process.env, XIOCODE_KERNEL_DOMAIN_ROOT: domainRoot, XIOFLOW_RUNTIME_HOME: xioflowHome };
    const noCompact = await cli(["prune", "--domain", domPath, "--no-compact", "--max-age-hours", "0", "--json"], env);
    expect(noCompact.code).toBe(0);
    const noCompactJson = JSON.parse(noCompact.out) as { compactJournal: boolean; compactedOperations: number };
    expect(noCompactJson.compactJournal).toBe(false);
    expect(noCompactJson.compactedOperations).toBe(0);

    const compacted = await cli(["prune", "--domain", domPath, "--keep-ops", "1", "--max-age-hours", "0", "--json"], env);
    expect(compacted.code).toBe(0);
    const compactedJson = JSON.parse(compacted.out) as {
      compactJournal: boolean;
      compactedOperations: number;
      compactedJournalEvents: number;
    };
    expect(compactedJson.compactJournal).toBe(true);
    expect(compactedJson.compactedOperations).toBe(3);
    expect(compactedJson.compactedJournalEvents).toBeGreaterThan(0);
  });
});
