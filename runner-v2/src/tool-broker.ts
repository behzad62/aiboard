import { RUNNER_VISUAL_TOOLS } from "./image-tools.js";
import type { RunGitExecutionContext } from "./git-run-context.js";
import { lstat, realpath } from "node:fs/promises";
import { authorizeFilesystemMutation, captureFilesystemMutation, filesystemMutationFailure,
  isFilesystemMutation, filesystemMutationWorkspace, isOpenRouterApplyPatch } from "./filesystem-mutation-fence.js";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

import type { ArtifactStore } from "./artifact-store.js";
import {
  BudgetExceededError,
  type BudgetLedger,
} from "./budget-ledger.js";
import type {
  NativeTool,
  ToolAccessRequest,
  ToolCallBlock,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionOutput,
  ToolResult,
} from "./agent-contracts.js";
import type { PermissionProfile } from "./contracts.js";
import {
  ExecutionGrantError,
  MAX_EXECUTION_GRANT_TTL_MS,
  createExecutionGrantAuthority,
  type ExecutionGrantAuthority,
  type OpaqueExecutionGrant,
} from "./execution-grants.js";
import { createAiboardHomeDeny } from "./aiboard-home-paths.js";
import { RemotePathDeniedError, type FixedPathDeny, type RemotePathGuard } from "./remote-path-guard.js";
import { PROTECTED_RUNNER_LIFECYCLE_TOOL_NAMES } from "./runner-extension.js";
import { findWindowsPathTooLongError } from "./windows-path-limits.mjs";
import {
  ToolRegistry,
  type AgentToolRuntime,
} from "./tool-registry.js";
import {
  toolInvocationFingerprint,
  toolInvocationKey,
  type ToolInvocationLedger,
} from "./tool-ledger.js";

const MAX_ARTIFACT_SPILL_PREVIEW_BYTES = 16 * 1024;

export interface ToolApprovalRequest {
  runId: string;
  sessionId: string;
  callId: string;
  toolName: string;
  extensionId?: string;
  actor: ToolExecutionContext["actor"];
  permissionProfile: PermissionProfile;
  access: ToolAccessRequest;
  outsideWorkspace: boolean;
  occurredAt: string;
}

export interface ToolAuditRecord {
  callId: string;
  toolName: string;
  extensionId?: string;
  runId: string;
  sessionId: string;
  actor: ToolExecutionContext["actor"];
  startedAt: string;
  finishedAt: string;
  decision: "allowed" | "approved" | "denied" | "rejected";
  capability?: string;
  outsideWorkspace: boolean;
  isError: boolean;
  errorCode?: string;
  pathCategory?: string;
  pathDenialReason?: string;
}

export interface ToolBrokerOptions {
  git?: RunGitExecutionContext;
  permissionProfile: PermissionProfile;
  workspacePath: string;
  approve?: (request: ToolApprovalRequest) => Promise<boolean>;
  artifacts?: ArtifactStore;
  maxInlineOutputBytes?: number;
  toolTimeoutMs?: number;
  clock?: () => string;
  ledger?: ToolInvocationLedger;
  budget?: BudgetLedger;
  budgetScopeId?: string;
  executionGrants?: ExecutionGrantAuthority;
  pathGuard?: RemotePathGuard;
  /**
   * The fixed deny every broker applies to every actor (the AIBoard home's credentials, lock and key,
   * and writes to its config). Defaults to this process's home; tests pass their own. It cannot be turned off.
   */
  fixedPathDeny?: FixedPathDeny;
}

/** Tools that read a whole folder's file contents: a folder holding a denied file is refused. */
const FIXED_DENY_TREE_TOOLS: ReadonlySet<string> = new Set(["fs.search"]);

interface InvocationCacheEntry {
  fingerprint: string;
  result: Promise<ToolResult>;
}

interface InvocationDecision {
  pathCategory?: string;
  pathDenialReason?: string;
  decision: ToolAuditRecord["decision"];
  capability?: string;
  outsideWorkspace: boolean;
}

const REMOTE_GUARDED_FILE_TOOLS: ReadonlySet<string> = new Set([
  "fs.read", "fs.list", "fs.search", "fs.stat", "fs.write", "fs.patch", "fs.move", "fs.delete", "image.inspect",
]);

class ToolTimeoutError extends Error {}

export class ToolBroker implements AgentToolRuntime {
  private readonly git?: RunGitExecutionContext;
  private readonly registry = new ToolRegistry();
  private readonly permissionProfile: PermissionProfile;
  private readonly workspacePath: string;
  private readonly approve?: ToolBrokerOptions["approve"];
  private readonly artifacts?: ArtifactStore;
  private readonly maxInlineOutputBytes: number;
  private readonly toolTimeoutMs: number;
  private readonly clock: () => string;
  private readonly ledger?: ToolInvocationLedger;
  private readonly budget?: BudgetLedger;
  private readonly budgetScopeId?: string;
  private readonly executionGrants: ExecutionGrantAuthority;
  private readonly pathGuard?: RemotePathGuard;
  private readonly fixedPathDeny: FixedPathDeny;
  private readonly invocationCache = new Map<string, InvocationCacheEntry>();
  private readonly audit: ToolAuditRecord[] = [];
  private readonly decisions = new Map<string, InvocationDecision>();
  private readonly extensionIds = new Map<string, string>();

  constructor(options: ToolBrokerOptions) {
    this.git = options.git;
    this.permissionProfile = options.permissionProfile;
    this.workspacePath = resolve(options.workspacePath);
    this.approve = options.approve;
    this.artifacts = options.artifacts;
    this.maxInlineOutputBytes = options.maxInlineOutputBytes ?? 8 * 1024;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 120_000;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.ledger = options.ledger;
    this.budget = options.budget;
    this.budgetScopeId = options.budgetScopeId;
    this.executionGrants = options.executionGrants ?? createExecutionGrantAuthority();
    this.pathGuard = options.pathGuard;
    this.fixedPathDeny = options.fixedPathDeny ?? createAiboardHomeDeny();
    if (Boolean(this.budget) !== Boolean(this.budgetScopeId)) {
      throw new Error("Tool budget and budgetScopeId must be configured together.");
    }
    if (!Number.isSafeInteger(this.maxInlineOutputBytes) || this.maxInlineOutputBytes < 1) {
      throw new Error("maxInlineOutputBytes must be a positive integer.");
    }
    if (!Number.isSafeInteger(this.toolTimeoutMs) || this.toolTimeoutMs < 1) {
      throw new Error("toolTimeoutMs must be a positive integer.");
    }
  }

  register<TInput>(tool: NativeTool<TInput>): void {
    this.registerAttributed(tool);
  }

  registerExtensionTool<TInput>(extensionId: string, tool: NativeTool<TInput>): void {
    if (!/^[a-z][a-z0-9.-]{0,63}$/.test(extensionId)) {
      throw new Error(`Extension id ${extensionId} is invalid.`);
    }
    if (tool.definition.lifecycle === true) {
      throw new Error(`Extension ${extensionId} cannot register a lifecycle tool.`);
    }
    if (
      (PROTECTED_RUNNER_LIFECYCLE_TOOL_NAMES as readonly string[]).includes(
        tool.definition.name,
      )
    ) {
      throw new Error(
        `Extension ${extensionId} cannot register protected lifecycle tool ${tool.definition.name}.`,
      );
    }
    if (isOpenRouterApplyPatch(tool.definition.name)) {
      throw new Error(
        `Extension ${extensionId} cannot register reserved native tool ${tool.definition.name}.`,
      );
    }
    this.registerAttributed(tool, extensionId);
  }

  private registerAttributed<TInput>(
    tool: NativeTool<TInput>,
    extensionId?: string,
  ): void {
    this.registry.register({
      definition: tool.definition,
      validate: tool.validate,
      execute: async (input, context) => {
        try { return await this.executeAuthorized(tool, input as TInput, context, extensionId); }
        catch (error) {
          const refusal = (isFilesystemMutation(tool.definition.name) || isOpenRouterApplyPatch(tool.definition.name)) && filesystemMutationFailure(error, this.workspacePath);
          if (refusal) return refusal;
          throw error;
        }
      },
    });
    if (extensionId) this.extensionIds.set(tool.definition.name, extensionId);
  }

  definitions(): ToolDefinition[] {
    return this.registry.definitions();
  }

  isLifecycleTool(name: string): boolean {
    return this.registry.isLifecycleTool(name);
  }

  isReadOnlyTool(name: string): boolean {
    return this.registry.isReadOnlyTool(name);
  }

  assertUniqueCallIds(
    calls: readonly ToolCallBlock[],
    seenCallIds: ReadonlySet<string>
  ): void {
    this.registry.assertUniqueCallIds(calls, seenCallIds);
  }

  async invoke(
    call: ToolCallBlock,
    context: ToolExecutionContext
  ): Promise<ToolResult> {
    const key = toolInvocationKey(context, call.callId);
    const fingerprint = toolInvocationFingerprint(call);
    const existing = this.invocationCache.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return failure(call, "idempotency_conflict", "Call ID was reused with different input.");
      }
      return await existing.result;
    }
    const result = this.invokeAudited(call, context).then((value) => {
      return value;
    });
    this.invocationCache.set(key, { fingerprint, result });
    return await result;
  }

  auditRecords(): readonly ToolAuditRecord[] {
    return this.audit.map((record) => Object.freeze({ ...record }));
  }

  private async invokeAudited(
    call: ToolCallBlock,
    context: ToolExecutionContext
  ): Promise<ToolResult> {
    const startedAt = this.clock();
    const result = await this.registry.invoke(call, context);
    const decision = this.decisions.get(call.callId) ?? {
      decision: "rejected" as const,
      outsideWorkspace: false,
    };
    const extensionId = this.extensionIds.get(call.name);
    this.decisions.delete(call.callId);
    this.audit.push(
      Object.freeze({
        callId: call.callId,
        toolName: call.name,
        ...(extensionId ? { extensionId } : {}),
        runId: context.runId,
        sessionId: context.sessionId,
        actor: Object.freeze({ ...context.actor }),
        startedAt,
        finishedAt: this.clock(),
        decision: decision.decision,
        ...(decision.capability ? { capability: decision.capability } : {}),
        outsideWorkspace: decision.outsideWorkspace,
        isError: result.isError,
        ...(result.error ? { errorCode: result.error.code } : {}),
        ...(decision.pathCategory ? { pathCategory: decision.pathCategory } : {}),
        ...(decision.pathDenialReason ? { pathDenialReason: decision.pathDenialReason } : {}),
      })
    );
    return result;
  }

  private async executeAuthorized<TInput>(
    tool: NativeTool<TInput>,
    input: TInput,
    context: ToolExecutionContext,
    extensionId?: string,
  ): Promise<ToolExecutionOutput> {
    if (extensionId !== undefined && isOpenRouterApplyPatch(tool.definition.name)) {
      throw new ExecutionGrantError("grant_mismatch", "Reserved native tool cannot execute as an extension.");
    }
    const workspacePath = (isFilesystemMutation(tool.definition.name) || isOpenRouterApplyPatch(tool.definition.name)) ? filesystemMutationWorkspace(this.workspacePath) : this.workspacePath;
    const toolContext = { ...context, workspacePath };
    const callId = context.callId ?? "unknown";
    const access = tool.assessAccess?.(input, toolContext) ?? {
      capability: tool.definition.effect,
    };
    // The remote syntax refusals come first: the fixed deny and the guard resolve a path on disk, and on Windows
    // resolving a UNC path is already a connection to the host it names.
    const pathDenial = this.checkRemoteSyntax(tool.definition.name, access, tool.namedPaths?.(input) ?? [], toolContext) ??
      await this.checkFixedDenies(tool.definition.name, access, toolContext) ??
      await this.checkRemotePaths(tool.definition.name, access, toolContext);
    if (pathDenial) return pathDenial;
    // Capture identities before any approval/grant await can allow substitution.
    const mutationCapture = isFilesystemMutation(tool.definition.name)
      ? captureFilesystemMutation(workspacePath, tool.definition.name, access.paths ?? [])
      : undefined;
    const openRouterDerived = isOpenRouterApplyPatch(tool.definition.name) ? derivedOpenRouterFilesystemOperation(input) : undefined;
    if (isOpenRouterApplyPatch(tool.definition.name) && !openRouterDerived) throw new ExecutionGrantError("grant_mismatch", "OpenRouter operation does not map to a trusted filesystem mutation.");
    const openRouterCapture = openRouterDerived ? captureFilesystemMutation(workspacePath, openRouterDerived, access.paths ?? [], { recordContentHash: openRouterDerived === "fs.patch" }) : undefined;
    const effectiveCapture = mutationCapture ?? openRouterCapture;
    const outsideWorkspace = await this.hasOutsidePath(access);
    const requiresApproval =
      this.permissionProfile !== "full" &&
      (outsideWorkspace ||
        tool.definition.effect === "external" ||
        access.external === true ||
        access.destructive === true ||
        access.network === true ||
        access.credentialChange === true ||
        (this.permissionProfile === "guarded" && tool.definition.effect !== "none"));

    if (requiresApproval) {
      if (!this.approve) {
        this.decisions.set(callId, {
          decision: "denied",
          capability: access.capability,
          outsideWorkspace,
        });
        return outputFailure(
          "approval_required",
          `Tool ${tool.definition.name} requires user approval.`
        );
      }
      const approved = await this.approve({
        runId: context.runId,
        sessionId: context.sessionId,
        callId,
        toolName: tool.definition.name,
        ...(extensionId ? { extensionId } : {}),
        actor: context.actor,
        permissionProfile: this.permissionProfile,
        access,
        outsideWorkspace,
        occurredAt: this.clock(),
      });
      if (!approved) {
        this.decisions.set(callId, {
          decision: "denied",
          capability: access.capability,
          outsideWorkspace,
        });
        return outputFailure("permission_denied", "User denied the tool call.");
      }
      this.decisions.set(callId, {
        decision: "approved",
        capability: access.capability,
        outsideWorkspace,
      });
    } else {
      this.decisions.set(callId, {
        decision: "allowed",
        capability: access.capability,
        outsideWorkspace,
      });
    }

    if (context.signal?.aborted) {
      return outputFailure("tool_cancelled", "Tool call was cancelled.");
    }
    const ledgerKey = toolInvocationKey(context, callId);
    const ledgerFingerprint = toolInvocationFingerprint({
      type: "tool_call",
      callId,
      name: extensionId
        ? `extension:${extensionId}:${tool.definition.name}`
        : tool.definition.name,
      arguments: input,
    });
    const budgetReservationId = `tool:${context.sessionId}:${callId}`;
    if (this.budget && this.budgetScopeId) {
      try {
        this.budget.reserve({
          scopeId: this.budgetScopeId,
          reservationId: budgetReservationId,
          kind: "tool",
          estimate: {},
          occurredAt: this.clock(),
          idempotencyKey: `reserve:${budgetReservationId}`,
        });
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          return outputFailure(
            "budget_exhausted",
            `Tool-call budget ${error.dimension} reached its limit ${error.limit}.`
          );
        }
        throw error;
      }
    }
    const ledgerDecision = this.ledger?.begin({
      key: ledgerKey,
      fingerprint: ledgerFingerprint,
      callId,
      toolName: tool.definition.name,
      ...(extensionId ? { extensionId } : {}),
      runId: context.runId,
      sessionId: context.sessionId,
      actor: { ...context.actor },
      replaySafe: tool.definition.readOnly === true && tool.definition.effect === "none",
      effect: tool.definition.effect,
      access,
      outsideWorkspace,
      occurredAt: this.clock(),
    });
    if (ledgerDecision?.state === "completed") {
      const { callId: _callId, toolName: _toolName, ...output } = ledgerDecision.result;
      return output;
    }
    if (ledgerDecision?.state === "conflict") {
      return outputFailure("idempotency_conflict", "Call ID was reused with different input.");
    }
    if (ledgerDecision?.state === "in_doubt") {
      return outputFailure(
        "reconciliation_required",
        "A prior side-effecting tool attempt has no durable completion record."
      );
    }
    const timeoutController = new AbortController();
    const signal = context.signal
      ? AbortSignal.any([context.signal, timeoutController.signal])
      : timeoutController.signal;
    let timeout: NodeJS.Timeout | undefined;
    const rawToolTimeoutMs = extensionId === undefined ? tool.timeoutMs?.(input) : undefined;
    const toolTimeoutOverrideMs =
      typeof rawToolTimeoutMs === "number" && Number.isFinite(rawToolTimeoutMs) && rawToolTimeoutMs > 0
        ? Math.trunc(rawToolTimeoutMs)
        : undefined;
    const timeoutMs = Math.max(this.toolTimeoutMs, toolTimeoutOverrideMs ?? 0);
    let executionGrant: OpaqueExecutionGrant | undefined;
    let grantDisposition: "completed" | "cancelled" | "timed_out" = "completed";
    try {
      executionGrant = await this.executionGrants.issue({
        runId: context.runId,
        sessionId: context.sessionId,
        actor: context.actor,
        toolName: tool.definition.name,
        callId,
        // Tool approval policy may be read-only/guarded (e.g. verifier), while
        // execution retains the actual owner-selected run isolation profile.
        permissionProfile: this.git?.permissionProfile ?? this.permissionProfile,
        workspacePath,
        access: (access.paths !== undefined
          ? access.paths.map((entry) => ({
              path: entry.path,
              mode: entry.access === "read" ? "read" as const : "write" as const,
            }))
          : [{
              path: this.workspacePath,
              mode: tool.definition.effect === "none" ? "read" as const : "write" as const,
            }]),
        externalApproved:
          outsideWorkspace &&
          (this.permissionProfile === "full" ||
            this.decisions.get(callId)?.decision === "approved"),
        destructiveApproved:
          access.destructive === true &&
          (this.permissionProfile === "full" ||
            this.decisions.get(callId)?.decision === "approved"),
        networkApproved:
          access.network === true &&
          (this.permissionProfile === "full" ||
            this.decisions.get(callId)?.decision === "approved"),
        // Align grant expiry with bounded per-tool timeouts (e.g., run_evidence_command
        // with timeoutMs > 120 s or submit_task) so CommandGrantScope does not silently
        // cancel commands at the default 120 s TTL before their own timeout expires.
        ...(toolTimeoutOverrideMs !== undefined && timeoutMs > this.toolTimeoutMs
          ? { ttlMs: Math.min(timeoutMs, MAX_EXECUTION_GRANT_TTL_MS) }
          : {}),
        signal,
      });
      const filesystemMutation = effectiveCapture ? authorizeFilesystemMutation(effectiveCapture, {
        authority: this.executionGrants, grant: executionGrant,
        binding: { runId: context.runId, sessionId: context.sessionId, actor: context.actor,
          toolName: tool.definition.name, callId, permissionProfile: this.git?.permissionProfile ?? this.permissionProfile },
        signal,
      }) : undefined;
      const lastMileDenial = await this.checkFixedDenies(tool.definition.name, access, toolContext) ??
        await this.checkRemotePaths(tool.definition.name, access, toolContext);
      if (lastMileDenial) return lastMileDenial;
      const invocationContext = { ...toolContext, signal, executionGrant, filesystemMutation };
      const execution = this.git
        ? this.git.withCall(invocationContext, () => tool.execute(input, invocationContext))
        : tool.execute(input, invocationContext);
      const timeoutResult = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          timeoutController.abort();
          reject(new ToolTimeoutError());
        }, timeoutMs);
      });
      const output = await this.boundOutput(
        tool.definition.name,
        await Promise.race([execution, timeoutResult]),
        extensionId,
        Math.max(
          this.maxInlineOutputBytes,
          tool.definition.inlineOutputBytes ?? 0,
          Number.isSafeInteger(context.inlineOutputBytes) && context.inlineOutputBytes! > 0 ? context.inlineOutputBytes! : 0,
        ),
      );
      this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, output);
      this.settleToolBudget(budgetReservationId);
      return output;
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        grantDisposition = "timed_out";
        const output = outputFailure(
          "tool_timeout",
          `Tool ${tool.definition.name} exceeded ${timeoutMs} ms.`
        );
        this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, output);
        this.settleToolBudget(budgetReservationId);
        return output;
      }
      if (signal.aborted) {
        grantDisposition = "cancelled";
        const output = outputFailure("tool_cancelled", "Tool call was cancelled.");
        this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, output);
        this.settleToolBudget(budgetReservationId);
        return output;
      }
      this.settleToolBudget(budgetReservationId);
      const refusal = (isFilesystemMutation(tool.definition.name) || isOpenRouterApplyPatch(tool.definition.name)) && filesystemMutationFailure(error, this.workspacePath);
      if (refusal) {
        this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, refusal);
        return refusal;
      }
      if (tool.definition.readOnly === true && tool.definition.effect === "none") {
        // A failed read has a known error result. Keep it durable just like the result the
        // registry would return; side-effecting exceptions still require reconciliation.
        const output = outputFailure("tool_execution_failed", error instanceof Error ? error.message : "Tool execution failed.");
        this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, output);
        return output;
      }
      const tooLong = findWindowsPathTooLongError(error);
      if (tooLong?.effectNotStarted) {
        const output = outputFailure(tooLong.code, tooLong.message);
        this.completeLedger(ledgerKey, ledgerFingerprint, callId, tool.definition.name, output);
        return output;
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (executionGrant) await this.executionGrants.revoke(executionGrant, grantDisposition);
    }
  }

  private settleToolBudget(reservationId: string): void {
    if (!this.budget || !this.budgetScopeId) return;
    this.budget.settle({
      scopeId: this.budgetScopeId,
      reservationId,
      actual: {},
      occurredAt: this.clock(),
      idempotencyKey: `settle:${reservationId}`,
    });
  }

  private completeLedger(
    key: string,
    fingerprint: string,
    callId: string,
    toolName: string,
    output: ToolExecutionOutput
  ): void {
    // Clipboard reads are delivered through the authenticated encrypted remote result store.
    // The ordinary tool ledger may be SQLite plaintext, including historical event payloads.
    const stored = toolName === "desktop.clipboard_get"
      ? outputFailure("private_result_not_replayed", "Clipboard content is not retained in the ordinary tool ledger.")
      : output;
    this.ledger?.complete(
      key,
      fingerprint,
      { callId, toolName, ...stored },
      this.clock()
    );
  }

  /**
   * The remote guard's syntax refusals for every path a remote or local_mcp call names, in any tool, with no
   * filesystem call: both the spelling the caller sent and its resolved form, before the fixed deny or the guard
   * resolve either on disk.
   */
  private checkRemoteSyntax(
    toolName: string,
    access: ToolAccessRequest,
    namedPaths: readonly string[],
    context: ToolExecutionContext,
  ): ToolExecutionOutput | undefined {
    if (!this.pathGuard || (context.actor.role !== "remote" && context.actor.role !== "local_mcp")) return undefined;
    // Every declared path, and every path the call names that they do not cover (checked as reads).
    const entries = [...(access.paths ?? []), ...namedPaths.map((path) => ({ path, access: "read" as const }))];
    for (const entry of entries) {
      const target = isAbsolute(entry.path) ? resolve(entry.path) : resolve(this.workspacePath, entry.path);
      const mode = entry.access === "read" ? "read" as const : entry.access === "delete" ? "delete" as const : "write" as const;
      try {
        for (const spelling of [entry.path, target]) {
          this.pathGuard.assertSyntaxAllowed(spelling, mode, { toolName, principal: `${context.actor.role}:${context.actor.id}` });
        }
      } catch (error) {
        if (!(error instanceof RemotePathDeniedError)) throw error;
        this.decisions.set(context.callId ?? "unknown", {
          decision: "denied", capability: access.capability, outsideWorkspace: false,
          pathCategory: error.category, pathDenialReason: error.reason,
        });
        return outputFailure(error.code, error.message);
      }
    }
    return undefined;
  }

  /** The fixed deny, for every actor and every tool that names paths, independent of the remote guard. */
  private async checkFixedDenies(
    toolName: string,
    access: ToolAccessRequest,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionOutput | undefined> {
    for (const entry of access.paths ?? []) {
      const target = isAbsolute(entry.path) ? resolve(entry.path) : resolve(this.workspacePath, entry.path);
      const hit = await this.fixedPathDeny.check(target, entry.access, { tree: FIXED_DENY_TREE_TOOLS.has(toolName) });
      if (!hit) continue;
      this.decisions.set(context.callId ?? "unknown", {
        decision: "denied", capability: access.capability, outsideWorkspace: false,
        pathCategory: hit.category, pathDenialReason: "protected_location",
      });
      return outputFailure("path_denied", hit.message);
    }
    return undefined;
  }

  private async checkRemotePaths(
    toolName: string,
    access: ToolAccessRequest,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionOutput | undefined> {
    if (!this.pathGuard || !REMOTE_GUARDED_FILE_TOOLS.has(toolName)) return undefined;
    if (context.actor.role !== "remote" && context.actor.role !== "local_mcp") return undefined;
    for (const entry of access.paths ?? []) {
      const target = isAbsolute(entry.path) ? resolve(entry.path) : resolve(this.workspacePath, entry.path);
      const mode = entry.access === "read" ? "read" as const : entry.access === "delete" ? "delete" as const : "write" as const;
      try {
        await this.pathGuard.assertAllowed(target, mode, { toolName, principal: `${context.actor.role}:${context.actor.id}` });
      } catch (error) {
        if (!(error instanceof RemotePathDeniedError)) throw error;
        this.decisions.set(context.callId ?? "unknown", {
          decision: "denied", capability: access.capability, outsideWorkspace: false,
          pathCategory: error.category, pathDenialReason: error.reason,
        });
        return outputFailure(error.code, error.message);
      }
    }
    return undefined;
  }

  private async hasOutsidePath(access: ToolAccessRequest): Promise<boolean> {
    if (!access.paths?.length) return false;
    const workspace = await realpath(this.workspacePath);
    for (const requested of access.paths) {
      const target = isAbsolute(requested.path)
        ? resolve(requested.path)
        : resolve(this.workspacePath, requested.path);
      const canonical = await canonicalTarget(target);
      const traversal = relative(workspace, canonical);
      if (traversal === "" || (!traversal.startsWith("..") && !isAbsolute(traversal))) {
        continue;
      }
      return true;
    }
    return false;
  }

  private async boundOutput(
    toolName: string,
    output: ToolExecutionOutput,
    extensionId?: string,
    maxInlineOutputBytes = this.maxInlineOutputBytes,
  ): Promise<ToolExecutionOutput> {
    if (toolName === "desktop.clipboard_get" && extensionId === undefined) {
      // The native clipboard contract bounds text at 16,384 UTF-16 units. Even worst-case
      // JSON escaping fits the remote inline envelope; never spill clipboard data to artifacts.
      return Buffer.byteLength(JSON.stringify(output), "utf8") <= 128 * 1024
        ? output : outputFailure("private_result_too_large", "Clipboard result exceeds the protected delivery limit.");
    }
    let changed = false;
    const content: ToolExecutionOutput["content"] = [];
    for (const block of output.content) {
      if (block.type === "artifact" && block.visual && (extensionId || !RUNNER_VISUAL_TOOLS.has(toolName))) {
        // Only the Runner's own validated image producers may mark model-visible images.
        const { visual: _visual, ...plain } = block;
        content.push(plain);
        changed = true;
        continue;
      }
      if (block.type !== "text" && block.type !== "json") {
        content.push(block);
        continue;
      }
      const serialized = block.type === "text"
        ? block.text
        : (JSON.stringify(block.value) ?? "null");
      if (Buffer.byteLength(serialized) <= maxInlineOutputBytes) {
        content.push(block);
        continue;
      }
      changed = true;
      const structured = block.type === "json";
      const artifact = this.artifacts
        ? await this.artifacts.put(
            Buffer.from(serialized),
            structured ? "application/json" : "text/plain",
            `${extensionId ? `extension ${extensionId}: ` : ""}${toolName}${
              structured ? " structured" : ""
            } output`
          )
        : undefined;
      const totalBytes = Buffer.byteLength(serialized);
      // Once an output spills to an artifact, cap the inline preview at 16 KB so a 1M-context
      // model's 551 KB-1 MB inline allowance does not dump 150K+ tokens of preview into every
      // subsequent turn when the full content is already addressable via artifact.read.
      const previewBudget = artifact
        ? Math.min(maxInlineOutputBytes, MAX_ARTIFACT_SPILL_PREVIEW_BYTES)
        : maxInlineOutputBytes;
      content.push({
        type: "text",
        text: artifact
          ? `${structured ? "Structured output" : "Output"} exceeded ${maxInlineOutputBytes} inline bytes (${totalBytes} bytes total) and was stored as an artifact (use artifact.read with hash ${artifact.hash} to inspect specific ranges).\n\n${previewText(serialized, previewBudget)}`
          : previewText(serialized, maxInlineOutputBytes),
      });
      if (artifact) {
        content.push({
          type: "artifact",
          hash: artifact.hash,
          mediaType: artifact.mediaType,
          label: artifact.label,
        });
      }
    }
    return changed ? { ...output, content } : output;
  }
}

function previewText(text: string, maximumBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= maximumBytes) return text;
  const headLength = Math.ceil(maximumBytes * 0.75);
  const tailLength = maximumBytes - headLength;
  const head = bytes.subarray(0, headLength).toString("utf8");
  const tail = bytes.subarray(bytes.byteLength - tailLength).toString("utf8");
  return `${head}\n\n… ${bytes.byteLength - maximumBytes} bytes omitted …\n\n${tail}`;
}

async function canonicalTarget(target: string): Promise<string> {
  let current = target;
  const missing: string[] = [];
  while (true) {
    try {
      await lstat(current);
      return resolve(await realpath(current), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function derivedOpenRouterFilesystemOperation(input: unknown): "fs.write" | "fs.patch" | "fs.delete" | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const operation = (input as { operation?: { type?: unknown } }).operation;
  if (typeof operation !== "object" || operation === null) return undefined;
  const type = (operation as { type?: unknown }).type;
  if (type === "create_file") return "fs.write";
  if (type === "update_file") return "fs.patch";
  if (type === "delete_file") return "fs.delete";
  return undefined;
}

function outputFailure(code: string, message: string): ToolExecutionOutput {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    error: { code, message },
  };
}

function failure(call: ToolCallBlock, code: string, message: string): ToolResult {
  return {
    callId: call.callId,
    toolName: call.name,
    ...outputFailure(code, message),
  };
}
