import type { PermissionMode } from "./permission-mode.ts";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";

export const SANDBOX_MODES: readonly CodexSandboxMode[] = [
  "read-only",
  "workspace-write",
  "danger-full-access",
];

export const APPROVAL_POLICIES: readonly CodexApprovalPolicy[] = [
  "untrusted",
  "on-request",
  "never",
];

export function parseSandboxMode(raw: string): CodexSandboxMode | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "read-only" || value === "readonly" || value === "ro") return "read-only";
  if (value === "workspace-write" || value === "workspace" || value === "ws") return "workspace-write";
  if (value === "danger-full-access" || value === "full-access" || value === "danger") {
    return "danger-full-access";
  }
  return undefined;
}

export function parseApprovalPolicy(raw: string): CodexApprovalPolicy | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "untrusted" || value === "strict") return "untrusted";
  if (value === "on-request" || value === "auto" || value === "ask") return "on-request";
  if (value === "never" || value === "full" || value === "bypass") return "never";
  return undefined;
}

export function permissionModeForApproval(policy: CodexApprovalPolicy): PermissionMode {
  if (policy === "untrusted") return "strict";
  if (policy === "never") return "full";
  return "auto";
}

export function approvalPolicyForPermissionMode(mode: PermissionMode): CodexApprovalPolicy {
  if (mode === "strict") return "untrusted";
  if (mode === "full") return "never";
  return "on-request";
}

export type ResolvedCodexPolicy = Readonly<{
  sandboxMode: CodexSandboxMode;
  permissionMode: PermissionMode;
  allowHighRisk: boolean;
  confinementDesired: boolean;
  autoAllowConfined: boolean;
}>;

export function resolveCodexPolicy(input: Readonly<{
  sandboxMode?: CodexSandboxMode;
  approvalPolicy?: CodexApprovalPolicy;
  fullAuto?: boolean;
  allowHighRisk?: boolean;
  configuredAllowHighRisk?: boolean;
}>): ResolvedCodexPolicy {
  const baseSandbox: CodexSandboxMode = input.sandboxMode
    ?? (input.fullAuto ? "workspace-write" : "danger-full-access");

  if (baseSandbox === "read-only") {
    return {
      sandboxMode: "read-only",
      permissionMode: "strict",
      allowHighRisk: false,
      confinementDesired: false,
      autoAllowConfined: false,
    };
  }

  const approval = input.approvalPolicy
    ?? (input.fullAuto || input.allowHighRisk || input.configuredAllowHighRisk ? "never" : "on-request");
  const permissionMode = permissionModeForApproval(approval);
  const confinementDesired = baseSandbox === "workspace-write";
  return {
    sandboxMode: baseSandbox,
    permissionMode,
    allowHighRisk: permissionMode === "full",
    confinementDesired,
    autoAllowConfined: confinementDesired && (input.fullAuto === true || permissionMode === "full"),
  };
}
