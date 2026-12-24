import { captureDesktopScreenshot, screenshotSchema } from "./screenshot-capture.js";
import { createDesktopTools, desktopOperationForTool, parseDesktopToolInput } from "./desktop-tools.js";
import { createLinuxDesktopBackend, isLinuxWindowId, probeLinuxDesktop } from "./desktop-linux.js";
import { createWindowsDesktopBackend, isWindowsWindowId, windowsDesktopAvailable } from "./desktop-windows.js";
import { gatewayCallSchema } from "./mcp-gateway-tools.js";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import type { ToolExecutionContext, ToolResult } from "./agent-contracts.js";
import { AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS } from "./cleanup-timeouts.js";
import type { PermissionProfile } from "./contracts.js";
import { DEFAULT_STREAMING_RECOVERY_MAX_RECORDS, type ExecutionHost, type ExecutionHostRunBinding } from "./execution-host.js";
import { createFilesystemTools } from "./filesystem-tools.js";
import { createGitTools } from "./git-tools.js";
import { IMAGE_LIMITS } from "./image-inspection.js";
import { createImageTools, createMcpImageTools, REMOTE_IMAGE_LIMITS } from "./image-tools.js";
import { createManagedProcessTools } from "./managed-process-tools.js";
import { createProcessTools, processRunSupport } from "./process-tools.js";
import { roleAllowList } from "./role-capabilities.js";
import type { RunnerCapabilitiesConfig } from "./runner-capabilities-config.js";
import { createRunnerCapabilityContract } from "./runner-capability-contract.js";
import type { ManagedProcessObservation } from "./managed-process-contracts.js";
import { DEFAULT_REMOTE_DEVICE_POLICY, RemotePrincipalStore, remoteSessionCode, desktopApprovalMode, type LocalMcpIdentity, type RemoteDevicePolicy, type RemotePrincipal, type VerifiedRemoteIdentity } from "./remote-principal.js";
import type { RemoteAuditStore } from "./remote-audit-store.js";
import { APPROVAL_TOOLS, commandApprovalSummary, type CommandApprovalSummary } from "./remote-approval.js";
import { SqliteToolLedger } from "./sqlite-tool-ledger.js";
import { resolveProtectedLocations, type ProtectedLocations } from "./protected-locations.js";
import { createRemotePathGuard, RemotePathDeniedError, type RemotePathGuard } from "./remote-path-guard.js";
import { ToolBroker } from "./tool-broker.js";
import { findWindowsPathTooLongError } from "./windows-path-limits.mjs";

export interface RemoteToolRuntimeOptions {
  readonly host: ExecutionHost;
  readonly principals: RemotePrincipalStore;
  /** Trusted local configuration, never copied from tool arguments. */
  readonly workspacePath: string;
  readonly permissionProfile: PermissionProfile;
  readonly capabilitiesConfig: RunnerCapabilitiesConfig;
  /** Runner-owned admission, supplied only by trusted composition after S1 and R2. */
  readonly admitEffect?: (request: Readonly<RemoteEffectRequest>, dispatch: () => Promise<ToolResult>) => Promise<ToolResult>;
  /** Trusted local protected-location configuration (S1a); never from tool input. */
  readonly protectedLocations?: ProtectedLocations;
  readonly pathGuard?: RemotePathGuard;
  readonly stateDirectory?: string;
  readonly deviceDirectory?: string;
  readonly extensionDirectories?: readonly string[];
  readonly installerBinDirectories?: readonly string[];
}

export interface RemoteEffectRequest {
  readonly principal: RemotePrincipal;
  readonly callId: string;
  readonly toolName: string;
  readonly workspacePath: string;
  readonly arguments: unknown;
  /** Raw transport JSON preserves duplicate keys for admission validation. */
  readonly rawRequest?: string;
  /** Job already marked dispatching by the trusted connector scheduler. */
  readonly admittedJobId?: string;
  /** Synchronous policy and revocation check at the pre-effect boundary. */
  readonly authorize: () => ToolResult | undefined;
}

export interface RemoteInvocationResult {
  readonly result: ToolResult;
  /** False proves the broker was never called; true does not prove an effect or stop. */
  readonly brokerInvoked: boolean;
  /** Runtime-supplied evidence, not inferred from a broker cancellation result. */
  readonly stopEvidence?: { readonly effect: "no_effect" | "effect_outcome_unknown" };
}

interface BoundRemote {
  readonly binding: ExecutionHostRunBinding;
  readonly broker: ToolBroker;
  readonly ledger: SqliteToolLedger;
  readonly pathGuard: RemotePathGuard;
}

export function remotePathGuardFor(options: Pick<RemoteToolRuntimeOptions, "protectedLocations" | "pathGuard" | "stateDirectory" | "deviceDirectory" | "extensionDirectories" | "installerBinDirectories">): RemotePathGuard {
  if (options.pathGuard) return options.pathGuard;
  return createRemotePathGuard(options.protectedLocations ?? resolveProtectedLocations({
    platform: process.platform, env: process.env, home: homedir(),
    ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : {}),
    ...(options.deviceDirectory ? { deviceDirectory: options.deviceDirectory } : {}),
    ...(options.extensionDirectories ? { extensionDirectories: options.extensionDirectories } : {}),
    ...(options.installerBinDirectories ? { installerBinDirectories: options.installerBinDirectories } : {}),
  }));
}

const ALLOWED_TOOLS = new Set(roleAllowList("remote", "remote"));
const SHELL_TOOLS = new Set(["process.start", "process.run", "process.write_stdin", "process.interact"]);
const MUTATING_TOOLS = new Set([
  "fs.write", "fs.patch", "fs.move", "fs.delete", "process.start", "process.run",
  "process.write_stdin", "process.interact", "process.signal",
  "desktop.window_focus", "desktop.paste_text", "desktop.click", "desktop.keypress", "desktop.scroll", "desktop.window_resize", "desktop.move", "desktop.drag", "desktop.batch", "desktop.clipboard_set",
]);
const AUTHORITY_ARGUMENTS = new Set([
  "actor", "role", "runId", "sessionId", "workspace", "workspacePath", "scope", "scopeRef",
  "grant", "executionGrant", "externalApproved", "permissionProfile", "callId", "toolName",
]);

/**
 * A composition interface, not a public endpoint. R1d must not expose it before S1
 * path protections and R2 effect admission are in place. The caller verifies identity.
 */
export class RemoteToolRuntime {
  private readonly workspacePath: string;
  // Principal identity is conversation-scoped; a grant never survives a Runner restart or policy narrowing.
  private readonly desktopSessionGrants = new Map<string, string | null>();
  private readonly bindings = new Map<string, Promise<BoundRemote>>();
  private readonly partialBindings = new Map<string, { binding: ExecutionHostRunBinding; ledger?: SqliteToolLedger }>();
  private readonly active = new Set<Promise<ToolResult>>();
  private closing = false;
  private linuxDesktopReady = false;
  readonly pathGuard: RemotePathGuard;

  constructor(private readonly options: RemoteToolRuntimeOptions) {
    if (!isAbsolute(options.workspacePath)) throw new Error("Remote workspace must be an absolute local path.");
    this.workspacePath = resolve(options.workspacePath);
    this.pathGuard = remotePathGuardFor(options);
  }

  pathAuditRecords(): readonly import("./remote-path-guard.js").RemotePathAuditRecord[] { return this.pathGuard.auditRecords(); }

  invoke(identity: VerifiedRemoteIdentity, name: string, args: unknown, signal?: AbortSignal, rawRequest?: string, jobId?: string): Promise<ToolResult> {
    return this.beginInvocation(identity, name, args, signal, rawRequest, undefined, undefined, undefined, jobId);
  }

  async invokeAdmitted(identity: VerifiedRemoteIdentity, name: string, args: unknown, signal: AbortSignal,
    rawRequest: string, jobId: string, beforeBroker?: () => boolean, approvalGranted = false, batchProgress?: (completed: number) => void): Promise<RemoteInvocationResult> {
    let brokerInvoked = false;
    let stopEvidence: RemoteInvocationResult["stopEvidence"];
    const result = await this.beginInvocation(identity, name, args, signal, rawRequest, jobId, () => { brokerInvoked = true; }, beforeBroker, undefined, approvalGranted,
      (effect) => { stopEvidence = { effect }; }, batchProgress);
    return { result, brokerInvoked, ...(stopEvidence ? { stopEvidence } : {}) };
  }

  supportsDesktopControl(): boolean {
    return process.platform === "linux" ? this.linuxDesktopReady : windowsDesktopAvailable(this.options.host.filteredEnvironmentSource());
  }

  async prepareDesktop(signal?: AbortSignal): Promise<void> {
    if (process.platform === "linux" && !this.closing) this.linuxDesktopReady = await probeLinuxDesktop(this.options.host, signal);
  }

  private policyRefusal(policy: Readonly<RemoteDevicePolicy>, name: string, args: unknown, approvalGranted: boolean) {
    return policyRefusal(policy, name, args, approvalGranted, false, isDesktopAccess(name) && this.supportsDesktopControl());
  }

  /** Local principal and device policy are rechecked independently of relay claims. */
  authorizeJob(identity: VerifiedRemoteIdentity, name?: string, args?: unknown): string | undefined {
    const principal = this.options.principals.getOrCreate(identity);
    if (principal.revoked || this.closing) return "unauthorized";
    const policy = this.options.principals.policy(identity);
    if (name?.startsWith("plugin_") && policy.readOnly) return "permission_denied";
    if (name === "mcp_tool_call") {
      if (policy.readOnly || !policy.shell || policy.onlyHere) return "permission_denied";
      if (args !== undefined && !gatewayCallSchema.safeParse(args).success) return "invalid_arguments";
    }
    if (name === "image.capture_screenshot" && args !== undefined && !screenshotSchema.safeParse(args).success) return "invalid_arguments";
    const desktop = name ? desktopOperationForTool(name) : undefined;
    if (desktop && args !== undefined) {
      const parsed = parseDesktopToolInput(desktop, args);
      const validWindowId = process.platform === "linux" ? isLinuxWindowId : isWindowsWindowId;
      if (!parsed.ok || ("target" in parsed.value && !validWindowId(parsed.value.target.windowId))) return "invalid_arguments";
    }
    if (name) return this.policyRefusal(policy, name, args, true)?.code;
    return undefined;
  }

  latestPolicyNarrowing(identity: VerifiedRemoteIdentity): string | undefined {
    return this.options.principals.latestPolicyNarrowing(identity);
  }

  hasDesktopSessionApproval(identity: VerifiedRemoteIdentity, name: string): boolean {
    if (!isDesktopAccess(name) || desktopApprovalMode(this.options.principals.policy(identity)) !== "session") return false;
    const principal = this.options.principals.find(identity);
    return !!principal && !principal.revoked && this.desktopSessionGrants.has(principal.principalId) &&
      this.desktopSessionGrants.get(principal.principalId) === (this.latestPolicyNarrowing(identity) ?? null);
  }

  requiresCommandApproval(identity: VerifiedRemoteIdentity, name: string): boolean {
    const policy = this.options.principals.policy(identity);
    if (isDesktopAccess(name)) {
      const mode = desktopApprovalMode(policy);
      return mode === "always_ask" || (mode === "session" && !this.hasDesktopSessionApproval(identity, name));
    }
    return policy.approvals && APPROVAL_TOOLS.has(name);
  }

  summarizeCommandApproval(identity: VerifiedRemoteIdentity, jobId: string, code: string, name: string, args: unknown): CommandApprovalSummary {
    const policy = this.options.principals.policy(identity);
    const summary = commandApprovalSummary(jobId, code, name, args, this.workspacePath, policy.onlyHere);
    return isDesktopAccess(name) && desktopApprovalMode(policy) === "session"
      ? Object.freeze({ ...summary, executable: "Desktop: allow all tools for this session" }) : summary;
  }

  /** Called only after the connector validates a user's reply to the displayed approval. */
  acceptDesktopSessionApproval(identity: VerifiedRemoteIdentity, name: string, summary: CommandApprovalSummary, policyFence: string | null | undefined): void {
    if (!isDesktopAccess(name) || summary.executable !== "Desktop: allow all tools for this session" ||
        desktopApprovalMode(this.options.principals.policy(identity)) !== "session" ||
        policyFence !== (this.latestPolicyNarrowing(identity) ?? null) || this.authorizeJob(identity, name)) return;
    const principal = this.options.principals.find(identity);
    if (principal && !principal.revoked) this.desktopSessionGrants.set(principal.principalId, policyFence ?? null);
  }

  /** Stop only a process issued to this exact Runner-owned remote principal. */
  async stopStartedProcess(identity: VerifiedRemoteIdentity, processId: string): Promise<boolean> {
    const principal = this.options.principals.find(identity);
    if (!principal) return false;
    const bound = await this.binding(principal);
    const owned = (await bound.binding.managedProcesses.listRun(principal.runId)).find((item) =>
      item.processId === processId && item.sessionId === principal.sessionId &&
      item.actor.role === "remote" && item.actor.id === principal.principalId);
    if (!owned) return false;
    await bound.binding.managedProcesses.stopProcesses([processId]);
    const stopped = (await bound.binding.managedProcesses.listRun(principal.runId)).find((item) => item.processId === processId);
    return stopped?.status === "stopped";
  }
  private beginInvocation(identity: VerifiedRemoteIdentity, name: string, args: unknown, signal?: AbortSignal,
    rawRequest?: string, admittedJobId?: string, onBrokerInvoke?: () => void, beforeBroker?: () => boolean, auditJobId?: string,
    approvalGranted = false, screenshotStopped?: NonNullable<ToolExecutionContext["screenshot"]>["stopped"], batchProgress?: (completed: number) => void): Promise<ToolResult> {
    const callId = `remote-call-${randomUUID()}`;
    const jobId = admittedJobId ?? auditJobId;
    const work = this.pathGuard.withWorkspaceScope(this.workspacePath, () => this.options.principals.policy(identity).onlyHere, async (scope) => {
      let dispatched: ToolResult | undefined;
      let result: ToolResult;
      try {
        if (this.closing) result = failure(callId, name, "runtime_closed", "Remote runtime is closing.");
        else {
          let snapshot: unknown;
          try { snapshot = freezeArguments(structuredClone(args)); }
          catch { snapshot = undefined; }
          result = snapshot === undefined && args !== undefined
            ? failure(callId, name, "invalid_arguments", "Tool arguments cannot be copied safely.")
            : await this.invokeChecked(identity, name, snapshot, callId, signal, rawRequest, admittedJobId, onBrokerInvoke, beforeBroker,
              (value) => { dispatched = value; }, approvalGranted && admittedJobId !== undefined, screenshotStopped, batchProgress);
        }
      } catch (error) {
        this.options.principals.auditStore.recordTool({ role: "remote", ...identity, toolName: safeToolName(name, ALLOWED_TOOLS),
          decision: "failed", outcomeCode: "exception", ...(scope.lastDenied ? { pathCategory: scope.lastDenied.pathCategory } : {}), ...(jobId ? { jobId } : {}) }, isDesktopAccess(name) || auditEnabled(this.options.principals, identity));
        throw error;
      }
      const observed = dispatched ?? result;
      const admittedJob = result.content.find((part) => part.type === "json" && part.value && typeof part.value === "object" && "jobId" in part.value);
      const resultJob = admittedJob?.type === "json" && typeof (admittedJob.value as { jobId?: unknown }).jobId === "string" ? (admittedJob.value as { jobId: string }).jobId : undefined;
      this.options.principals.auditStore.recordTool({ role: "remote", ...identity, toolName: safeToolName(name, ALLOWED_TOOLS),
        ...auditOutcome(observed), ...(scope.lastDenied ? { pathCategory: scope.lastDenied.pathCategory } : {}), ...((jobId ?? resultJob) ? { jobId: jobId ?? resultJob } : {}) }, isDesktopAccess(name) || auditEnabled(this.options.principals, identity));
      return result;
    });
    this.active.add(work);
    void work.finally(() => this.active.delete(work)).catch(() => undefined);
    return work;
  }

  private async invokeChecked(identity: VerifiedRemoteIdentity, name: string, args: unknown, callId: string,
    signal?: AbortSignal, rawRequest?: string, admittedJobId?: string, onBrokerInvoke?: () => void, beforeBroker?: () => boolean,
    onDispatch?: (result: ToolResult) => void, approvalGranted = false, screenshotStopped?: NonNullable<ToolExecutionContext["screenshot"]>["stopped"], batchProgress?: (completed: number) => void): Promise<ToolResult> {
    let principal = this.options.principals.getOrCreate(identity);
    identity = principal.identity;
    if (principal.revoked) return failure(callId, name, "principal_revoked", "Remote principal is revoked.");
    if (!ALLOWED_TOOLS.has(name) || name.startsWith("browser.")) {
      return failure(callId, name, "tool_unavailable", "Tool is unavailable to the remote principal.");
    }
    if (args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).some((key) => AUTHORITY_ARGUMENTS.has(key))) {
      return failure(callId, name, "invalid_arguments", "Tool arguments cannot supply Runner authority.");
    }
    if (name === "image.inspect" && args && typeof args === "object" && Object.hasOwn(args, "artifactHash")) {
      return failure(callId, name, "tool_unavailable", "Artifact-hash inspection is not authorized for remote principals.");
    }
    let refusal = this.policyRefusal(this.options.principals.policy(identity), name, args, approvalGranted || !this.requiresCommandApproval(identity, name));
    if (refusal) return failure(callId, name, refusal.code, refusal.message);
    try { await constrainArguments(this.pathGuard, this.workspacePath, this.options.principals.policy(identity), name, args, `remote:${principal.principalId}`); }
    catch (error) { if (error instanceof RemotePathDeniedError) return failure(callId, name, error.code, error.message); throw error; }
    if (isMutating(name, args) && !this.options.admitEffect) {
      return failure(callId, name, "effect_admission_required", "Durable remote effect admission is unavailable.");
    }
    let bound: BoundRemote;
    try { bound = await this.binding(principal); }
    catch (error) {
      // No tool ran. Say why, rather than leaving the job as a bare outcome_unknown.
      const tooLong = findWindowsPathTooLongError(error);
      if (tooLong) return failure(callId, name, tooLong.code, tooLong.message);
      throw error;
    }
    // Binding and recovery can await; revocation and narrowing must win before dispatch.
    principal = this.options.principals.find(identity)!;
    if (!principal || principal.revoked) return failure(callId, name, "principal_revoked", "Remote principal is revoked.");
    refusal = this.policyRefusal(this.options.principals.policy(identity), name, args, approvalGranted || !this.requiresCommandApproval(identity, name));
    if (refusal) return failure(callId, name, refusal.code, refusal.message);
    const authorize = (): ToolResult | undefined => {
      const current = this.options.principals.find(identity);
      if (!current || current.revoked) return failure(callId, name, "principal_revoked", "Remote principal is revoked.");
      principal = current;
      const currentRefusal = this.policyRefusal(this.options.principals.policy(identity), name, args, approvalGranted || !this.requiresCommandApproval(identity, name));
      if (currentRefusal) return failure(callId, name, currentRefusal.code, currentRefusal.message);
      if (this.closing || signal?.aborted) return failure(callId, name, "tool_cancelled", "Remote invocation was cancelled.");
      if (beforeBroker && !beforeBroker()) return failure(callId, name, "unauthorized", "Remote authorization changed before dispatch.");
      return undefined;
    };
    const dispatch = async (): Promise<ToolResult> => {
      const denied = authorize();
      if (denied) return denied;
      let dispatchArgs: unknown;
      try { dispatchArgs = await constrainArguments(this.pathGuard, this.workspacePath, this.options.principals.policy(identity), name, args, `remote:${principal.principalId}`); }
      catch (error) { if (error instanceof RemotePathDeniedError) { const result = failure(callId, name, error.code, error.message); onDispatch?.(result); return result; } throw error; }
      const crossSession = await this.crossSession(identity, principal, bound, callId, name, dispatchArgs, onBrokerInvoke);
      if (crossSession) { onDispatch?.(crossSession); return crossSession; }
      dispatchArgs = withoutSessionFlags(name, dispatchArgs);
      onBrokerInvoke?.();
      // A Remote client gets image_inspect's image as MCP image content in the result (remote-connector.ts), as local MCP does.
      const result = await bound.broker.invoke({ type: "tool_call", callId, name, arguments: dispatchArgs }, {
        runId: principal.runId, sessionId: principal.sessionId,
        actor: { role: "remote", id: principal.principalId }, workspacePath: this.workspacePath,
        ...(signal ? { signal } : {}), ...(name === "image.inspect" ? { imageInput: true } : {}),
        ...(name === "image.capture_screenshot" ? { screenshot: { authorize: () => !authorize(), stopped: screenshotStopped } } : {}),
        ...(desktopOperationForTool(name) ? { desktop: { authorize: () => !authorize(), stopped: screenshotStopped, batchProgress } } : {}),
      });
      if (!result.isError && (name === "fs.write" || name === "fs.move") && args && typeof args === "object" && !Array.isArray(args)) {
        const dest = (args as Record<string, unknown>)[name === "fs.write" ? "path" : "destination"];
        if (typeof dest === "string") {
          try { await this.pathGuard.assertAllowedAfterCreate(resolve(this.workspacePath, dest), "write", { toolName: name, principal: principal.principalId }); }
          catch (cause) { if (cause instanceof RemotePathDeniedError) { const denied = failure(callId, name, cause.code, cause.message); onDispatch?.(denied); return denied; } throw cause; }
        }
      }
      if (name === "process.list" && (args as { allSessions?: unknown } | undefined)?.allSessions === true && !result.isError) {
        const others = (await this.peerProcesses(identity)).map(({ peer, item }) => ({ processId: item.processId,
          session: remoteSessionCode(peer.identity.clientId) ?? "another app", command: [item.command, ...item.args].join(" ").slice(0, 200),
          status: item.status, ...(item.exitCode !== null ? { exitCode: item.exitCode } : {}), startedAt: item.startedAt }));
        const listed = { ...result, content: result.content.map((part) => part.type === "json" && part.value && typeof part.value === "object"
          ? { type: "json" as const, value: { ...(part.value as object), otherSessions: others } } : part) };
        onDispatch?.(listed);
        return listed;
      }
      onDispatch?.(result);
      return result;
    };
    if (isMutating(name, args)) {
      return await this.options.admitEffect!({ principal, callId, toolName: name, workspacePath: this.workspacePath,
        arguments: args, ...(rawRequest !== undefined ? { rawRequest } : {}),
        ...(admittedJobId !== undefined ? { admittedJobId } : {}), authorize }, dispatch);
    }
    return await dispatch();
  }

  /**
   * Processes other conversations of this account started on this device. Each conversation is its own principal and run,
   * so this observes their runs through the trusted control plane, and only bindings that are already live: binding a
   * peer's run would recover it. Their output is read-only here and the owner's grants are never used.
   */
  private async peerProcesses(identity: VerifiedRemoteIdentity): Promise<{ peer: RemotePrincipal; bound: BoundRemote; item: ManagedProcessObservation }[]> {
    const found: { peer: RemotePrincipal; bound: BoundRemote; item: ManagedProcessObservation }[] = [];
    for (const peer of this.options.principals.peers(identity)) {
      const pending = this.bindings.get(peer.principalId);
      if (!pending) continue;
      let bound: BoundRemote;
      try { bound = await pending; } catch { continue; }
      for (const item of await bound.binding.managedProcesses.listRun(peer.runId)) {
        if (item.sessionId === peer.sessionId && item.actor.role === "remote" && item.actor.id === peer.principalId) found.push({ peer, bound, item });
      }
    }
    return found;
  }

  /** A read or stop of another conversation's process; undefined lets the call go to this conversation's own broker. */
  private async crossSession(identity: VerifiedRemoteIdentity, principal: RemotePrincipal, bound: BoundRemote, callId: string,
    name: string, args: unknown, onStop?: () => void): Promise<ToolResult | undefined> {
    const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
    const reading = name === "process.read_output";
    if ((!reading && !(name === "process.signal" && input.otherSession === true)) || typeof input.processId !== "string") return undefined;
    const own = (await bound.binding.managedProcesses.listRun(principal.runId)).some((item) => item.processId === input.processId);
    if (own) return undefined;
    const match = (await this.peerProcesses(identity)).find(({ item }) => item.processId === input.processId);
    if (!match) return reading ? undefined : failure(callId, name, "process_not_found", "No other conversation still connected to this device owns that process.");
    const session = remoteSessionCode(match.peer.identity.clientId) ?? "another app";
    if (reading) {
      const limit = Number(input.tailBytes ?? input.maxBytes ?? 8192);
      const value = { processId: match.item.processId, session, status: match.item.status,
        ...(match.item.exitCode !== null ? { exitCode: match.item.exitCode } : {}),
        stdout: match.item.stdout.slice(-limit), stderr: match.item.stderr.slice(-limit),
        note: "Session " + session + " owns this process, so this is a read-only tail of its latest output; cursor, waitMs, until and lines work only there." };
      return { callId, toolName: name, content: [{ type: "json", value }], isError: false };
    }
    onStop?.();
    await match.bound.binding.managedProcesses.stopProcesses([match.item.processId]);
    const after = (await match.bound.binding.managedProcesses.listRun(match.peer.runId)).find((item) => item.processId === match.item.processId);
    return { callId, toolName: name, content: [{ type: "json", value: { processId: match.item.processId, session, status: after?.status ?? "stopped",
      ...(after && after.exitCode !== null ? { exitCode: after.exitCode } : {}) } }], isError: false };
  }

  private binding(principal: RemotePrincipal): Promise<BoundRemote> {
    if (this.partialBindings.has(principal.principalId)) {
      return Promise.reject(new Error("Remote execution cleanup remains unverified."));
    }
    const existing = this.bindings.get(principal.principalId);
    if (existing) return existing;
    const created = this.createBinding(principal);
    this.bindings.set(principal.principalId, created);
    void created.catch(() => { if (this.bindings.get(principal.principalId) === created) this.bindings.delete(principal.principalId); });
    return created;
  }

  private async createBinding(principal: RemotePrincipal): Promise<BoundRemote> {
    return await createGovernedBinding({ ...this.options, pathGuard: this.pathGuard }, this.workspacePath, principal.runId, ALLOWED_TOOLS,
      (binding, ledger) => this.partialBindings.set(principal.principalId, { binding, ledger }));
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.active]);
    const failures: unknown[] = [];
    for (const [id, partial] of this.partialBindings) {
      try { await partial.binding.close(); partial.ledger?.close(); this.partialBindings.delete(id); }
      catch (error) { failures.push(error); }
    }
    for (const [id, pending] of this.bindings) {
      try {
        const bound = await pending;
        await bound.binding.close();
        bound.ledger.close();
        this.bindings.delete(id);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Remote execution cleanup remains unverified.");
  }
}

type GovernedOptions = Pick<RemoteToolRuntimeOptions, "host" | "permissionProfile" | "capabilitiesConfig" | "protectedLocations" | "pathGuard" | "stateDirectory" | "deviceDirectory" | "extensionDirectories" | "installerBinDirectories">;

async function createGovernedBinding(
  options: GovernedOptions, workspacePath: string, runId: string, allowed: ReadonlySet<string>,
  onPartial: (binding: ExecutionHostRunBinding, ledger?: SqliteToolLedger) => void, localMcpDepth?: number,
): Promise<BoundRemote> {
  const capabilityContract = await createRunnerCapabilityContract(options.capabilitiesConfig);
  const binding = await options.host.bindRun({ runId, permissionProfile: options.permissionProfile,
    capabilityContract, capabilitiesConfig: options.capabilitiesConfig,
    ...(localMcpDepth !== undefined ? { localMcpDepth } : {}) });
  let ledger: SqliteToolLedger | undefined;
  try {
    const recovery = await binding.recover({ maxRecords: DEFAULT_STREAMING_RECOVERY_MAX_RECORDS, timeoutMs: AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS });
    if (recovery.subprocess.some((entry) => entry.state !== "cleaned") ||
      recovery.streaming.outcomes.some((entry) => entry.disposition !== "cleaned") ||
      recovery.streaming.sessionOutcomes.some((entry) => !["reattached", "cleanup_released"].includes(entry.disposition)) ||
      recovery.streaming.lateCleanupFailures.length > 0 || recovery.isolation.some((entry) => entry.blockers.length > 0)) {
      throw new Error("Remote execution recovery is blocked.");
    }
    ledger = new SqliteToolLedger(join(binding.runRoot, "remote-tool-ledger.sqlite"));
    const pathGuard = remotePathGuardFor(options);
    const broker = new ToolBroker({ permissionProfile: localMcpDepth === undefined ? options.permissionProfile : "project", workspacePath,
      git: binding.git, artifacts: options.host.artifacts, executionGrants: binding.executionGrants, ledger, pathGuard,
      ...(localMcpDepth !== undefined ? { approve: async (request) => !request.outsideWorkspace } : {}) });
    const tools = [
      ...createFilesystemTools({ artifacts: options.host.artifacts, pathGuard }), ...createGitTools(binding.git),
      ...createDesktopTools(process.platform === "linux" ? createLinuxDesktopBackend(options.host) :
        createWindowsDesktopBackend(options.host), options.host.artifacts),
      // The same process tools Build's workers get (worker-runtime.ts); a client only sees them by its own names.
      ...createProcessTools({ execution: binding.commandExecution, names: "mcp",
        support: processRunSupport(binding.managedProcesses, options.host.artifacts) }),
      ...createManagedProcessTools(binding.managedProcesses, { names: "mcp" }),
      // Both surfaces return the image in the result itself; Remote's has to fit the connector's inline result.
      ...createMcpImageTools({ artifacts: options.host.artifacts, pathGuard,
        capture: (input, signal, control) => captureDesktopScreenshot(options.host, input, signal, control),
        inlineDelivery: { maxBytes: localMcpDepth === undefined ? REMOTE_IMAGE_LIMITS.maxBytes : IMAGE_LIMITS.maxDeliveredBytes } }),
      ...createImageTools({ artifacts: options.host.artifacts, pathGuard,
        inlineDelivery: { maxBytes: localMcpDepth === undefined ? REMOTE_IMAGE_LIMITS.maxBytes : IMAGE_LIMITS.maxDeliveredBytes } }),
    ];
    for (const tool of tools) if (allowed.has(tool.definition.name) && tool.definition.lifecycle !== true) broker.register(tool);
    return { binding, broker, ledger, pathGuard };
  } catch (error) {
    try { await binding.close(); ledger?.close(); }
    catch (cleanup) {
      onPartial(binding, ledger);
      throw new AggregateError([error, cleanup], "Remote binding cleanup remains unverified.");
    }
    throw error;
  }
}

const LOCAL_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  files_read: "fs.read", files_list: "fs.list", files_search: "fs.search", files_write: "fs.write",
  files_patch: "fs.patch", files_move: "fs.move", files_delete: "fs.delete",
  process_start: "process.start", process_run: "process.run", process_read_output: "process.read_output",
  process_write_stdin: "process.write_stdin", process_interact: "process.interact", process_signal: "process.signal", process_list: "process.list",
  git_status: "git.status", git_diff: "git.diff", git_log: "git.log", image_inspect: "image.inspect",
  capture_screenshot: "image.capture_screenshot", show_image: "image.show",
  desktop_windows_list: "desktop.windows_list", desktop_window_focus: "desktop.window_focus", desktop_paste_text: "desktop.paste_text", desktop_click: "desktop.click", desktop_keypress: "desktop.keypress", desktop_scroll: "desktop.scroll", desktop_window_resize: "desktop.window_resize", desktop_inspect: "desktop.inspect", desktop_move: "desktop.move", desktop_drag: "desktop.drag", desktop_wait_for: "desktop.wait_for", desktop_snapshot: "desktop.snapshot", desktop_batch: "desktop.batch", desktop_clipboard_get: "desktop.clipboard_get", desktop_clipboard_set: "desktop.clipboard_set",
});
const LOCAL_ALLOWED = new Set(roleAllowList("local_mcp", "local_mcp"));
/**
 * Several files in one call, as the relay gives them (batch_files_* in aiboard-tunnel's mcp-tools.ts and mcp-gateway.ts).
 * Claude Code runs calls that change things one at a time, so a files_patch per file costs the model a whole turn each.
 * Nothing new reaches the broker: each file is an ordinary files_read or files_patch through invoke, checked and audited
 * on its own. Reads run BATCH_READ_PARALLEL at a time; patches run in order, each with the batch key plus "-<n>".
 */
const LOCAL_BATCH_TOOLS: Readonly<Record<string, string>> = Object.freeze({ batch_files_read: "files_read", batch_files_patch: "files_patch" });
const MAX_BATCH_FILES = 20;
const BATCH_READ_PARALLEL = 4;
/** Leaves room for the "-<n>" each file's key gets, within the 128 a key may have. */
const BATCH_KEY = /^[A-Za-z0-9._:-]{1,120}$/;

export interface LocalMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly type: "object"; readonly [key: string]: unknown };
  readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean };
}

export interface LocalMcpOwner {
  readonly identity: LocalMcpIdentity;
  readonly runId: string;
  readonly sessionId: string;
  readonly depth: number;
}

export interface LocalMcpPolicyOptions {
  readonly policy?: () => Readonly<RemoteDevicePolicy>;
  readonly policyIdentity?: () => VerifiedRemoteIdentity | undefined;
  readonly auditStore?: RemoteAuditStore;
}

export function createLocalMcpOwner(depth: number): LocalMcpOwner {
  return Object.freeze({ identity: Object.freeze({ kind: "local_mcp", localClientId: `local-mcp-${randomUUID()}` }),
    runId: `local-mcp-run-${randomUUID()}`, sessionId: `local-mcp-session-${randomUUID()}`, depth });
}

/** One socket-owned identity and one exact managed-process owner. */
export class LocalMcpToolSession {
  private readonly controller = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private bound?: Promise<BoundRemote>;
  private partial?: { binding: ExecutionHostRunBinding; ledger?: SqliteToolLedger };
  private closed = false;
  private closing?: Promise<void>;
  private readonly pathGuard: RemotePathGuard;

  constructor(private readonly options: GovernedOptions & LocalMcpPolicyOptions & { workspacePath: string }, readonly owner: LocalMcpOwner) {
    if (!isAbsolute(options.workspacePath)) throw new Error("Local MCP workspace must be absolute.");
    this.pathGuard = remotePathGuardFor(options);
  }

  private binding(): Promise<BoundRemote> {
    if (this.closed) throw new Error("Local MCP session is revoked.");
    if (this.partial) throw new Error("Local MCP execution cleanup remains unverified.");
    return this.bound ??= createGovernedBinding({ ...this.options, pathGuard: this.pathGuard }, resolve(this.options.workspacePath), this.owner.runId, LOCAL_ALLOWED,
      (binding, ledger) => { this.partial = { binding, ledger }; }, this.owner.depth);
  }

  async recover(): Promise<void> { await this.binding(); }

  async pathAuditRecords(): Promise<readonly import("./remote-path-guard.js").RemotePathAuditRecord[]> {
    return (await this.binding()).pathGuard.auditRecords();
  }

  async list(): Promise<LocalMcpToolDefinition[]> {
    const bound = await this.binding();
    if (this.closed) throw new Error("Local MCP session is revoked.");
    const definitions = new Map(bound.broker.definitions().map((definition) => [definition.name, definition]));
    const tools: LocalMcpToolDefinition[] = Object.entries(LOCAL_TOOLS).filter(([, internal]) => !desktopOperationForTool(internal)).map(([name, internal]) => {
      const definition = definitions.get(internal);
      if (!definition) throw new Error(`Local MCP tool ${name} is unavailable.`);
      const schema = structuredClone(definition.inputSchema) as { type: "object"; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
      if (name === "process_read_output") schema.properties = { ...schema.properties, view: { enum: ["output", "snapshot"] } };
      // The hash has a default, the revision this session last read or wrote, and a missing one is never sent as an empty check.
      if (name === "files_patch") schema.required = schema.required?.filter((key) => key !== "expectedSha256");
      if (name === "image_inspect") {
        delete schema.properties?.artifactHash;
        schema.required = ["path"];
      }
      if (MUTATING_TOOLS.has(internal)) {
        schema.properties = { ...schema.properties, idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" } };
        schema.required = [...(schema.required ?? []), "idempotencyKey"];
      }
      if (desktopOperationForTool(internal) && Array.isArray(schema.oneOf)) {
        for (const variant of schema.oneOf as Array<{ properties?: Record<string, unknown>; required?: string[] }>) {
          variant.properties = { ...variant.properties, idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" } };
          variant.required = [...(variant.required ?? []), "idempotencyKey"];
        }
      }
      const mutating = MUTATING_TOOLS.has(internal);
      const readOnly = definition.readOnly && internal !== "fs.search";
      const description = name === "image_inspect" ? "Inspect an image file in the project and return its bounded visual content." : definition.description;
      return { name, description: description + (mutating ? " The local call completes inline; job APIs are unavailable." : "") + " Artifact retrieval is not available.", inputSchema: schema,
        annotations: { readOnlyHint: readOnly, destructiveHint: mutating, idempotentHint: readOnly, openWorldHint: (internal.startsWith("process.") || !!desktopOperationForTool(internal)) && mutating } };
    });
    // A batch entry is files_patch's own arguments, less the key: the batch has one, and each file gets it plus "-<n>".
    const patch = tools.find((tool) => tool.name === "files_patch")!;
    const { idempotencyKey: _key, ...patchProperties } = (patch.inputSchema.properties ?? {}) as Record<string, unknown>;
    const patchItem = { ...structuredClone(patch.inputSchema), properties: patchProperties,
      required: ((patch.inputSchema.required ?? []) as string[]).filter((key) => key !== "idempotencyKey") };
    return [...tools,
      { name: "batch_files_read", description: `Read several whole files in one call (2 to ${MAX_BATCH_FILES} paths). Each comes back as files_read gives it, with its sha256, so it can be patched next.`,
        inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string", minLength: 1 }, minItems: 2, maxItems: MAX_BATCH_FILES } }, required: ["paths"], additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      { name: "batch_files_patch", description: `Exact search and replace in several files in one call (2 to ${MAX_BATCH_FILES}), each file applied atomically on its own; the result lists each file. As with files_patch, read a file first; expectedSha256 defaults to the revision you last read or wrote.`,
        inputSchema: { type: "object", properties: { files: { type: "array", items: patchItem, minItems: 2, maxItems: MAX_BATCH_FILES },
          idempotencyKey: { type: "string", pattern: BATCH_KEY.source } }, required: ["files", "idempotencyKey"], additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } }];
  }

  invoke(name: string, input: unknown, requestSignal?: AbortSignal): Promise<ToolResult> {
    if (Object.hasOwn(LOCAL_BATCH_TOOLS, name)) return this.invokeBatch(name, input);
    const work = this.pathGuard.withWorkspaceScope(resolve(this.options.workspacePath), () => true, async (scope) => {
      const identity = this.options.policyIdentity?.();
      let result: ToolResult;
      try { result = await this.invokeChecked(name, input, requestSignal); }
      catch (error) {
        this.options.auditStore?.recordTool({ role: "local_mcp", ...(identity ?? {}), clientId: this.owner.identity.localClientId,
          toolName: safeToolName(LOCAL_TOOLS[name] ?? "unknown", LOCAL_ALLOWED), decision: "failed", outcomeCode: "exception",
          ...(scope.lastDenied ? { pathCategory: scope.lastDenied.pathCategory } : {}) }, this.currentPolicy().audit);
        throw error;
      }
      this.options.auditStore?.recordTool({ role: "local_mcp", ...(identity ?? {}), clientId: this.owner.identity.localClientId,
        toolName: safeToolName(LOCAL_TOOLS[name] ?? "unknown", LOCAL_ALLOWED), ...auditOutcome(result),
        ...(scope.lastDenied ? { pathCategory: scope.lastDenied.pathCategory } : {}) }, this.currentPolicy().audit);
      return result;
    });
    this.active.add(work);
    void work.finally(() => this.active.delete(work)).catch(() => undefined);
    return work;
  }

  private async invokeBatch(name: string, input: unknown): Promise<ToolResult> {
    const callId = `local-batch-${randomUUID()}`;
    if (this.closed) return failure(callId, name, "principal_revoked", "Local MCP session is revoked.");
    if (!input || typeof input !== "object" || Array.isArray(input)) return failure(callId, name, "invalid_arguments", "Tool arguments must be an object.");
    const args = withoutNulls(input) as Record<string, unknown>;
    const reading = name === "batch_files_read";
    const field = reading ? "paths" : "files";
    if (Object.keys(args).some((key) => key !== field && (reading || key !== "idempotencyKey"))) return failure(callId, name, "invalid_arguments", "Unknown tool argument.");
    const list = args[field];
    if (!Array.isArray(list) || list.length < 2 || list.length > MAX_BATCH_FILES) return failure(callId, name, "invalid_arguments", `${field} takes 2 to ${MAX_BATCH_FILES} entries.`);
    const key = args.idempotencyKey;
    if (!reading && (typeof key !== "string" || !BATCH_KEY.test(key))) return failure(callId, name, "invalid_arguments", "A valid idempotencyKey is required.");
    const items: Array<Record<string, unknown> & { path: string }> = [];
    for (const [index, entry] of list.entries()) {
      const item: unknown = reading ? { path: entry } : entry;
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof (item as { path?: unknown }).path !== "string" ||
        (item as { path: string }).path.length === 0 || Object.hasOwn(item, "idempotencyKey")) {
        return failure(callId, name, "invalid_arguments", `${field} entry ${index + 1} is not ${reading ? "a path" : "one file's files_patch arguments, without idempotencyKey"}.`);
      }
      const one = item as Record<string, unknown> & { path: string };
      items.push(reading ? one : { ...one, idempotencyKey: `${key as string}-${index + 1}` });
    }
    const single = LOCAL_BATCH_TOOLS[name]!;
    const results: ToolResult[] = new Array(items.length);
    if (reading) {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(BATCH_READ_PARALLEL, items.length) }, async () => {
        while (next < items.length) { const index = next++; results[index] = await this.invoke(single, items[index]); }
      }));
    } else {
      for (const [index, item] of items.entries()) results[index] = await this.invoke(single, item);
    }
    const failed = results.filter((result) => result.isError);
    const texts = results.map((result) => JSON.stringify(result.content));
    // A refusal that is not about any one file (a revoked session) comes back once, as a single call gives it.
    if (failed.length === results.length && texts.every((text) => text === texts[0])) return { ...results[0]!, callId, toolName: name };
    const isError = reading ? failed.length === results.length : failed.length > 0;
    return { callId, toolName: name, isError,
      // The header carries its own line breaks: Claude Code joins a result's text blocks with nothing between them.
      content: results.flatMap((result, index) => [{ type: "text" as const,
        text: `${index === 0 ? "" : "\n"}=== ${items[index]!.path}${result.isError ? " (failed)" : ""}\n` }, ...result.content]),
      ...(isError ? { error: { code: "batch_failed", message: `${failed.length} of ${results.length} files failed.` } } : {}) };
  }

  private async invokeChecked(name: string, input: unknown, requestSignal?: AbortSignal): Promise<ToolResult> {
    let callId = `local-call-${randomUUID()}`;
    const internal = Object.hasOwn(LOCAL_TOOLS, name) ? LOCAL_TOOLS[name] : undefined;
    if (this.closed) return failure(callId, name, "principal_revoked", "Local MCP session is revoked.");
    if (!internal) return failure(callId, name, "tool_unavailable", "Tool is unavailable to local MCP.");
    if (desktopOperationForTool(internal)) return failure(callId, name, "permission_denied", "Desktop access currently requires remote MCP owner approval and durable admission.");
    if (!input || typeof input !== "object" || Array.isArray(input)) return failure(callId, name, "invalid_arguments", "Tool arguments must be an object.");
    let args: Record<string, unknown>;
    try { args = withoutNulls(structuredClone(input)) as Record<string, unknown>; } catch { return failure(callId, name, "invalid_arguments", "Tool arguments cannot be copied safely."); }
    if (Object.keys(args).some((key) => AUTHORITY_ARGUMENTS.has(key) || ["root", "repoPath", "deviceId"].includes(key))) return failure(callId, name, "invalid_arguments", "Tool arguments cannot supply Runner authority.");
    if (internal === "image.inspect" && Object.hasOwn(args, "artifactHash")) return failure(callId, name, "tool_unavailable", "Artifact-hash inspection is unavailable.");
    if (args.env && typeof args.env === "object" && Object.keys(args.env).some((key) => key.toUpperCase() === "AIBOARD_MCP_DEPTH")) return failure(callId, name, "invalid_arguments", "MCP ancestry is Runner-owned.");
    let refusal = policyRefusal(this.currentPolicy(), internal, args, false, true);
    if (refusal) return failure(callId, name, refusal.code, refusal.message);
    if (MUTATING_TOOLS.has(internal)) {
      if (typeof args.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(args.idempotencyKey)) return failure(callId, name, "invalid_arguments", "A valid idempotencyKey is required.");
      callId = `local-key-${createHash("sha256").update(args.idempotencyKey).digest("hex")}`;
      delete args.idempotencyKey;
    }
    let target = internal;
    if (name === "process_read_output" && args.view !== undefined) {
      if (args.view !== "output" && args.view !== "snapshot") return failure(callId, name, "invalid_arguments", "Invalid process output view.");
      if (args.view === "snapshot") {
        if (Object.keys(args).some((key) => key !== "view" && key !== "processId")) return failure(callId, name, "invalid_arguments", "Snapshot view only accepts processId.");
        target = "process.poll";
      }
      delete args.view;
    }
    try {
      args = await constrainArguments(this.pathGuard, this.options.workspacePath, this.currentPolicy(), internal, args, `local_mcp:${this.owner.identity.localClientId}`, true) as Record<string, unknown>;
      freezeArguments(args);
      const bound = await this.binding();
      if (this.closed || this.controller.signal.aborted) return failure(callId, name, "principal_revoked", "Local MCP session is revoked.");
      refusal = policyRefusal(this.currentPolicy(), internal, args, false, true);
      if (refusal) return failure(callId, name, refusal.code, refusal.message);
      args = await constrainArguments(this.pathGuard, this.options.workspacePath, this.currentPolicy(), internal, args, `local_mcp:${this.owner.identity.localClientId}`, true) as Record<string, unknown>;
      if (this.closed || this.controller.signal.aborted) return failure(callId, name, "principal_revoked", "Local MCP session is revoked.");
      const definition = bound.broker.definitions().find((item) => item.name === target);
      const properties = definition?.inputSchema.properties;
      if (target !== "image.capture_screenshot" && !desktopOperationForTool(target) && (!properties || typeof properties !== "object" || Object.keys(args).some((key) => !Object.hasOwn(properties, key)))) {
        return failure(callId, name, "invalid_arguments", "Unknown tool argument.");
      }
      return await bound.broker.invoke({ type: "tool_call", callId, name: target, arguments: args }, {
        runId: this.owner.runId, sessionId: this.owner.sessionId, actor: { role: "local_mcp", id: this.owner.identity.localClientId },
        workspacePath: resolve(this.options.workspacePath),
        signal: requestSignal ? AbortSignal.any([requestSignal, this.controller.signal]) : this.controller.signal,
        ...(target === "image.inspect" ? { imageInput: true } : {}),
        ...(desktopOperationForTool(target) ? { desktop: { authorize: () =>
          this.owner.depth === 0 && !this.closed && !this.controller.signal.aborted && !requestSignal?.aborted &&
          !policyRefusal(this.currentPolicy(), internal, args, false, true) } } : {}),
        ...(target === "image.capture_screenshot" ? { screenshot: { authorize: () =>
          !this.closed && !policyRefusal(this.currentPolicy(), internal, args, false, true) } } : {}),
      });
    } catch (error) {
      if (this.closed) return failure(callId, name, "principal_revoked", "Local MCP session is revoked.");
      if (error instanceof RemotePathDeniedError) return failure(callId, name, error.code, error.message);
      return failure(callId, name, "tool_refused", error instanceof Error ? error.message : "Tool refused.");
    }
  }

  private currentPolicy(): Readonly<RemoteDevicePolicy> { return this.options.policy?.() ?? DEFAULT_REMOTE_DEVICE_POLICY; }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const work = this.closeOnce();
    this.closing = work;
    void work.finally(() => { if (this.closing === work) this.closing = undefined; }).catch(() => undefined);
    return work;
  }

  private async closeOnce(): Promise<void> {
    this.closed = true;
    this.controller.abort();
    await Promise.allSettled([...this.active]);
    const failures: unknown[] = [];
    if (this.bound) {
      let bound: BoundRemote | undefined;
      try { bound = await this.bound; } catch { this.bound = undefined; }
      if (bound) {
        try { await bound.binding.close(); bound.ledger.close(); this.bound = undefined; }
        catch (error) { failures.push(error); }
      }
    }
    if (this.partial) {
      try { await this.partial.binding.close(); this.partial.ledger?.close(); this.partial = undefined; }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Local MCP execution cleanup remains unverified.");
  }
}

function isDesktopAccess(name: string): boolean { return name === "image.capture_screenshot" || !!desktopOperationForTool(name); }

function policyRefusal(policy: Readonly<RemoteDevicePolicy>, name: string, args: unknown, approvalGranted = false, local = false,
  desktopAvailable = false): { code: string; message: string } | undefined {
  const desktop = desktopOperationForTool(name);
  if (desktop && (local || policy.onlyHere || policy.readOnly || desktopApprovalMode(policy) === "disabled" || !desktopAvailable)) {
    return { code: "permission_denied", message: "Desktop control requires a supported interactive session and full device access outside the project." };
  }
  if (desktop && !approvalGranted && desktopApprovalMode(policy) !== "always_allow") {
    return { code: "approval_required", message: "A local desktop approval is required." };
  }
  if (name === "image.capture_screenshot" && (policy.onlyHere || policy.readOnly || desktopApprovalMode(policy) === "disabled" || (process.platform !== "win32" && !desktopAvailable))) {
    return { code: "permission_denied", message: "Desktop capture requires a supported interactive session and device access outside the project." };
  }
  if (policy.readOnly && isMutating(name, args)) {
    return { code: "permission_denied", message: "Device policy is read-only." };
  }
  if (!policy.shell && SHELL_TOOLS.has(name)) return { code: "permission_denied", message: "Device policy disables process launch and input." };
  if (!approvalGranted && (name === "image.capture_screenshot" && !local ? desktopApprovalMode(policy) !== "always_allow" : !desktop && policy.approvals && APPROVAL_TOOLS.has(name))) return { code: "approval_required", message: "A local command approval is required." };
  return undefined;
}

async function constrainArguments(
  guard: RemotePathGuard, workspace: string, policy: Readonly<RemoteDevicePolicy>, name: string,
  value: unknown, principal: string, localProject = false,
): Promise<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const args = value as Record<string, unknown>;
  const context = { toolName: name, principal };
  if ((policy.onlyHere || localProject) && (name.startsWith("fs.") || (name === "image.inspect" || name === "image.show"))) {
    const mode = name === "fs.delete" ? "delete" : name === "fs.write" || name === "fs.patch" || name === "fs.move" ? "write" : "read";
    for (const key of ["path", "source", "destination"]) {
      if (typeof args[key] === "string") await guard.assertAllowed(resolve(workspace, args[key] as string), mode, context);
    }
  }
  if ((policy.onlyHere || localProject) && (name === "process.start" || name === "process.run")) {
    if (args.cwd === undefined || typeof args.cwd === "string") {
      await guard.assertWithinWorkspace(resolve(workspace, typeof args.cwd === "string" ? args.cwd : "."), workspace, context);
      if (policy.onlyHere) return Object.freeze({ ...args, cwd: "." });
    }
  }
  return value;
}

function auditEnabled(principals: RemotePrincipalStore, identity: VerifiedRemoteIdentity): boolean {
  try { return principals.policy(identity).audit; } catch { return true; }
}

function safeToolName(name: string, allowed: ReadonlySet<string>): string {
  return allowed.has(name) ? name : "unknown";
}

function auditOutcome(result: ToolResult): { decision: "allowed" | "denied" | "refused" | "failed"; reasonCode?: string; outcomeCode: string } {
  if (!result.isError) return { decision: "allowed", outcomeCode: "ok" };
  const code = result.error?.code ?? "tool_error";
  const decision = ["path_denied", "outside_only_here", "permission_denied", "principal_revoked"].includes(code) ? "denied"
    : ["tool_unavailable", "invalid_arguments", "approval_required", "effect_admission_required", "tool_refused"].includes(code) ? "refused" : "failed";
  return { decision, reasonCode: code, outcomeCode: "error" };
}

function isMutating(name: string, args: unknown): boolean {
  return MUTATING_TOOLS.has(name) || (name === "fs.search" && args !== null && typeof args === "object" &&
    "cancel" in args && args.cancel === true);
}

function freezeArguments(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value && typeof value === "object") {
    if (seen.has(value)) throw new Error("Cyclic tool arguments are invalid.");
    seen.add(value);
    for (const child of Object.values(value)) freezeArguments(child, seen);
    Object.freeze(value);
  }
  return value;
}

/** allSessions and otherSession are the Runner's own; the managed-process tools take neither. */
function withoutSessionFlags(name: string, args: unknown): unknown {
  if ((name !== "process.list" && name !== "process.signal") || !args || typeof args !== "object" || Array.isArray(args)) return args;
  const { allSessions: _all, otherSession: _other, ...rest } = args as Record<string, unknown>;
  return rest;
}

function failure(callId: string, toolName: string, code: string, message: string): ToolResult {
  return { callId, toolName, content: [{ type: "text", text: message }], isError: true, error: { code, message } };
}

/**
 * The arguments without their null properties, as the relay does (withoutNulls in aiboard-tunnel's mcp-gateway.ts).
 * No tool argument takes null, and models fill in every field of an object they use part of (until: {pattern, port: null}),
 * so null means the field is not set. Not inside env: its keys are variable names, where null could mean unset, which no
 * tool does, so it stays an error there.
 */
function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null).map(([key, entry]) => [key, key === "env" ? entry : withoutNulls(entry)]));
}
