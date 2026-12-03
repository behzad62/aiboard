import { explicitStartBlocked, finalVerificationReviewAccepted } from "./scheduler-store.js";
import { handoffNotVerifiedItems, type HandoffSnapshotNotVerifiedItem } from "./handoff-snapshot.js";
import { analyzePlanParallelism, type PlanParallelismReport } from "./planning-contracts.js";
import { dependencyBlockReason, integrationDependencyBlockReason, readyTaskIds } from "./task-graph.js";
import { isFinalVerificationTask } from "./task-contracts.js";
import { activeLiveEvidenceCommands, type ActiveEvidenceState } from "./live-evidence-output.js";
import { readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";

import type { AgentActor } from "./agent-contracts.js";
import type { AgentTranscriptPage } from "./agent-session-store.js";
import type {
  HistoricalReadProvenanceBySurface,
} from "./historical-read-provenance.js";
import type { BudgetProjection } from "./budget-ledger.js";
import type { TaskDecompositionObservability } from "./task-decomposition-contracts.js";
import type { EvidenceRecord } from "./evidence-store.js";
import type { ManagedProcessObservation } from "./managed-process.js";
import type { IntegrationCommit } from "./integration-manager.js";
import type {
  LanguageProviderAuditMetadata,
  LanguageRouteAuditRecord,
} from "./language-provider-router.js";
import type { ProjectMemoryEntry } from "./project-memory.js";
import type { RunnerExtensionManifest } from "./runner-extension.js";
import type { RunnerCapabilityContract } from "./runner-capability-contract.js";
import type { ExecutionEnforcementState } from "./execution-isolation-provider.js";
import type { RecoveryAuditRecord, RecoveryTarget } from "./process-recovery.js";
import type { SkillMetadata } from "./skill-catalog.js";
import type {
  FinalVerificationGenerationProjection,
  SchedulerProjection,
  ProviderHealthProjection,
  SchedulerEvent,
} from "./scheduler-store.js";
import type { FinalVerificationCategory, FinalVerificationPlan, VerificationNotRun } from "./final-verification-contracts.js";
import {
  isVerificationPlanV2,
  type VerificationCheckKind,
  type VerificationCheckOrigin,
  type VerificationCheckResultV2,
  type VerificationNotRunV2,
} from "./verification-plan-v2.js";
import { redactSensitiveValue } from "./sensitive-redaction.js";
import type {
  BuildRiskKernelFacts,
  BuildRiskLevel,
  BuildRiskReasonCode,
} from "./risk-policy.js";
import {
  cloneVerifierReview,
  type VerifierReviewProjection,
} from "./verifier-contracts.js";

export type FinalVerificationCategoryStatus = "pending" | "passed" | "failed" | "not_applicable";
export type FinalVerificationDiagnosticValue =
  | null | boolean | number | string
  | FinalVerificationDiagnosticValue[]
  | { [key: string]: FinalVerificationDiagnosticValue };

export interface FinalVerificationDiagnosticsManifest {
  version: 1;
  kind: "final-verification-diagnostics";
  runId: string;
  generationId: string;
  taskId: string;
  targetRevision: string;
  changedPaths: string[];
  checks: FinalVerificationDiagnosticValue[];
  evidenceReferences: string[];
  logs: string[];
}

export interface FinalVerificationObservabilityGeneration {
  generationId: string;
  taskId: string;
  targetRevision: string;
  revisionStatus: "current" | "stale";
  categories: Array<{
    category: FinalVerificationCategory;
    applicability: "required" | "not_applicable";
    rationale?: string;
    repositoryInspection?: { inspectedPaths: string[]; summary: string };
    status: FinalVerificationCategoryStatus;
    evidenceIds: string[];
    issues: string[];
    /** VF2: the Runner did not run this check because its tool is missing. */
    notRun?: VerificationNotRun;
  }>;
  /**
   * VF3: a v2 generation's checks, in plan order then the skipped ones; `categories` is empty.
   * `not_run` (tool missing, or skipped with a reason) is not a failure.
   */
  checks?: Array<{
    checkId: string;
    label: string;
    kind: VerificationCheckKind;
    origin: VerificationCheckOrigin;
    mandatory: boolean;
    status: "pending" | "passed" | "failed" | "not_run";
    evidenceIds: string[];
    issues: string[];
    notRun?: VerificationNotRunV2;
    /** VF8: a non-mandatory check that still failed at the repair limit; the Build went on without it. */
    knownDefect?: { reason: string };
  }>;
  submission: { status: "pending" | "submitted"; submissionId?: string; green?: boolean };
  mechanicalFailure?: {
    failureId: string;
    failedCategories: FinalVerificationCategory[];
    /** VF3: the failed v2 checks. */
    failedCheckIds?: string[];
    evidenceIds: string[];
  };
  cleanup: { status: "pending" | "started" | "succeeded" | "failed"; attempt?: number; error?: string; diagnosticsAvailable: boolean; diagnosticsPath?: never; diagnostics?: FinalVerificationDiagnosticsManifest };
  review: {
    status: "pending" | "requested" | "approved" | "repair_required" | "rejected";
    summary?: string;
    /**
     * VF8: the review asks only for repairs of known defects at the repair limit, so it counts as
     * approval and the Build finishes without them.
     */
    acceptedWithKnownDefects?: true;
  };
  repairs: Array<{ taskId: string; status: string }>;
  /** VF8: the checks recorded as known defects at the repair limit. */
  knownDefects?: Array<{ checkId: string; label: string; reason: string; source: "failure" | "review" }>;
}

export interface FinalVerificationObservability {
  canonicalRevision?: string;
  current?: FinalVerificationObservabilityGeneration;
  /** VF8: the handoff snapshot's Not verified items for the run as it stands, in its order. */
  notVerified?: HandoffSnapshotNotVerifiedItem[];
  history: Array<Pick<FinalVerificationObservabilityGeneration, "generationId" | "taskId" | "targetRevision" | "revisionStatus"> & {
    invalidatedByRevision?: string;
    invalidatedByGuidanceId?: string;
  }>;
}

export interface IndependentVerifierRiskObservation {
  targetRevision: string;
  state: "current" | "invalidated" | "superseded";
  risk: BuildRiskLevel;
  architectDeclaration: BuildRiskLevel;
  architectRationale?: string;
  architectRiskSource?: "architect" | "legacy_default";
  stricterQualification: boolean;
  kernelFacts: BuildRiskKernelFacts;
  reasons: Array<{ code: BuildRiskReasonCode; evidence: string[] }>;
  normalizedChangedPaths: string[];
  assessedAt: string;
  invalidatedByRevision?: string;
  invalidatedByGuidanceId?: string;
}

export interface IndependentVerifierObservability {
  policy?: {
    mode: "risk_based";
    candidateRuntimeIds: string[];
    alwaysRequireIndependentVerifier: boolean;
    twoPass: boolean;
  };
  risk: {
    current?: IndependentVerifierRiskObservation;
    history: IndependentVerifierRiskObservation[];
  };
  selection?: {
    status: "required" | "selected";
    reason: string;
    requiredCapabilities: string[];
    candidateRuntimeIds: string[];
    selectedRuntimeId?: string;
  };
  review: {
    current?: VerifierReviewProjection;
    history: VerifierReviewProjection[];
  };
}

export interface BuildAgentObservation {
  sessionId: string;
  actor: AgentActor;
  status: "active" | "suspended" | "submitted" | "completed";
  turns: number;
  suspensionReason?: string;
  error?: string;
  changeSetId?: string;
  lastSequence: number;
}

export interface BuildToolObservation {
  sequence: number;
  sessionId: string;
  callId: string;
  toolName: string;
  extensionId?: string;
  status: "started" | "retrying" | "completed";
  occurredAt: string;
  isError?: boolean;
  errorCode?: string;
  errorMessage?: string;
  errorDetail?: string;
  targetPath?: string;
  durationMs?: number;
}

export interface BuildCapabilitiesObservation {
  extensions: RunnerExtensionManifest[];
  languageProviders: LanguageProviderAuditMetadata[];
  languageRoutes: LanguageRouteAuditRecord[];
  /**
   * Immutable identities captured when the Build was created. Terminal
   * historical handles expose this without loading extension or server code.
   */
  historicalContract?: RunnerCapabilityContract;
  /** Durable, redacted Task 6 enforcement outcomes; not a claim that Task 7 routing is active. */
  executionEnforcement?: ExecutionEnforcementState;
}

export interface ExecutionSafetyObservability {
  fullBypass: boolean;
  isolation: {
    status: "unconfined_explicit_full" | "write_confinement_exact_grant" | "blocked" | "unverified";
    securityBoundary: ExecutionEnforcementState["boundary"];
    activeLeaseCount: number;
    blockers: string[];
  };
  grants: { active: number; consumed: number };
  processes: Array<{
    kind: "subprocess" | "streaming";
    invocationId: string;
    logicalProcessId: string;
    lifecycleState: string;
    owned: boolean;
    pendingEffects: boolean;
    backend?: { backendId: string; implementationDigest: string; providerId?: string };
    /** Recorded workload-boundary attestation; omitted for legacy targets. */
    lifecycle?: RecoveryTarget["lifecycle"];
    /** Original required scope when durably available; never synthesized. */
    requiredLifecycleScope?: RecoveryTarget["requiredLifecycleScope"];
    capabilities: RecoveryTarget["capabilities"];
    requiredCapabilities: string[];
    leaseExpiresAt?: string;
    cleanup: RecoveryTarget["cleanup"];
    output: { status: "complete" | "truncated" | "lossy"; totalBytes: number; truncated: boolean; lossyBytes: number } | { status: "unavailable" };
  }>;
  /**
   * Every process the run has recorded, counted; `processes` lists only the ones that need
   * attention plus the latest settled few. A long run records tens of thousands of settled Git
   * calls, which made each observability poll a 25 MB response (tunnel run).
   */
  processSummary: {
    total: number;
    listed: number;
    incompleteOutputs: number;
    lossyBytes: number;
    latestIncomplete: string[];
  };
  recovery: Array<Pick<RecoveryAuditRecord, "proposalId" | "requestedAction" | "state" | "reason" | "updatedAt" | "observation" | "cleanupState">>;
}

/** Settled processes listed beside the ones needing attention, newest last. */
export const SETTLED_PROCESSES_LISTED = 20;

function processOutputObservation(output: RecoveryTarget["output"]): ExecutionSafetyObservability["processes"][number]["output"] {
  return output
    ? {
        status: output.lossyBytes > 0 ? "lossy" as const : output.truncated ? "truncated" as const : "complete" as const,
        totalBytes: output.totalBytes,
        truncated: output.truncated,
        lossyBytes: output.lossyBytes,
      }
    : { status: "unavailable" as const };
}

/** A settled process: finished, cleanup proven, and every required capability enforced. */
function processIsSettled(process: RecoveryTarget): boolean {
  return (process.scope.state === "cleaned" || process.scope.state === "released") &&
    (process.cleanup.state === "verified_empty" || process.cleanup.state === "not_required") &&
    (process.requiredCapabilities ?? []).every((capability) =>
      process.capabilities[capability as keyof RecoveryTarget["capabilities"]] === "enforced");
}

export function projectExecutionSafetyObservability(input: {
  permissionProfile: "guarded" | "project" | "full";
  isolation: ExecutionEnforcementState;
  activeIsolationLeaseCount: number;
  grantStates: readonly ("issued" | "consumed")[];
  processes: readonly RecoveryTarget[];
  hiddenSettledSummary?: {
    readonly count: number;
    readonly incompleteOutputs: number;
    readonly lossyBytes: number;
    readonly latestIncomplete: readonly string[];
  };
  recovery: Readonly<Record<string, RecoveryAuditRecord>>;
}): ExecutionSafetyObservability {
  const fullBypass = input.permissionProfile === "full" && input.isolation.records.some(
    (record) => record.status === "unconfined_explicit_full",
  );
  const blockedRecords = input.isolation.records.filter(
    (record) => record.status === "blocked" || record.status === "selection_blocked",
  );
  const summaryBlockers = (input.isolation.recoverySummaries ?? []).flatMap(
    (summary) => summary.blockers,
  );
  const blockers = [...new Set([
    ...blockedRecords.flatMap((record) => record.blocker ? [record.blocker] : []),
    ...summaryBlockers,
  ].map((blocker) => redactSensitiveValue(blocker, { maximumTextLength: 2_048 }))
    .filter((blocker): blocker is string => typeof blocker === "string" && blocker.length > 0))];
  const hasBlockingIsolation = blockedRecords.length > 0 ||
    (input.isolation.recoverySummaries ?? []).some((summary) => summary.blockerCount > 0);
  const confinementRecord = input.activeIsolationLeaseCount > 0
    ? [...input.isolation.records].reverse().find(
        (record) => record.status === "active" && record.enforcement === "write_confinement_exact_grant",
      )
    : undefined;
  const isolationStatus: ExecutionSafetyObservability["isolation"]["status"] = hasBlockingIsolation
    ? "blocked"
    : fullBypass
      ? "unconfined_explicit_full"
      : confinementRecord
        ? "write_confinement_exact_grant"
        : "unverified";
  const grants = { active: 0, consumed: 0 };
  for (const state of input.grantStates) {
    if (state === "issued") grants.active += 1;
    else grants.consumed += 1;
  }
  const settledIndexes: number[] = [];
  const incomplete: RecoveryTarget[] = [];
  let lossyBytes = 0;
  input.processes.forEach((process, index) => {
    if (processIsSettled(process)) settledIndexes.push(index);
    if (process.output && (process.output.lossyBytes > 0 || process.output.truncated)) {
      incomplete.push(process);
      lossyBytes += process.output.lossyBytes;
    }
  });
  const hiddenSettled = new Set(settledIndexes.slice(0, Math.max(0, settledIndexes.length - SETTLED_PROCESSES_LISTED)));
  const listed = input.processes.filter((_, index) => !hiddenSettled.has(index));
  const priorHidden = input.hiddenSettledSummary;
  const processSummary: ExecutionSafetyObservability["processSummary"] = {
    total: input.processes.length + (priorHidden?.count ?? 0),
    listed: listed.length,
    incompleteOutputs: incomplete.length + (priorHidden?.incompleteOutputs ?? 0),
    lossyBytes: lossyBytes + (priorHidden?.lossyBytes ?? 0),
    latestIncomplete: [
      ...(priorHidden?.latestIncomplete ?? []),
      ...incomplete.map((process) => process.scope.logicalProcessId),
    ].slice(-3),
  };
  return {
    fullBypass,
    isolation: {
      status: isolationStatus,
      securityBoundary: input.isolation.boundary,
      activeLeaseCount: Math.max(0, input.activeIsolationLeaseCount),
      blockers,
    },
    grants,
    processSummary,
    processes: listed.map((process) => ({
      kind: process.scope.kind,
      invocationId: process.scope.invocationId,
      logicalProcessId: process.scope.logicalProcessId,
      lifecycleState: process.scope.state,
      owned: process.owned,
      pendingEffects: process.pendingEffects,
      ...(process.backend ? { backend: { ...process.backend } } : {}),
      ...(process.lifecycle ? { lifecycle: { ...process.lifecycle } } : {}),
      ...(process.requiredLifecycleScope ? { requiredLifecycleScope: process.requiredLifecycleScope } : {}),
      capabilities: { ...process.capabilities },
      requiredCapabilities: [...(process.requiredCapabilities ?? [])],
      ...(process.leaseExpiresAt ? { leaseExpiresAt: process.leaseExpiresAt } : {}),
      cleanup: structuredClone(process.cleanup),
      output: processOutputObservation(process.output),
    })),
    recovery: Object.values(input.recovery)
      .sort((left, right) => left.proposalId.localeCompare(right.proposalId))
      .map((record) => ({
        proposalId: record.proposalId,
        requestedAction: record.requestedAction,
        state: record.state,
        reason: record.reason,
        updatedAt: record.updatedAt,
        ...(record.observation ? { observation: record.observation } : {}),
        ...(record.cleanupState ? { cleanupState: record.cleanupState } : {}),
      })),
  };
}

export type BuildExecutionSafetyObservability =
  | ({ availability: "live" } & ExecutionSafetyObservability)
  | { availability: "unavailable"; reason: "historical_execution_safety_unavailable" };

export type BuildTranscriptPage = AgentTranscriptPage;

export interface BuildObservabilitySnapshot {
  runId: string;
  /** Derived from durable task/submission/review history; absent when that history is unavailable. */
  taskDecomposition?: TaskDecompositionObservability;
  budget: BudgetProjection;
  toolCallCount: number;
  agents: BuildAgentObservation[];
  tools: BuildToolObservation[];
  evidence: EvidenceRecord[];
  memories: ProjectMemoryEntry[];
  skills: SkillMetadata[];
  processes: ManagedProcessObservation[];
  providers: ProviderHealthProjection[];
  events: SchedulerEvent[];
  git: {
    integrationBranch: string;
    integrationRevision: string;
    commits: IntegrationCommit[];
  };
  capabilities?: BuildCapabilitiesObservation;
  executionSafety?: BuildExecutionSafetyObservability;
  finalVerification?: FinalVerificationObservability;
  independentVerifier?: IndependentVerifierObservability;
  /** Count of recorded context manifests for this run. */
  contextManifestCount: number;
  /**
   * T7b: canonical planning readiness/source/start projection. Absent on
   * runs that never opted into evidence-gated planning (no invented
   * coverage) and on snapshots reduced before T7b.
   */
  planning?: PlanningObservability;
  /** P2-1: Read-only build performance inspector rollup (wall-clock, evidence reuse/timeouts, model/tool usage, DAG width, live commands). */
  performance?: BuildPerformanceObservability;
  /** Terminal-reader provenance so absent legacy stores are never shown as live empty state. */
  historical?: {
    terminalState: "completed" | "failed" | "stopped";
    provenance: HistoricalReadProvenanceBySurface;
  };
}

export interface BuildPerformanceSlowCommand {
  readonly id: string;
  readonly taskId: string;
  readonly label: string;
  readonly command: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly reused: boolean;
}

export interface BuildPerformanceTaskBreakdown {
  readonly taskId: string;
  readonly status: string;
  readonly attempts: number;
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly toolUnionDurationMs: number;
  readonly evidenceCommands: number;
  readonly reusedCommands: number;
  readonly evidenceDurationMs: number;
  readonly timedOutCommands: number;
  readonly reviewCount: number;
  readonly rejectionCount: number;
  readonly rejectionReasons: readonly string[];
  readonly boundaryRuns: number;
  readonly boundaryDurationMs: number;
  readonly stallCount: number;
  readonly pauseMs: number;
}

export interface BuildPerformanceProviderCapacityAlert {
  readonly providerId: string;
  readonly status: "cooldown";
  readonly consecutiveFailures: number;
  readonly failureKind?: string;
  readonly failureMessage?: string;
  readonly cooldownUntil?: number;
  readonly recoveryHint: string;
}

export interface BuildPerformanceCapacityObservability {
  readonly configuredMaxConcurrency?: number;
  readonly configuredWorkerRuntimes?: number;
  readonly activeWorkersCount: number;
  readonly readyTasksCount: number;
  readonly healthyProvidersCount: number;
  readonly cooledDownProviders: readonly BuildPerformanceProviderCapacityAlert[];
  readonly blockedTasksCount: number;
  readonly blockedTasks: ReadonlyArray<{ readonly taskId: string; readonly reason: string }>;
}

export interface BuildPerformanceStallSummary {
  readonly readOnlyStallCount: number;
  readonly preEditBudgetSuspensionCount: number;
  readonly postTestHangCount: number;
  readonly providerCooldownEventCount: number;
}

export interface BuildPerformanceObservability {
  readonly wallClock: {
    readonly startedAt?: string;
    readonly latestEventAt?: string;
    readonly totalWallMs: number;
    readonly pausedMs: number;
    readonly activeMs: number;
  };
  readonly evidence: {
    readonly totalCommands: number;
    readonly reusedCommands: number;
    readonly reuseRate: number;
    readonly timedOutCommands: number;
    readonly totalCommandDurationMs: number;
    readonly timedOutDurationMs: number;
    readonly slowestCommands: readonly BuildPerformanceSlowCommand[];
  };
  readonly model: {
    readonly modelCalls: number;
    readonly estimatedCostUsd: number;
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheHitRate: number;
    readonly modelActiveMs: number;
  };
  readonly tools: {
    readonly totalCalls: number;
    readonly errorCalls: number;
    readonly totalUnionDurationMs: number;
    readonly topTools: ReadonlyArray<{ readonly toolName: string; readonly count: number; readonly errorCount: number }>;
  };
  readonly perTask: readonly BuildPerformanceTaskBreakdown[];
  readonly capacity: BuildPerformanceCapacityObservability;
  readonly stalls: BuildPerformanceStallSummary;
  readonly parallelism?: PlanParallelismReport & {
    readonly configuredMaxConcurrency?: number;
    readonly configuredWorkerRuntimes?: number;
  };
  readonly liveEvidence: readonly ActiveEvidenceState[];
}

const READ_ONLY_OBSERVE_EVENT_PAUSE = new Set(["build.paused", "run.paused", "architect.handoff_required"]);
const READ_ONLY_OBSERVE_EVENT_RESUME = new Set(["build.resumed", "run.resumed", "architect.handoff_completed"]);

function intervalUnionDurationMs(intervals: Array<readonly [number, number]>): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = intervals[0]![0];
  let curEnd = intervals[0]![1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

function overlapDurationMs(
  windowStart: number,
  windowEnd: number,
  intervals: ReadonlyArray<readonly [number, number]>,
): number {
  let total = 0;
  for (const [s, e] of intervals) {
    const start = Math.max(windowStart, s);
    const end = Math.min(windowEnd, e);
    if (end > start) total += end - start;
  }
  return total;
}

function providerRecoveryHint(provider: ProviderHealthProjection): string {
  const kind = (provider.failureKind ?? "").toLowerCase();
  const msg = (provider.failureMessage ?? "").toLowerCase();
  const combined = `${kind} ${msg}`;
  if (/credit|billing|quota|insufficient|balance|limit_reached|allowance/.test(combined)) {
    return "Provider reported quota or credit exhaustion. Wait for allowance reset, switch worker/architect runtime in Settings, or top up billing manually; AIBoard never changes accounts or spending automatically.";
  }
  if (/rate_limit|429|too many requests|overload|capacity|529|503/.test(combined)) {
    return "Provider is rate-limited or overloaded. Lower max concurrency, wait for cooldown expiry, or add a secondary healthy runtime.";
  }
  if (/auth|401|403|unauthorized|forbidden|token|expired|sign.?in/.test(combined)) {
    return "Provider authentication failed. Re-authenticate or verify the provider key in Settings > Providers.";
  }
  if (/timeout|etimedout|econnreset|network|fetch failed/.test(combined)) {
    return "Transient network or upstream timeout. Cooldown will clear automatically; check local connectivity if failures repeat.";
  }
  return "Provider entered cooldown after consecutive failures. Inspect provider health details or assign a healthy backup runtime.";
}

function taskIdFromActorId(actorId: string): string | undefined {
  // Standard worker IDs look like "worker:<taskId>:attempt-<n>" or "worker-<taskId>-<n>"
  const colon = /^worker:([^:]+):/i.exec(actorId);
  if (colon?.[1]) return colon[1];
  return undefined;
}

/**
 * P2-1 / Gap 4: Pure, bounded read-only performance inspector rollup derived strictly from
 * durable run telemetry plus process-local transient live-evidence activity.
 */
export function projectBuildPerformanceObservability(input: {
  readonly runId: string;
  readonly events: readonly SchedulerEvent[];
  readonly evidence: readonly EvidenceRecord[];
  readonly budget: BudgetProjection;
  readonly tools: readonly BuildToolObservation[];
  readonly projection: SchedulerProjection;
  readonly agents?: readonly BuildAgentObservation[];
  readonly maxConcurrency?: number;
  readonly workerRuntimeCount?: number;
  readonly includeLiveEvidence?: boolean;
}): BuildPerformanceObservability {
  let startedMs: number | undefined;
  let latestMs: number | undefined;
  let startedAt: string | undefined;
  let latestEventAt: string | undefined;
  let pausedSinceMs: number | undefined;
  const pauseIntervals: Array<readonly [number, number]> = [];
  let providerCooldownEventCount = 0;

  const taskWindowMs = new Map<string, { first: number; last: number }>();
  const taskStalls = new Map<string, number>();
  const sessionToTaskId = new Map<string, string>();
  let readOnlyStallCount = 0;
  let preEditBudgetSuspensionCount = 0;

  const recordTaskTimestamp = (taskId: string, ts: number) => {
    const win = taskWindowMs.get(taskId);
    if (!win) {
      taskWindowMs.set(taskId, { first: ts, last: ts });
    } else {
      if (ts < win.first) win.first = ts;
      if (ts > win.last) win.last = ts;
    }
  };

  for (const event of input.events) {
    const ts = Date.parse(event.occurredAt);
    if (Number.isFinite(ts)) {
      if (startedMs === undefined || ts < startedMs) {
        startedMs = ts;
        startedAt = event.occurredAt;
      }
      if (latestMs === undefined || ts >= latestMs) {
        latestMs = ts;
        latestEventAt = event.occurredAt;
      }
      if (READ_ONLY_OBSERVE_EVENT_PAUSE.has(event.type)) {
        if (pausedSinceMs === undefined) pausedSinceMs = ts;
      } else if (READ_ONLY_OBSERVE_EVENT_RESUME.has(event.type)) {
        if (pausedSinceMs !== undefined && ts >= pausedSinceMs) {
          pauseIntervals.push([pausedSinceMs, ts]);
        }
        pausedSinceMs = undefined;
      }
    }
    const payload = event.payload as Record<string, unknown> | undefined;
    const payloadTaskId = typeof payload?.taskId === "string" ? payload.taskId : undefined;
    const payloadSessionId = typeof payload?.sessionId === "string" ? payload.sessionId : undefined;
    if (payloadTaskId && payloadSessionId) {
      sessionToTaskId.set(payloadSessionId, payloadTaskId);
    }
    if (payloadTaskId && Number.isFinite(ts)) {
      recordTaskTimestamp(payloadTaskId, ts);
    }
    if (event.type === "provider.health_changed" && payload?.status === "cooldown") {
      providerCooldownEventCount += 1;
    }
  }
  const totalWallMs = startedMs !== undefined && latestMs !== undefined && latestMs >= startedMs ? latestMs - startedMs : 0;
  if (pausedSinceMs !== undefined && latestMs !== undefined && latestMs >= pausedSinceMs) {
    pauseIntervals.push([pausedSinceMs, latestMs]);
  }
  const pausedMs = intervalUnionDurationMs(pauseIntervals);
  const activeMs = Math.max(0, totalWallMs - pausedMs);

  // Map sessions & count agent stalls
  for (const agent of input.agents ?? []) {
    const mapped = sessionToTaskId.get(agent.sessionId) ?? taskIdFromActorId(agent.actor.id);
    if (mapped) sessionToTaskId.set(agent.sessionId, mapped);
    const reason = (agent.suspensionReason ?? "").toLowerCase();
    if (reason.includes("read_only_stall")) {
      readOnlyStallCount += 1;
      if (mapped) taskStalls.set(mapped, (taskStalls.get(mapped) ?? 0) + 1);
    } else if (reason.includes("pre_edit_budget") || reason.includes("pre-edit")) {
      preEditBudgetSuspensionCount += 1;
      if (mapped) taskStalls.set(mapped, (taskStalls.get(mapped) ?? 0) + 1);
    }
  }

  // Per-task model usage from budget reservations (strictly durable attribution)
  const taskModel = new Map<string, { calls: number; input: number; cached: number; output: number; costMicros: number }>();
  for (const res of Object.values(input.budget.reservations ?? {})) {
    if (res.kind !== "model") continue;
    const taskId = res.attribution?.taskId;
    if (res.attribution?.sessionId && taskId) {
      sessionToTaskId.set(res.attribution.sessionId, taskId);
    }
    if (!taskId) continue;
    const amt = res.actual ?? res.estimate;
    const cur = taskModel.get(taskId) ?? { calls: 0, input: 0, cached: 0, output: 0, costMicros: 0 };
    cur.calls += 1;
    cur.input += amt.inputTokens ?? 0;
    cur.cached += amt.cachedInputTokens ?? 0;
    cur.output += amt.outputTokens ?? 0;
    cur.costMicros += amt.estimatedCostMicros ?? 0;
    taskModel.set(taskId, cur);
  }

  // Evidence metrics (global + per-task + boundary/hang detection)
  let totalCommands = 0;
  let reusedCommands = 0;
  let timedOutCommands = 0;
  let totalCommandDurationMs = 0;
  let timedOutDurationMs = 0;
  let postTestHangCount = 0;
  const cmdDurations: BuildPerformanceSlowCommand[] = [];
  const taskEvidence = new Map<string, { commands: number; reused: number; durationMs: number; timedOut: number; boundaryRuns: number; boundaryDurationMs: number }>();

  for (const record of input.evidence) {
    if (record.fact.kind !== "command") continue;
    totalCommands += 1;
    const reused = Boolean(record.fact.reused_from);
    if (reused) reusedCommands += 1;
    const s = Date.parse(record.fact.startedAt);
    const f = Date.parse(record.fact.finishedAt);
    const durationMs = Number.isFinite(s) && Number.isFinite(f) && f >= s ? f - s : 0;
    if (!reused) totalCommandDurationMs += durationMs;
    if (record.fact.timedOut) {
      timedOutCommands += 1;
      timedOutDurationMs += durationMs;
    }
    const labelLower = record.fact.label.toLowerCase();
    if (record.fact.timedOut && (labelLower.includes("hang") || record.fact.errorCode === "post_test_hang")) {
      postTestHangCount += 1;
    }
    const te = taskEvidence.get(record.taskId) ?? { commands: 0, reused: 0, durationMs: 0, timedOut: 0, boundaryRuns: 0, boundaryDurationMs: 0 };
    te.commands += 1;
    if (reused) te.reused += 1;
    else te.durationMs += durationMs;
    if (record.fact.timedOut) te.timedOut += 1;
    const taskObj = input.projection.tasks[record.taskId];
    if (record.actor.role === "verifier" || (taskObj && isFinalVerificationTask(taskObj))) {
      te.boundaryRuns += 1;
      if (!reused) te.boundaryDurationMs += durationMs;
    }
    taskEvidence.set(record.taskId, te);
    if (Number.isFinite(s)) recordTaskTimestamp(record.taskId, s);
    if (Number.isFinite(f)) recordTaskTimestamp(record.taskId, f);
    cmdDurations.push({
      id: record.id,
      taskId: record.taskId,
      label: record.fact.label,
      command: record.fact.command,
      durationMs,
      timedOut: Boolean(record.fact.timedOut),
      reused,
    });
  }
  cmdDurations.sort((a, b) => b.durationMs - a.durationMs);

  const usage = input.budget.lifetime;
  const cachedInputTokens = usage.cachedInputTokens ?? 0;
  const totalInput = usage.inputTokens + cachedInputTokens;
  const cacheHitRate = totalInput > 0 ? Number((cachedInputTokens / totalInput).toFixed(4)) : 0;

  // Tool metrics + interval-union duration (global + per-task)
  let totalToolCalls = 0;
  let errorToolCalls = 0;
  const toolCounts = new Map<string, { count: number; errorCount: number }>();
  const globalToolIntervals: Array<readonly [number, number]> = [];
  const taskToolStats = new Map<string, { calls: number; errors: number; intervals: Array<readonly [number, number]> }>();

  for (const tool of input.tools) {
    totalToolCalls += 1;
    if (tool.isError) errorToolCalls += 1;
    const entry = toolCounts.get(tool.toolName) ?? { count: 0, errorCount: 0 };
    entry.count += 1;
    if (tool.isError) entry.errorCount += 1;
    toolCounts.set(tool.toolName, entry);

    const endMs = Date.parse(tool.occurredAt);
    const dur = typeof tool.durationMs === "number" && Number.isFinite(tool.durationMs) && tool.durationMs > 0 ? tool.durationMs : 0;
    const interval: readonly [number, number] | undefined = Number.isFinite(endMs) && dur > 0 ? [endMs - dur, endMs] : undefined;
    if (interval) globalToolIntervals.push(interval);

    const taskId = sessionToTaskId.get(tool.sessionId);
    if (taskId) {
      const tsEntry = taskToolStats.get(taskId) ?? { calls: 0, errors: 0, intervals: [] };
      tsEntry.calls += 1;
      if (tool.isError) tsEntry.errors += 1;
      if (interval) tsEntry.intervals.push(interval);
      taskToolStats.set(taskId, tsEntry);
    }
  }
  const topTools = [...toolCounts.entries()]
    .map(([toolName, stats]) => ({ toolName, ...stats }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);
  const totalToolUnionDurationMs = intervalUnionDurationMs(globalToolIntervals);

  // Per-task rollup
  const allTaskIds = new Set<string>([
    ...Object.keys(input.projection.tasks),
    ...taskModel.keys(),
    ...taskEvidence.keys(),
    ...taskToolStats.keys(),
  ]);
  const perTask: BuildPerformanceTaskBreakdown[] = [];
  for (const taskId of allTaskIds) {
    const task = input.projection.tasks[taskId];
    const m = taskModel.get(taskId);
    const e = taskEvidence.get(taskId);
    const t = taskToolStats.get(taskId);
    const reviews = [
      ...(input.projection.reviewHistory?.[taskId] ?? []),
      ...(input.projection.reviews?.[taskId] ? [input.projection.reviews[taskId]!] : []),
    ];
    // Deduplicate current review if already pushed into reviewHistory
    const seenReviews = new Set<string>();
    const uniqueReviews = reviews.filter((rev) => {
      const key = `${rev.attempt ?? "?"}:${rev.status}:${rev.summary ?? ""}`;
      if (seenReviews.has(key)) return false;
      seenReviews.add(key);
      return true;
    });
    const rejections = uniqueReviews.filter((rev) => rev.status === "rejected");
    const rejectionReasons = [...new Set(
      rejections
        .map((rev) => rev.summary?.trim())
        .filter((s): s is string => Boolean(s))
        .map((s) => (s.length > 180 ? `${s.slice(0, 177)}...` : s)),
    )].slice(-5);
    const win = taskWindowMs.get(taskId);
    const taskPauseMs = win ? overlapDurationMs(win.first, win.last, pauseIntervals) : 0;

    perTask.push({
      taskId,
      status: task?.status ?? "unknown",
      attempts: task?.attempt ?? 0,
      modelCalls: m?.calls ?? 0,
      inputTokens: m?.input ?? 0,
      cachedInputTokens: m?.cached ?? 0,
      outputTokens: m?.output ?? 0,
      estimatedCostUsd: Number(((m?.costMicros ?? 0) / 1_000_000).toFixed(6)),
      toolCalls: t?.calls ?? 0,
      toolErrors: t?.errors ?? 0,
      toolUnionDurationMs: t ? intervalUnionDurationMs(t.intervals) : 0,
      evidenceCommands: e?.commands ?? 0,
      reusedCommands: e?.reused ?? 0,
      evidenceDurationMs: e?.durationMs ?? 0,
      timedOutCommands: e?.timedOut ?? 0,
      reviewCount: uniqueReviews.length,
      rejectionCount: rejections.length,
      rejectionReasons,
      boundaryRuns: e?.boundaryRuns ?? 0,
      boundaryDurationMs: e?.boundaryDurationMs ?? 0,
      stallCount: taskStalls.get(taskId) ?? 0,
      pauseMs: taskPauseMs,
    });
  }
  perTask.sort((a, b) => {
    const scoreA = a.evidenceDurationMs + a.toolUnionDurationMs + a.estimatedCostUsd * 1_000_000;
    const scoreB = b.evidenceDurationMs + b.toolUnionDurationMs + b.estimatedCostUsd * 1_000_000;
    return scoreB - scoreA || a.taskId.localeCompare(b.taskId);
  });

  // Capacity, provider cooldowns & blocked task causes
  const taskValues = Object.values(input.projection.tasks);
  const activeWorkersCount = taskValues.filter((task) => task.status === "running" || task.status === "assigned").length;
  const readyTasksCount = readyTaskIds(taskValues).length;
  const providers: ProviderHealthProjection[] = Object.values(input.projection.runtime?.providerHealth ?? {});
  const healthyProvidersCount = providers.filter((p) => p.status === "healthy").length;
  const cooledDownProviders: BuildPerformanceProviderCapacityAlert[] = providers
    .filter((p) => p.status === "cooldown")
    .map((p) => ({
      providerId: p.providerId,
      status: "cooldown" as const,
      consecutiveFailures: p.consecutiveFailures,
      ...(p.failureKind ? { failureKind: p.failureKind } : {}),
      ...(p.failureMessage ? { failureMessage: p.failureMessage } : {}),
      ...(p.cooldownUntil !== undefined ? { cooldownUntil: p.cooldownUntil } : {}),
      recoveryHint: providerRecoveryHint(p),
    }));

  const blockedTasks: Array<{ readonly taskId: string; readonly reason: string }> = [];
  for (const task of taskValues) {
    if (task.status === "planned") {
      const depBlock = dependencyBlockReason(taskValues, task.id);
      if (depBlock) blockedTasks.push({ taskId: task.id, reason: depBlock });
    } else if (task.status === "approved") {
      const intBlock = integrationDependencyBlockReason(taskValues, task.id);
      if (intBlock) blockedTasks.push({ taskId: task.id, reason: intBlock });
    } else if (task.status === "waiting_guidance") {
      blockedTasks.push({ taskId: task.id, reason: "Waiting for Architect or owner guidance." });
    }
  }

  const plan = input.projection.planning?.plan;
  const currentRevision = plan ? plan.revisionsById[plan.currentRevisionId] : undefined;
  const parallelism = currentRevision
    ? {
        ...analyzePlanParallelism(currentRevision.tasks),
        ...(input.maxConcurrency !== undefined ? { configuredMaxConcurrency: input.maxConcurrency } : {}),
        ...(input.workerRuntimeCount !== undefined ? { configuredWorkerRuntimes: input.workerRuntimeCount } : {}),
      }
    : undefined;

  const liveEvidence = input.includeLiveEvidence === false ? [] : activeLiveEvidenceCommands(input.runId);
  const liveHangCount = liveEvidence.filter((item) => item.hangDetected).length;

  return {
    wallClock: {
      ...(startedAt ? { startedAt } : {}),
      ...(latestEventAt ? { latestEventAt } : {}),
      totalWallMs,
      pausedMs,
      activeMs,
    },
    evidence: {
      totalCommands,
      reusedCommands,
      reuseRate: totalCommands > 0 ? Number((reusedCommands / totalCommands).toFixed(4)) : 0,
      timedOutCommands,
      totalCommandDurationMs,
      timedOutDurationMs,
      slowestCommands: cmdDurations.slice(0, 5),
    },
    model: {
      modelCalls: usage.modelCalls,
      estimatedCostUsd: Number((usage.estimatedCostMicros / 1_000_000).toFixed(6)),
      inputTokens: usage.inputTokens,
      cachedInputTokens,
      outputTokens: usage.outputTokens,
      cacheHitRate,
      modelActiveMs: usage.activeMs,
    },
    tools: {
      totalCalls: totalToolCalls,
      errorCalls: errorToolCalls,
      totalUnionDurationMs: totalToolUnionDurationMs,
      topTools,
    },
    perTask,
    capacity: {
      ...(input.maxConcurrency !== undefined ? { configuredMaxConcurrency: input.maxConcurrency } : {}),
      ...(input.workerRuntimeCount !== undefined ? { configuredWorkerRuntimes: input.workerRuntimeCount } : {}),
      activeWorkersCount,
      readyTasksCount,
      healthyProvidersCount,
      cooledDownProviders,
      blockedTasksCount: blockedTasks.length,
      blockedTasks: blockedTasks.slice(0, 12),
    },
    stalls: {
      readOnlyStallCount,
      preEditBudgetSuspensionCount,
      postTestHangCount: postTestHangCount + liveHangCount,
      providerCooldownEventCount,
    },
    ...(parallelism ? { parallelism } : {}),
    liveEvidence,
  };
}

export interface PlanningObservability {
  optedIn: boolean;
  readiness: "not_ready" | "ready";
  planRevisionId?: string;
  planDigest?: string;
  sourceManifestId?: string;
  sourceArtifactDigest?: string;
  /** True while a ready plan waits for its explicit owner start. */
  startRequired: boolean;
  /** True while the current ready identity carries an owner authorization. */
  startAuthorized: boolean;
}

/**
 * T7b: canonical readiness/source/start projection from the actual
 * scheduler projection. Legacy runs project nothing (absent, never
 * invented); plan-only and answered runs never take a start.
 */
export function projectPlanningObservability(
  projection: SchedulerProjection,
): PlanningObservability | undefined {
  if (projection.planningPolicyVersion !== 1) return undefined;
  const planning = projection.planning;
  const ready = planning?.readiness === "ready" && planning.plan !== undefined;
  const executable = projection.runPolicy !== "plan_only" && projection.planningTriageDecision === "build";
  const startAuthorized = ready && executable && explicitStartBlocked(projection) === undefined;
  return {
    optedIn: true,
    readiness: ready ? "ready" : "not_ready",
    ...(ready
      ? {
        planRevisionId: planning.plan!.currentRevisionId,
        planDigest: planning.plan!.currentDigest,
      }
      : {}),
    ...(planning
      ? {
        sourceManifestId: planning.source.currentManifestId,
        sourceArtifactDigest: planning.source.artifactDigest,
      }
      : {}),
    startRequired: ready && executable && !startAuthorized,
    startAuthorized,
  };
}

export function projectIndependentVerifierObservability(
  projection: SchedulerProjection,
): IndependentVerifierObservability {
  const currentRisk = projection.buildRisk?.current;
  const currentArchitectRisk =
    currentRisk &&
    projection.finalVerification?.current?.targetRevision ===
      currentRisk.targetRevision
      ? projection.finalVerification.current.review?.decision?.architectRisk
      : undefined;
  return {
    ...(projection.verifierPolicy
      ? {
          policy: {
            mode: projection.verifierPolicy.mode,
            candidateRuntimeIds: [
              ...projection.verifierPolicy.candidateRuntimeIds,
            ],
            alwaysRequireIndependentVerifier:
              projection.verifierPolicy.alwaysRequireIndependentVerifier,
            twoPass: projection.verifierPolicy.twoPass === true,
          },
        }
      : {}),
    risk: {
      ...(currentRisk
        ? {
            current: projectVerifierRisk(
              currentRisk,
              currentArchitectRisk,
            ),
          }
        : {}),
      history: (projection.buildRisk?.history ?? [])
        .slice(-8)
        .map((risk) => projectVerifierRisk(risk)),
    },
    ...(projection.verifierSelection
      ? {
          selection: {
            ...projection.verifierSelection,
            requiredCapabilities: [
              ...projection.verifierSelection.requiredCapabilities,
            ],
            candidateRuntimeIds: [
              ...projection.verifierSelection.candidateRuntimeIds,
            ],
          },
        }
      : {}),
    review: {
      ...(projection.verifier?.current
        ? { current: cloneVerifierReview(projection.verifier.current) }
        : {}),
      history: (projection.verifier?.history ?? [])
        .slice(-8)
        .map(cloneVerifierReview),
    },
  };
}

function projectVerifierRisk(
  risk: NonNullable<SchedulerProjection["buildRisk"]>["history"][number],
  architectRisk?: {
    risk: BuildRiskLevel;
    rationale?: string;
    source: "architect" | "legacy_default";
  },
): IndependentVerifierRiskObservation {
  return {
    targetRevision: risk.targetRevision,
    state: risk.state,
    risk: risk.assessment.risk,
    architectDeclaration: risk.input.architectDeclaration,
    ...(architectRisk?.rationale
      ? { architectRationale: architectRisk.rationale }
      : {}),
    ...(architectRisk ? { architectRiskSource: architectRisk.source } : {}),
    stricterQualification: risk.input.stricterQualification,
    kernelFacts: {
      ...risk.input.kernelFacts,
      changedPaths: [...risk.input.kernelFacts.changedPaths],
    },
    reasons: risk.assessment.reasons.map((reason) => ({
      code: reason.code,
      evidence: [...reason.evidence],
    })),
    normalizedChangedPaths: [...risk.assessment.normalizedChangedPaths],
    assessedAt: risk.assessedAt,
    ...(risk.invalidatedByRevision
      ? { invalidatedByRevision: risk.invalidatedByRevision }
      : {}),
    ...(risk.invalidatedByGuidanceId
      ? { invalidatedByGuidanceId: risk.invalidatedByGuidanceId }
      : {}),
  };
}

export function projectFinalVerificationObservability(
  projection: SchedulerProjection,
  diagnostics?: FinalVerificationDiagnosticsManifest,
): FinalVerificationObservability {
  const canonicalRevision = projection.integrationRevision;
  const current = projection.finalVerification?.current;
  const notVerified = handoffNotVerifiedItems(projection);
  return {
    ...(canonicalRevision ? { canonicalRevision } : {}),
    ...(current ? { current: projectGeneration(current, projection, canonicalRevision, diagnostics) } : {}),
    ...(notVerified.length ? { notVerified: notVerified.map((item) => ({ ...item })) } : {}),
    history: (projection.finalVerification?.history ?? []).slice(-8).map((generation) => ({
      generationId: generation.generationId,
      taskId: generation.taskId,
      targetRevision: generation.targetRevision,
      revisionStatus: "stale",
      ...(generation.invalidatedByRevision ? { invalidatedByRevision: generation.invalidatedByRevision } : {}),
      ...(generation.invalidatedByGuidanceId ? { invalidatedByGuidanceId: generation.invalidatedByGuidanceId } : {}),
    })),
  };
}

function projectGeneration(
  generation: FinalVerificationGenerationProjection,
  projection: SchedulerProjection,
  canonicalRevision: string | undefined,
  diagnostics?: FinalVerificationDiagnosticsManifest,
): FinalVerificationObservabilityGeneration {
  const plan = generation.plan;
  const v2 = isVerificationPlanV2(plan);
  const checks = new Map((generation.completedChecks ?? []).flatMap((check) =>
    "category" in check ? [[check.category, check] as const] : []));
  const cleanup = generation.cleanup;
  return {
    generationId: generation.generationId,
    taskId: generation.taskId,
    targetRevision: generation.targetRevision,
    revisionStatus: generation.state === "current" && generation.targetRevision === canonicalRevision ? "current" : "stale",
    ...(v2 ? { checks: projectV2Checks(generation) } : {}),
    categories: v2 ? [] : (plan as FinalVerificationPlan).checks.map((planned) => {
      const check = checks.get(planned.category);
      return {
        category: planned.category,
        applicability: planned.status,
        ...(planned.status === "not_applicable" && planned.repositoryInspection ? { rationale: planned.rationale, repositoryInspection: { inspectedPaths: [...planned.repositoryInspection.paths], summary: planned.repositoryInspection.summary } } : {}),
        status: !check ? "pending" : planned.status === "not_applicable" ? "not_applicable" : check.green ? "passed" : "failed",
        evidenceIds: [...(check?.evidenceIds ?? [])],
        issues: [...(check?.issues ?? [])],
        ...(check?.notRun ? { notRun: { ...check.notRun } } : {}),
      };
    }),
    submission: generation.submission
      ? { status: "submitted", submissionId: generation.submission.submissionId, green: generation.submissionResult?.green }
      : { status: "pending" },
    ...(generation.failure ? { mechanicalFailure: { failureId: generation.failure.failureId, failedCategories: [...generation.failure.failedCategories], ...(generation.failure.failedCheckIds ? { failedCheckIds: [...generation.failure.failedCheckIds] } : {}), evidenceIds: [...generation.failure.evidenceIds] } } : {}),
    cleanup: {
      status: cleanup?.status ?? "pending",
      ...(cleanup ? { attempt: cleanup.attempt } : {}),
      ...(cleanup?.error ? { error: cleanup.error } : {}),
      diagnosticsAvailable: Boolean(cleanup?.diagnosticsPath),
      ...(diagnostics ? { diagnostics } : {}),
    },
    review: {
      status: generation.review?.status ?? "pending",
      ...(generation.review?.decision?.summary ? { summary: generation.review.decision.summary } : {}),
      ...(generation.review?.status === "repair_required" && finalVerificationReviewAccepted(generation)
        ? { acceptedWithKnownDefects: true as const }
        : {}),
    },
    repairs: (generation.repairTaskIds ?? []).map((taskId) => ({ taskId, status: projection.tasks[taskId]?.status ?? "missing" })),
    ...(generation.knownDefects?.length ? { knownDefects: generation.knownDefects.map((defect) => ({ ...defect })) } : {}),
  };
}

/** VF3: every planned check (pending until it ran), then each skipped one as not run. */
function projectV2Checks(
  generation: FinalVerificationGenerationProjection,
): NonNullable<FinalVerificationObservabilityGeneration["checks"]> {
  if (!isVerificationPlanV2(generation.plan)) return [];
  const completed = new Map((generation.completedChecks ?? []).flatMap((check) =>
    "checkId" in check ? [[check.checkId, check as VerificationCheckResultV2] as const] : []));
  const suggestions = new Map((generation.executionProfile.verification?.suggestions ?? []).map((check) => [check.id, check]));
  const knownDefects = new Map((generation.knownDefects ?? []).map((defect) => [defect.checkId, defect]));
  const planned = generation.plan.checks.map((check) => {
    const result = completed.get(check.id);
    const knownDefect = knownDefects.get(check.id);
    return {
      checkId: check.id,
      label: check.label,
      kind: check.kind,
      origin: check.origin,
      mandatory: check.mandatory,
      status: !result ? "pending" as const : result.outcome,
      evidenceIds: [...(result?.evidenceIds ?? [])],
      issues: [...(result?.issues ?? [])],
      ...(result?.notRun ? { notRun: { ...result.notRun } } : {}),
      ...(knownDefect ? { knownDefect: { reason: knownDefect.reason } } : {}),
    };
  });
  const skipped = generation.plan.skipped.flatMap((entry) => {
    const suggestion = suggestions.get(entry.checkId);
    if (!suggestion) return [];
    return [{
      checkId: suggestion.id,
      label: suggestion.label,
      kind: suggestion.kind,
      origin: suggestion.origin,
      mandatory: suggestion.mandatory,
      status: "not_run" as const,
      evidenceIds: [],
      issues: [],
      notRun: { reason: "skipped" as const, detail: entry.reason },
    }];
  });
  return [...planned, ...skipped];
}

const MAX_DIAGNOSTICS_BYTES = 256 * 1024;
const MAX_DIAGNOSTICS_ITEMS = 200;

export async function loadFinalVerificationDiagnostics(input: {
  stateDirectory: string;
  runId: string;
  expectedRunSegment: string;
  diagnosticsPath?: string;
  generationId: string;
  taskId: string;
  targetRevision: string;
}): Promise<FinalVerificationDiagnosticsManifest | undefined> {
  if (!input.diagnosticsPath) return undefined;
  const root = resolve(input.stateDirectory, "builds", input.expectedRunSegment, "audit", "final-verification-diagnostics");
  const candidate = resolve(input.diagnosticsPath);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) return undefined;
  try {
    const actualRoot = await realpath(root);
    const actualCandidate = await realpath(candidate);
    if (actualCandidate !== actualRoot && !actualCandidate.startsWith(`${actualRoot}${sep}`)) return undefined;
    const source = await readFile(actualCandidate, "utf8");
    if (Buffer.byteLength(source) > MAX_DIAGNOSTICS_BYTES) return undefined;
    const record = JSON.parse(source) as Record<string, unknown>;
    if (record.version !== 1 || record.kind !== "final-verification-diagnostics" ||
      record.runId !== input.runId || record.generationId !== input.generationId ||
      record.taskId !== input.taskId || record.targetRevision !== input.targetRevision) return undefined;
    const strings = (value: unknown) => Array.isArray(value) && value.length <= MAX_DIAGNOSTICS_ITEMS && value.every((item) => typeof item === "string");
    if (!strings(record.changedPaths) || !Array.isArray(record.checks) || record.checks.length > MAX_DIAGNOSTICS_ITEMS || !strings(record.evidenceReferences) || !strings(record.logs)) return undefined;
    const parsed = redactSensitiveValue(record, {
      maximumItems: MAX_DIAGNOSTICS_ITEMS,
      maximumTextLength: 32 * 1024,
    }) as FinalVerificationDiagnosticsManifest;
    return { ...parsed, changedPaths: [...parsed.changedPaths], checks: [...parsed.checks], evidenceReferences: [...parsed.evidenceReferences], logs: [...parsed.logs] };
  } catch { return undefined; }
}
