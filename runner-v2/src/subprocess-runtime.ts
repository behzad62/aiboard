import { findWindowsPathTooLongError } from "./windows-path-limits.mjs";
import { reserveExecutionGrantForProcessRecovery, type ExecutionGrantAuthority, type OpaqueExecutionGrant, type ExecutionGrantBinding } from "./execution-grants.js";
import { createHmac, randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { types as nodeTypes } from "node:util";
import type {
  BoundedOutputSpoolResult,
  OutputStream,
} from "./bounded-output-spool.js";
import type { ChildEnvironmentFactory } from "./child-environment.js";
import { ArtifactStore } from "./artifact-store.js";
import { AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS } from "./cleanup-timeouts.js";
import { annotateFailure, describeFailureChain, lifecycleTrace } from "./lifecycle-diagnostics.js";
import { tryAcquireLock } from "./launcher-instance.js";
import { runnerRunStateSegment } from "./run-state-identity.js";
import { rebuildSchedulerProjection } from "./scheduler-store.js";
import { SqliteEvidenceStore } from "./sqlite-evidence-store.js";
import { SqliteSchedulerStore } from "./sqlite-scheduler-store.js";
import {
  lifecycleScopeSatisfies,
  parseExecutionInvocationIntent,
  parseProcessOutputDisposition,
  type ExactPathAccess,
  type ExecutionInvocationIntent,
  type GenericProcessResult,
  type ProcessCleanupStatus,
  type ProcessOutputDisposition,
} from "./execution-safety-contracts.js";
import {
  createInMemoryDurableProcessKernel,
  openSqliteDurableProcessKernel,
  semanticRequestFingerprint,
  durableRecoveryIdentity,
  persistableScrubDecisions,
  type DurableBackendBinding,
  type DurableEnvironmentAudit,
  type DurableProcessCommand,
  type DurableProcessEffectFamily,
  type DurableProcessRuntimeWriter,
  type DurableProcessStore,
  type DurableProcessStoreKernel,
  type DurableSubprocessRecord,
  type DurableSubprocessResult,
} from "./durable-process-store.js";
import {
  adoptProcessBackendAfterRestart,
  assertProcessBackendRegistryAuthority,
  parseProcessEmptyVerification,
  failedLaunchIdentity,
  parseProcessLaunchResult,
  parseProcessObservation,
  parseProcessReconciliation,
  parseProcessReleaseResult,
  parseProcessSignalResult,
  ProcessReleasePendingError,
  reattestProcessBackend,
  selectProcessBackend,
  type ConsumedExecutionGrant,
  type ProcessBackendBinding,
  type ProcessBackendRegistry,
  type ProcessEffectFence,
  type SelectedProcessBackend,
} from "./process-backend.js";

export type SubprocessRuntimeErrorCode =
  | "launch_not_proven"
  | "orphaned"
  | "identity_mismatch"
  | "backend_unavailable"
  | "outcome_unknown"
  | "cleanup_blocked";
export class SubprocessRuntimeError extends Error {
  constructor(
    readonly code: SubprocessRuntimeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SubprocessRuntimeError";
  }
}
export interface ExecutionGrantController {
  issue(value: unknown): void;
  revoke(grantId: string): boolean;
}
export interface SubprocessRuntimeClock {
  now(): Date;
  sleep(milliseconds: number): Promise<void>;
}
export interface ProcessOutputSession {
  readonly ownerId: string;
  write(
    stream: OutputStream,
    bytes: Uint8Array,
    fence: ProcessEffectFence,
  ): Promise<void>;
  finalize(fence: ProcessEffectFence): Promise<BoundedOutputSpoolResult>;
  cleanup(fence: ProcessEffectFence): Promise<void>;
}
export interface ProcessOutputFactory {
  prepare(
    ownerId: string,
    fence: ProcessEffectFence,
  ): Promise<ProcessOutputSession>;
  reopen(
    ownerId: string,
    fence: ProcessEffectFence,
  ): Promise<ProcessOutputSession>;
}
export interface SubprocessRuntimeKernelOptions {
  readonly registry: ProcessBackendRegistry;
  readonly state:
    | { readonly kind: "memory" }
    | { readonly kind: "sqlite"; readonly path: string };
  readonly stateKey: Uint8Array;
  readonly clock: SubprocessRuntimeClock;
  readonly environments: ChildEnvironmentFactory;
  readonly outputs: ProcessOutputFactory;
  readonly createLogicalProcessId?: (invocationId: string) => string;
  readonly escalationGraceMs?: readonly [number, number];
  readonly leaseDurationMs?: number;
  readonly leaseHeartbeatMs?: number;
}
export interface SubprocessRuntimeKernel {
  readonly runtime: SubprocessRuntime;
  readonly grantsController: ExecutionGrantController;
  readonly readOnlyStore: DurableProcessStore;
  canRecoverExceptional(invocationId: string): boolean;
}
class GrantVault {
  private readonly values = new Map<string, ConsumedExecutionGrant>();
  private readonly digests = new Map<string, string>();
  constructor(private readonly key: Uint8Array) {}
  issue(value: unknown): void {
    const grant = parseGrant(value);
    if (this.values.has(grant.grantId))
      throw new Error("Execution grant already exists.");
    this.values.set(grant.grantId, grant);
    this.digests.set(
      grant.grantId,
      createHmac("sha256", this.key).update(canonicalJson(grant)).digest("hex"),
    );
  }
  revoke(id: string): boolean {
    const safe = safeText(id, "grantId");
    const active = this.values.delete(safe);
    if (active) this.digests.delete(safe);
    return active;
  }
  bindingDigest(id: string): string {
    const digest = this.digests.get(id);
    if (!digest) throw new Error("Execution grant is invalid.");
    return digest;
  }
  consume(id: string): unknown {
    const value = this.values.get(id);
    if (!value) throw new Error("Execution grant is invalid.");
    this.values.delete(id);
    return value;
  }
}
export interface SubprocessInvocation {
  /** Private trusted observation of the exact prepared launch environment. */
  readonly assertReuseAuthority?: () => void;
  readonly reusePreparedEnvironment?: (environment: Readonly<Record<string, string>>, executionContext: {requiredLifecycleScope: string; implementationDigest: string; configDigest: string}) => Promise<{reused_from: string; process: GenericProcessResult} | undefined>;
  readonly onPreparedEnvironment?: (environment: Readonly<Record<string, string>>) => void | Promise<void>;
  /** Invocation-local observer, never durable/replayed; callback failure is a
   * normal observed-effect failure and cannot certify partial output. */
  readonly onOutput?: (stream: OutputStream, bytes: Uint8Array) => void;
  readonly intent: ExecutionInvocationIntent;
  readonly grantId: string;
  readonly ambientEnvironment: Readonly<Record<string, string | undefined>>;
  readonly explicitEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly credentialGrantId?: string;
  readonly signal?: AbortSignal;
  readonly deadline?: Date;
}
export interface ReconciliationOutcome {
  readonly invocationId: string;
  readonly state: string;
}

/**
 * Exact identity proof a caller must present before the shared runtime performs
 * any exceptional-recovery effect. Every field is compared against the durable
 * record; a PID alone never authorises anything and is not part of the proof.
 */
export interface ExceptionalRecoveryRequest {
  readonly invocationId: string;
  readonly runId: string;
  readonly logicalProcessId: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  /** The exact durable revision the caller validated against. */
  readonly expectedRevision: number;
  readonly ownerId: string;
  readonly fencingToken: number;
  /** sha256 over the recorded opaque backend identity and implementation. */
  readonly backendIdentityFingerprint: string;
  /** sha256 over the recorded process birth observation. */
  readonly birthFingerprint: string;
  readonly action: "inspect" | "terminate";
  readonly expiresAt: string;
  readonly authorization: Readonly<{ authority: ExecutionGrantAuthority; grant: OpaqueExecutionGrant; binding: ExecutionGrantBinding }>;
  /** Termination always requires an exact local-user approval, even under Full. */
  readonly userApproved: boolean;
  /** Optional last-mile grant check; a revoked/expired grant refuses the effect. */
  readonly assertGrant?: () => void;
}

export interface ExceptionalRecoveryObservation {
  readonly invocationId: string;
  readonly state: string;
  readonly observation: "running" | "exited" | "identity_mismatch" | "outcome_unknown";
  readonly cleanup: ProcessCleanupStatus;
  readonly identityProof: string;
  readonly revision: number;
}

/** Stable identity fingerprints over a durable binding. Never PID-derived. */
export function durableBackendIdentityFingerprint(
  binding: DurableBackendBinding,
): string {
  return durableRecoveryIdentity(binding);
}

export function durableBirthFingerprint(binding: DurableBackendBinding): string {
  return createHmac("sha256", RECOVERY_FINGERPRINT_KEY)
    .update(
      [
        binding.birthFingerprint.observedAt,
        binding.birthFingerprint.discriminator,
        binding.startedAt,
        binding.rootPid === undefined ? "" : String(binding.rootPid),
      ].join("\0"),
    )
    .digest("hex");
}

/** Domain-separation constant; these fingerprints are identity, not secrets. */
const RECOVERY_FINGERPRINT_KEY = new TextEncoder().encode(
  "runner-v2/exceptional-recovery-identity-v1",
);

const EXCEPTIONAL_RECOVERY_STATES = new Set([
  "orphaned",
  "identity_mismatch",
  "backend_unavailable",
  "outcome_unknown",
]);

/** The kernel never grants exceptional recovery outside these states (see canRecoverExceptional). */
export function isExceptionalRecoveryState(state: string): boolean {
  return EXCEPTIONAL_RECOVERY_STATES.has(state);
}

type SnapshotInvocation = SubprocessInvocation;
interface StopTrigger {
  readonly reason: "cancelled" | "timed_out";
}
export interface SubprocessRuntime {
  invoke(value: SubprocessInvocation): Promise<GenericProcessResult>;
  cancel(invocationId: string): Promise<boolean>;
  reconcileStartup(): Promise<ReconciliationOutcome[]>;
  /**
   * Kernel-owned exceptional path. Routine lifecycle never calls it; it exists
   * only because `orphaned`/`identity_mismatch`/`outcome_unknown` are otherwise
   * frozen. It re-proves live backend identity before any effect and uses the
   * same attested backend, journal, fence and lease machinery as ordinary work.
   */
  recoverExceptional(
    request: ExceptionalRecoveryRequest,
  ): Promise<ExceptionalRecoveryObservation>;
}
interface InternalRuntimeOptions {
  readonly registry: ProcessBackendRegistry;
  readonly writer: DurableProcessRuntimeWriter;
  readonly store: DurableProcessStore;
  readonly stateKey: Uint8Array;
  readonly grants: GrantVault;
  readonly clock: SubprocessRuntimeClock;
  readonly environments: ChildEnvironmentFactory;
  readonly outputs: ProcessOutputFactory;
  readonly createLogicalProcessId?: (id: string) => string;
  readonly escalationGraceMs?: readonly [number, number];
  readonly leaseDurationMs?: number;
  readonly leaseHeartbeatMs?: number;
}

class RunnerSubprocessRuntime implements SubprocessRuntime {
  private readonly writer: DurableProcessRuntimeWriter;
  private readonly termination = new Map<string, Promise<void>>();
  private readonly activeJournalEffects = new Map<
    string,
    Map<string, DurableProcessEffectFamily>
  >();
  private readonly fences = new Map<string, number>();
  private readonly createId: (invocationId: string) => string;
  private readonly grace: readonly [number, number];
  private readonly ownerId = safeOwnerId(`owner-${randomUUID()}`);
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private settledSinceCompaction = 0;
  private lastAutoCompactRowId = 0;
  constructor(private readonly options: InternalRuntimeOptions) {
    this.writer = options.writer;
    this.createId =
      options.createLogicalProcessId ?? ((id) => `proc_${id}_${randomUUID()}`);
    this.grace = options.escalationGraceMs ?? [250, 1000];
    this.leaseMs = options.leaseDurationMs ?? 300_000;
    this.heartbeatMs = options.leaseHeartbeatMs ?? 100_000;
  }

  invoke(value: SubprocessInvocation): Promise<GenericProcessResult> {
    let request: SnapshotInvocation;
    try {
      request = snapshotInvocation(value);
    } catch (error) {
      return Promise.reject(error);
    }
    let grantBindingDigest: string;
    try {
      grantBindingDigest = digestText(
        this.options.grants.bindingDigest(request.grantId),
      );
    } catch {
      return Promise.reject(new Error("Execution grant is invalid."));
    }
    const requestFingerprint = semanticRequestFingerprint(
      this.options.stateKey,
      {
        intent: request.intent,
        ambientEnvironment: request.ambientEnvironment,
        ...(request.explicitEnvironment
          ? { explicitEnvironment: request.explicitEnvironment }
          : {}),
        ...(request.credentialGrantId
          ? { credentialGrantId: request.credentialGrantId }
          : {}),
        grantId: request.grantId,
        grantBindingDigest,
        ...(request.deadline
          ? { deadline: request.deadline.toISOString() }
          : {}),
        ...(request.onOutput ? { liveOutputObservation: true } : {}),
        signalPresent: request.signal !== undefined,
        signalInitiallyAborted: request.signal?.aborted ?? false,
      },
    );
    const logicalProcessId = this.createId(request.intent.invocationId);
    const outputOwnerId = safeOwnerId(`output-${logicalProcessId}`);
    const ownerId = this.ownerId;
    let claim;
    try {
      claim = this.writer.claim({
        schemaVersion: 2,
        revision: 0,
        logicalProcessId,
        invocationId: request.intent.invocationId,
        runId: request.intent.runId,
        ...(request.intent.taskId ? { taskId: request.intent.taskId } : {}),
        ...(request.intent.sessionId
          ? { sessionId: request.intent.sessionId }
          : {}),
        requestFingerprint,
        retryKey: requestFingerprint,
        ownerId,
        leaseExpiresAt: this.leaseExpiry(),
        outputOwnerId,
        outputPrepared: false,
        state: "prepared",
        history: [{ state: "prepared", at: this.now() }],
        requiredLifecycleScope: request.intent.requiredLifecycleScope,
        requiredCapabilities: [...request.intent.requestedCapabilities],
        environmentAudit: {
          inheritedNames: [],
          removedNames: [],
          explicitSafeNames: [],
          grantedNames: [],
        },
        escalation: [],
        cleanup: { state: "pending" },
      });
    } catch (error) {
      return Promise.reject(error);
    }
    if (!claim.won) {
      if (claim.record.state === "reused") return Promise.reject(new Error("This no-launch reuse invocation is already settled; inspect its durable evidence provenance."));
      if (claim.record.state === "cleanup_blocked" && claim.record.backendBinding)
        return this.recoverBlockedRetry(claim.record);
      if (claim.record.result)
        return Promise.resolve(resultFromRecord(claim.record));
      return this.observeExisting(claim.record.invocationId);
    }
    this.fences.set(claim.record.invocationId, claim.record.fencingToken);
    return this.runClaimed(request, claim.record);
  }

  async cancel(invocationId: string): Promise<boolean> {
    let record = this.options.store.readByInvocation(invocationId);
    if (
      !record ||
      ![
        "prepared",
        "launching",
        "running",
        "stopping",
        "backend_unavailable",
        "cleanup_blocked",
      ].includes(record.state)
    )
      return false;
    const owned = this.takeRecoveryOwnership(record, "join_active_observation");
    if (!owned) return false;
    record = owned;
    if (!record.stopIntent)
      record = this.applyCurrent(record, (revision) => ({
        type: "request_stop",
        invocationId,
        expectedRevision: revision,
        at: this.now(),
        reason: "cancelled",
      }));
    if (record.state === "prepared" || record.state === "launching")
      return true;
    if (!record.backendBinding) return false;
    try {
      if (record.state === "cleanup_blocked") await this.reconcileRecord(record);
      else await this.escalate(record);
    } catch {
      return false;
    }
    return true;
  }

  async reconcileStartup(): Promise<ReconciliationOutcome[]> {
    const outcomes: ReconciliationOutcome[] = [];
    const store = this.options.store;
    for (const invocationId of store.listUnsettledRowIds?.() ?? store.listRowIds()) {
      let snapshot: DurableSubprocessRecord;
      try {
        const decoded = this.options.store.readByInvocation(invocationId);
        if (!decoded) continue;
        snapshot = decoded;
      } catch {
        outcomes.push({ invocationId, state: "corrupt" });
        continue;
      }
      if (
        ![
          "prepared",
          "launching",
          "running",
          "stopping",
          "exited",
          "verifying_empty",
          "backend_unavailable",
          "cleanup_blocked",
        ].includes(snapshot.state)
      )
        continue;
      if (snapshot.pendingEffects.length > 0) {
        outcomes.push({
          invocationId,
          state: "effect_outcome_unresolved",
        });
        continue;
      }
      if (
        snapshot.state === "cleanup_blocked" &&
        !snapshot.backendBinding &&
        snapshot.result?.outcome !== "launch_failed"
      )
        continue;
      const leaseIsLive =
        Date.parse(snapshot.leaseExpiresAt) >
        this.options.clock.now().getTime();
      if (snapshot.state === "launching" && !snapshot.backendBinding) {
        if (leaseIsLive) {
          outcomes.push({ invocationId, state: "leased" });
          continue;
        }
        try {
          snapshot = this.writer.apply({
            type: "orphan_unbound_launch",
            invocationId,
            expectedRevision: snapshot.revision,
            ownerId: snapshot.ownerId,
            fencingToken: snapshot.fencingToken + 1,
            at: this.now(),
            detail: "Restart found launch without durable identity.",
          });
        } catch {}
        let current: DurableSubprocessRecord | undefined;
        try {
          current = this.options.store.readByInvocation(invocationId);
        } catch {}
        outcomes.push({
          invocationId,
          state: current?.state ?? "corrupt",
        });
        continue;
      }
      try {
        const owned = this.takeRecoveryOwnership(snapshot);
        if (!owned) {
          outcomes.push({ invocationId, state: "leased" });
          continue;
        }
        snapshot = owned;
        await this.reconcileRecord(snapshot);
      } catch (error) {
        await this.classifyReconciliationFailure(snapshot, error);
      }
      let current: DurableSubprocessRecord | undefined;
      try {
        current = this.options.store.readByInvocation(snapshot.invocationId);
      } catch {}
      outcomes.push({
        invocationId: snapshot.invocationId,
        state: current?.state ?? "corrupt",
      });
    }
    return outcomes;
  }

  canRecoverExceptional(invocationId: string): boolean {
    const record = this.options.store.readByInvocation(invocationId);
    return !!record && EXCEPTIONAL_RECOVERY_STATES.has(record.state) && record.pendingEffects.length === 0 &&
      (record.ownerId === this.ownerId || Date.parse(record.leaseExpiresAt) <= this.options.clock.now().getTime());
  }

  async recoverExceptional(value: ExceptionalRecoveryRequest): Promise<ExceptionalRecoveryObservation> {
    const raw = strictRecord(value, "exceptional recovery");
    assertKeys(raw, new Set(["invocationId", "runId", "logicalProcessId", "taskId", "sessionId", "expectedRevision", "ownerId", "fencingToken", "backendIdentityFingerprint", "birthFingerprint", "action", "userApproved", "assertGrant", "authorization", "expiresAt"]), "exceptional recovery");
    const auth = strictRecord(raw.authorization, "recovery authorization");
    assertKeys(auth, new Set(["authority", "grant", "binding"]), "recovery authorization");
    const request = Object.freeze({ ...raw, authorization: Object.freeze({ ...auth }) }) as unknown as ExceptionalRecoveryRequest;
    if (request.action !== "inspect" && request.action !== "terminate") throw new SubprocessRuntimeError("identity_mismatch", "Unsupported recovery action.");
    const bindingRequest = Object.freeze({ ...request.authorization.binding, actor: Object.freeze({ ...request.authorization.binding.actor }) });
    if (bindingRequest.runId !== request.runId || bindingRequest.sessionId !== (request.sessionId ?? "process-recovery") || bindingRequest.callId !== exceptionalRecoveryCallId(request))
      throw new SubprocessRuntimeError("identity_mismatch", "Recovery grant is bound to a different invocation owner.");
    const reservation = reserveExecutionGrantForProcessRecovery(request.authorization.authority, request.authorization.grant, bindingRequest, request.action === "terminate");
    const expires = Date.parse(request.expiresAt);
    const check = () => {
      reservation.assertCurrent();
      if (!Number.isFinite(expires) || expires <= this.options.clock.now().getTime()) throw new SubprocessRuntimeError("outcome_unknown", "Recovery deadline expired.");
      request.assertGrant?.(); // Optional additional controller liveness check; never the native grant authority.
    };
    check();
    let record = this.options.store.readByInvocation(request.invocationId);
    if (!record || !EXCEPTIONAL_RECOVERY_STATES.has(record.state)) throw new SubprocessRuntimeError("identity_mismatch", "Routine or missing process cannot accept exceptional recovery.");
    if (record.runId !== request.runId || record.logicalProcessId !== request.logicalProcessId || record.taskId !== request.taskId || record.sessionId !== request.sessionId ||
        record.revision !== request.expectedRevision || record.ownerId !== request.ownerId || record.fencingToken !== request.fencingToken)
      throw new SubprocessRuntimeError("identity_mismatch", "Exceptional recovery scope changed.");
    if (record.pendingEffects.length) throw new SubprocessRuntimeError("outcome_unknown", "A previous native effect is unresolved.");
    let binding = requiredBinding(record);
    if (durableBackendIdentityFingerprint(binding) !== request.backendIdentityFingerprint || durableBirthFingerprint(binding) !== request.birthFingerprint)
      throw new SubprocessRuntimeError("identity_mismatch", "Backend or birth identity changed.");
    const owned = this.takeRecoveryOwnership(record);
    if (!owned) throw new SubprocessRuntimeError("outcome_unknown", "The native ownership lease is held elsewhere.");
    record = owned;
    let selected: SelectedProcessBackend;
    try { selected = await this.fencedEffect(record.invocationId, fence => { check(); return reattestProcessBackend(this.options.registry, binding, fence); }); }
    catch { check(); selected = await this.fencedEffect(record.invocationId, fence => { check(); return adoptProcessBackendAfterRestart(this.options.registry, binding, fence); }); }
    check();
    if (request.action === "terminate" && (selected.attestation.lifecycle.termination !== "enforced" || selected.attestation.lifecycle.emptiness !== "enforced"))
      throw new SubprocessRuntimeError("backend_unavailable", "Required recovery capabilities are not enforced.");
    if (selected.registryId !== binding.registryId || selected.implementationGeneration !== binding.implementationGeneration || selected.attestationDigest !== binding.attestationDigest) {
      const current = this.current(record.invocationId);
      record = this.mutate({ type: "adopt_backend", invocationId: record.invocationId, expectedRevision: current.revision, at: this.now(),
        binding: { ...binding, registryId: selected.registryId, implementationGeneration: selected.implementationGeneration,
          implementationDigest: selected.implementationDigest, attestationVersion: selected.attestation.attestationVersion,
          attestationDigest: selected.attestationDigest, capabilities: selected.attestation.capabilities, lifecycle: selected.attestation.lifecycle } });
      binding = requiredBinding(record);
    }
    const identityProof = durableBackendIdentityFingerprint(binding);
    const observe = async () => {
      const effect = await this.journaledEffect(record.invocationId, "backend_reconcile", async fence => {
        check(); return parseProcessReconciliation(await selected.backend.reconcile(binding, fence));
      });
      const current = this.current(record.invocationId), result = effect.result;
      if (request.action === "terminate" && result.state === "exited") {
        check();
        this.mutate({ type: "resume_exceptional_exit", invocationId: record.invocationId, expectedRevision: current.revision, at: this.now(), effectId: effect.effectId, identityProof,
          observation: { observedAt: this.now(), ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }), ...(result.signal === undefined ? {} : { signal: result.signal }) } });
      } else this.mutate({ type: "record_exceptional_observation", invocationId: record.invocationId, expectedRevision: current.revision, at: this.now(), effectId: effect.effectId, identityProof, outcome: result.state });
      check(); return result.state;
    };
    let observed = await observe();
    if (request.action === "inspect") return this.exceptionalResult(record.invocationId, observed, identityProof);
    for (const action of ["terminate", "force_terminate"] as const) {
      if (observed !== "running") break;
      const effect = await this.journaledEffect(record.invocationId, "backend_signal", async fence => { check(); return parseProcessSignalResult(await selected.backend.signal(binding, action, fence)); });
      const current = this.current(record.invocationId);
      this.mutate({ type: "record_exceptional_observation", invocationId: record.invocationId, expectedRevision: current.revision, at: this.now(), effectId: effect.effectId, identityProof, outcome: effect.result.state });
      check(); observed = await observe();
      if (observed === "running") { await this.options.clock.sleep(this.options.escalationGraceMs?.[0] ?? 100); check(); }
    }
    if (observed !== "exited") return this.exceptionalResult(record.invocationId, observed, identityProof);
    // Resume ordinary, proven-exit cleanup. Do not synthesize output, exit codes,
    // resource release, or a successful task result from an inspection.
    const reopened = await this.journaledEffect(record.invocationId, "output_reopen", fence => {
      check(); return this.options.outputs.reopen(record.outputOwnerId, fence);
    });
    if (reopened.result.ownerId !== record.outputOwnerId) throw new SubprocessRuntimeError("outcome_unknown", "Recovered output ownership differs.");
    let current = this.current(record.invocationId);
    this.mutate({ type: "record_output_reopen", invocationId: record.invocationId, expectedRevision: current.revision, at: this.now(), effectId: reopened.effectId });
    current = this.current(record.invocationId); check();
    await this.finish(current, reopened.result, selected, check);
    return this.exceptionalResult(record.invocationId, "exited", identityProof);
  }

  private exceptionalResult(invocationId: string, observation: "running" | "exited" | "identity_mismatch" | "outcome_unknown", identityProof: string): ExceptionalRecoveryObservation {
    const record = this.current(invocationId);
    return Object.freeze({ invocationId, state: record.state, observation, cleanup: structuredClone(record.cleanup), identityProof, revision: record.revision });
  }

  private async runClaimed(
    request: SnapshotInvocation,
    record: DurableSubprocessRecord,
  ): Promise<GenericProcessResult> {
    record = this.renew(record);
    let output: ProcessOutputSession;
    try {
      output = await this.fencedEffect(record.invocationId, (fence) =>
        this.options.outputs.prepare(record.outputOwnerId, fence),
      );
      record = this.current(record.invocationId);
      record = this.mutate({
        type: "mark_output_prepared",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
      });
    } catch (error) {
      record = this.current(record.invocationId);
      this.mutate({
        type: "record_output_prepare_failure",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        detail: "Recoverable output ownership could not be prepared.",
      });
      throw new SubprocessRuntimeError(
        "launch_not_proven",
        "Recoverable output ownership could not be prepared.",
        { cause: error },
      );
    }
    let grant: ConsumedExecutionGrant;
    try {
      grant = consumeGrant(
        this.options.grants,
        request.grantId,
        request.intent,
        this.options.clock.now(),
      );
    } catch (error) {
      await this.failBeforeLaunch(
        record,
        output,
        "Execution grant was invalid.",
      );
      throw error;
    }
    // A caller that gave the invocation up before its claim (a tool call the broker stopped waiting for while it was
    // still on its way here, a cancelled attempt) never gets a launch, so nothing may start after the caller's stop
    // proof read this invocation as absent: the claim is settled as never launched, before any backend effect. The
    // launch callback checks again right before backend.launch, for a stop during the awaits in between.
    if (request.signal?.aborted) {
      await this.failBeforeLaunch(record, output, "Cancelled before launch: the caller's signal was aborted.");
      throw new SubprocessRuntimeError(
        "launch_not_proven",
        "The invocation was cancelled before its launch; nothing was started.",
      );
    }
    let preparedEnvironment;
    try {
      preparedEnvironment = this.options.environments.prepare({
        workingDirectory: request.intent.workingDirectory,
        ambient: request.ambientEnvironment,
        explicitOverrides: request.explicitEnvironment,
        runId: request.intent.runId,
        ...(request.intent.sessionId ? { sessionId: request.intent.sessionId } : {}),
        invocationId: request.intent.invocationId,
        credentialGrantId: request.credentialGrantId,
      });
    } catch (error) {
      await this.failBeforeLaunch(
        record,
        output,
        "Child environment preparation failed.",
      );
      throw error;
    }
    const audit: DurableEnvironmentAudit = {
      inheritedNames: [...preparedEnvironment.audit.inheritedNames],
      removedNames: [...preparedEnvironment.audit.removedNames],
      explicitSafeNames: [...preparedEnvironment.audit.explicitSafeNames],
      grantedNames: [...preparedEnvironment.audit.grantedNames],
      // Only kinds a rollback to 0.3.20 parses: a rollback returns to the previously installed version, which can be
      // older than the release that first parsed a kind. The in-memory and tool-result audit keep every decision.
      scrubDecisions: persistableScrubDecisions(preparedEnvironment.audit.decisions),
    };
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "record_environment",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      environmentAudit: audit,
    });
    record = this.applyCurrent(record, (revision) => ({
      type: "mark_launching",
      invocationId: record.invocationId,
      expectedRevision: revision,
      at: this.now(),
    }));
    let selected: SelectedProcessBackend;
    try {
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        selectProcessBackend(
          this.options.registry,
          request.intent.requestedCapabilities,
          request.intent.requiredLifecycleScope,
          fence,
        ),
      );
    } catch (error) {
      await this.failBeforeLaunch(
        record,
        output,
        "No verified backend satisfies invocation.",
      );
      throw new SubprocessRuntimeError(
        "backend_unavailable",
        "No verified backend satisfies invocation.",
        { cause: error },
      );
    }
    const reuseMarker = Symbol("no-launch-evidence-reuse");
    const stopPromise = this.stopTrigger(request);
    // A stop that lands while the backend still waits for its workload to start cancels that wait.
    const launchCancel = new AbortController();
    const launchPromise = this.fencedEffect(record.invocationId, (fence) =>
      this.options.environments.withChildEnvironment(
        preparedEnvironment.capability,
        async (environment) => {
          const reuse = await request.reusePreparedEnvironment?.(environment, {requiredLifecycleScope: request.intent.requiredLifecycleScope, implementationDigest: selected.implementationDigest, configDigest: selected.configDigest});
          request.assertReuseAuthority?.();
          if (request.reusePreparedEnvironment && (request.signal?.aborted || (request.deadline && this.options.clock.now().getTime() >= request.deadline.getTime()) || (grant.expiresAt && this.options.clock.now().getTime() >= Date.parse(grant.expiresAt)))) throw new Error("Reuse lookup lost authority before launch.");
          if (reuse) return {marker: reuseMarker, reuse};
          await request.onPreparedEnvironment?.(environment);
          if (request.reusePreparedEnvironment) {
            request.assertReuseAuthority?.();
            this.assertFence(record.invocationId, fence);
            if (request.signal?.aborted || this.current(record.invocationId).stopIntent || (request.deadline && this.options.clock.now().getTime() >= request.deadline.getTime()) || (grant.expiresAt && this.options.clock.now().getTime() >= Date.parse(grant.expiresAt))) throw new Error("Exact reuse/execution authority lost before backend launch.");
          } else if (request.signal?.aborted || this.current(record.invocationId).stopIntent || (request.deadline && this.options.clock.now().getTime() >= request.deadline.getTime()) || (grant.expiresAt && this.options.clock.now().getTime() >= Date.parse(grant.expiresAt))) {
            // A fresh launch the caller gave up during the awaits since the claim (the backend probe, the prepared
            // environment's callback) never starts: the stop race would only stop it after it ran. Settled as never
            // launched below.
            throw new Error("Cancelled, stopped or expired before backend launch; nothing was started.");
          }
          return await selected.backend.launch(Object.freeze({
            ...deepFreeze({
              intent: request.intent,
              grant,
              environment: snapshotChildEnvironment(environment),
              outputOwnerId: record.outputOwnerId,
              fence,
            }),
            signal: launchCancel.signal,
          }));
        },
      ),
    );
    // Prevent an unhandledRejection crash if a concurrent stop path throws before `launchPromise`
    // is awaited; awaiting `launchPromise` still propagates its rejection normally.
    void launchPromise.catch(() => undefined);
    let rawLaunch: unknown;
    let first:
      { kind: "launch"; value: unknown } | { kind: "stop"; stop: StopTrigger };
    try {
      first = await Promise.race([
        Promise.resolve(launchPromise).then((value) => ({
          kind: "launch" as const,
          value,
        })),
        stopPromise.then((stop) => ({ kind: "stop" as const, stop })),
      ]);
    } catch (error) {
      const blocked = recoverableLaunchBlocker(error);
      if (blocked)
        return await this.persistLaunchCleanupBlocker(record, output, selected, blocked);
      await this.failBeforeLaunch(
        record,
        output,
        this.launchFailureDetail("Launch failed before identity was proven.", error, record, selected),
      );
      throw new SubprocessRuntimeError(
        "launch_not_proven",
        findWindowsPathTooLongError(error)?.message ??
          findPreLaunchRejectionMessage(error) ??
          "Process launch was not proven.",
        { cause: error },
      );
    }
    const isReuse = (value: unknown): value is {marker: symbol; reuse: {reused_from: string; process: GenericProcessResult}} => typeof value === "object" && value !== null && (value as {marker?: unknown}).marker === reuseMarker;
    if (first.kind === "launch" && isReuse(first.value)) {
      try {
        const live = () => {
          request.assertReuseAuthority?.();
          this.assertFence(record.invocationId, this.fence(record.invocationId));
          if (request.signal?.aborted || this.current(record.invocationId).stopIntent || (request.deadline && this.options.clock.now().getTime() >= request.deadline.getTime()) || (grant.expiresAt && this.options.clock.now().getTime() >= Date.parse(grant.expiresAt))) throw new Error("Reuse authority expired or was cancelled.");
        };
        live();
        await this.cleanupOutput(record, output);
        live();
        record = this.current(record.invocationId);
        this.mutate({type: "record_reuse", invocationId: record.invocationId, expectedRevision: record.revision, at: this.now(), reused_from: first.value.reuse.reused_from});
        live();
        return first.value.reuse.process;
      } catch (error) {
        if (this.current(record.invocationId).state === "launching") await this.failBeforeLaunch(record, output, "Reuse refused before launch: authority or output settlement failed.");
        throw error;
      }
    }
    if (first.kind === "stop") {
      record = this.requestStopLatest(record.invocationId, first.stop.reason);
      launchCancel.abort();
      try {
        rawLaunch = await launchPromise;
        if (isReuse(rawLaunch)) {
          await this.failBeforeLaunch(record, output, "Cancelled or expired before no-launch reuse could settle.");
          return resultFromRecord(this.current(record.invocationId));
        }
      } catch (error) {
        // A start this stop cancelled that names the exact identity it created: the stop goes on with that identity
        // (bound, observed, verified empty and released) like any stopped process, never "nothing was launched".
        const identity = failedLaunchIdentity(error);
        if (identity) rawLaunch = identity;
        else {
        const blocked = recoverableLaunchBlocker(error);
        if (blocked)
          return await this.persistLaunchCleanupBlocker(record, output, selected, blocked);
        await this.failBeforeLaunch(
          record,
          output,
          this.launchFailureDetail("Launch did not return identity.", error, record, selected),
        );
        throw new SubprocessRuntimeError(
          "launch_not_proven",
          "Process launch was not proven.",
          { cause: error },
        );
        }
      }
    } else rawLaunch = first.value;
    let launch;
    try {
      launch = parseProcessLaunchResult(rawLaunch);
    } catch (error) {
      await this.failBeforeLaunch(record, output, this.launchFailureDetail("Malformed launch result.", error, record, selected));
      throw new SubprocessRuntimeError(
        "launch_not_proven",
        "Process launch was not proven.",
        { cause: error },
      );
    }
    const binding: DurableBackendBinding = {
      registryId: selected.registryId,
      backendId: selected.attestation.backendId,
      implementationGeneration: selected.implementationGeneration,
      implementationDigest: selected.implementationDigest,
      attestationVersion: selected.attestation.attestationVersion,
      attestationDigest: selected.attestationDigest,
      capabilities: selected.attestation.capabilities,
      lifecycle: selected.attestation.lifecycle,
      ...launch,
    };
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "bind_launch",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      binding,
    });
    const observePromise = this.journaledEffect(
      record.invocationId,
      "backend_observe",
      (fence) =>
        selected.backend.observe(
          binding,
          async (stream, bytes) => {
            await output.write(stream, bytes, fence);
            request.onOutput?.(stream, new Uint8Array(bytes));
          },
          fence,
        ),
    );
    // Prevent an unhandledRejection crash if `this.escalate(record)` throws (e.g. backend_signal
    // ECONNREFUSED) before `await observePromise` is reached; awaiting `observePromise` still
    // propagates its rejection normally.
    void observePromise.catch(() => undefined);
    lifecycleTrace("process.launched", { invocationId: record.invocationId, backend: binding.backendId, rootPid: binding.rootPid });
    let observedJournal: Awaited<typeof observePromise>;
    let observation: ReturnType<typeof parseProcessObservation>;
    let phase = "observe";
    try {
      if (record.stopIntent) {
        phase = "escalate_before_observe";
        await this.escalate(record);
        phase = "observe_after_escalate";
        observedJournal = await observePromise;
      } else {
        const race = await Promise.race([
          Promise.resolve(observePromise).then((value) => ({
            kind: "observed" as const,
            value,
          })),
          stopPromise.then((stop) => ({ kind: "stop" as const, stop })),
        ]);
        if (race.kind === "stop") {
          lifecycleTrace("process.stop_requested", { invocationId: record.invocationId, reason: race.stop.reason });
          record = this.requestStopLatest(
            record.invocationId,
            race.stop.reason,
          );
          phase = `escalate_on_${race.stop.reason}`;
          await this.escalate(record);
          phase = "observe_after_escalate";
          observedJournal = await observePromise;
        } else observedJournal = race.value;
      }
      phase = "parse_observation";
      observation = parseProcessObservation(observedJournal.result);
    } catch (error) {
      const current = this.current(record.invocationId);
      // Diagnostic only: the durable detail and the thrown error's cause chain name the failed
      // operation, its system error fields, and the process identity. The message stays unchanged.
      let diagnostic = "(diagnostic unavailable)";
      try {
        annotateFailure(error, { context: processFailureContext(phase, current, binding) });
        diagnostic = describeFailureChain(error);
      } catch {
        // Diagnostics never change the failure path.
      }
      lifecycleTrace("process.backend_unavailable", { invocationId: record.invocationId, diagnostic });
      if (
        [
          "launching",
          "running",
          "stopping",
          "exited",
          "verifying_empty",
          "backend_unavailable",
        ].includes(current.state)
      ) {
        try {
          this.applyFailure(
            current,
            "backend_unavailable",
            `Process observation or termination failed. ${diagnostic}`,
          );
        } catch (recordError) {
          // Unchanged control flow: the recording error still escapes. A lease or fence failure has
          // already dropped the fence, so name the failure that could not be recorded.
          annotateFailure(recordError, { context: `while recording backend_unavailable: ${diagnostic}` });
          throw recordError;
        }
      }
      throw new SubprocessRuntimeError(
        "backend_unavailable",
        "Process observation or termination failed.",
        { cause: error },
      );
    }
    lifecycleTrace("process.observed", { invocationId: record.invocationId, exitCode: observation.exitCode, signal: observation.signal });
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "record_exit",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      effectId: observedJournal.effectId,
      observation: {
        ...(observation.exitCode === undefined
          ? {}
          : { exitCode: observation.exitCode }),
        ...(observation.signal ? { signal: observation.signal } : {}),
        observedAt: this.now(),
      },
    });
    return await this.finish(record, output, selected);
  }

  private async persistLaunchCleanupBlocker(
    record: DurableSubprocessRecord,
    _output: ProcessOutputSession,
    selected: SelectedProcessBackend,
    blocked: { readonly launch: ReturnType<typeof parseProcessLaunchResult>; readonly detail: string },
  ): Promise<GenericProcessResult> {
    const binding: DurableBackendBinding = {
      registryId: selected.registryId,
      backendId: selected.attestation.backendId,
      implementationGeneration: selected.implementationGeneration,
      implementationDigest: selected.implementationDigest,
      attestationVersion: selected.attestation.attestationVersion,
      attestationDigest: selected.attestationDigest,
      capabilities: selected.attestation.capabilities,
      lifecycle: selected.attestation.lifecycle,
      ...blocked.launch,
    };
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "bind_launch",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      binding,
    });
    let detail = blocked.detail;
    try {
      const reconciliation = await this.reconcileBackend(
        record.invocationId,
        selected,
        binding,
      );
      const verified = await this.journaledEffect(
        record.invocationId,
        "backend_verify_empty",
        (fence) => selected.backend.verifyEmpty(binding, fence),
      );
      const verification = parseProcessEmptyVerification(verified.result);
      record = this.current(record.invocationId);
      this.mutate({
        type: "record_empty_verification",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        effectId: verified.effectId,
        verification,
      });
      detail = verification.empty
        ? `${detail} Backend reconciliation reported ${reconciliation.state}; retained binding requires explicit recovery.`
        : verification.detail === detail
          ? detail
          : `${detail} Backend verification: ${verification.detail}`;
    } catch (error) {
      detail = `${detail} Blocker reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`;
    }
    const at = this.now();
    const failed = this.applyFailure(record, "cleanup_blocked", detail, {
      state: "failed",
      failedAt: at,
      code: "launch_cleanup_blocked",
      detail,
    });
    return resultFromFailure(failed);
  }

  private async finish(
    record: DurableSubprocessRecord,
    output: ProcessOutputSession,
    selected?: SelectedProcessBackend,
    assertAuthority: () => void = () => {},
  ): Promise<GenericProcessResult> {
    assertAuthority();
    if (record.state === "exited") {
      let disposition: ProcessOutputDisposition[];
      let finalizeEffectId: string;
      try {
        const finalized = await this.journaledEffect(
          record.invocationId,
          "output_finalize",
          (fence) => { assertAuthority(); return output.finalize(fence); },
        );
        disposition = outputDisposition(finalized.result);
        finalizeEffectId = finalized.effectId;
      } catch {
        const failed = this.applyFailure(
          record,
          "cleanup_blocked",
          "Output finalization failed.",
          {
            state: "failed",
            failedAt: this.now(),
            code: "output_finalize_failed",
            detail: "Recoverable output could not be finalized.",
          },
        );
        return resultFromFailure(failed);
      }
      record = this.current(record.invocationId);
      record = this.mutate({
        type: "begin_verify",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        effectId: finalizeEffectId,
        output: disposition,
      });
    }
    if (record.state !== "verifying_empty") return resultFromFailure(record);
    let binding = requiredBinding(record);
    let backend = selected;
    try {
      if (!backend) {
        try {
          backend = await this.fencedEffect(record.invocationId, (fence) =>
            reattestProcessBackend(this.options.registry, binding, fence),
          );
        } catch {
          backend = await this.fencedEffect(record.invocationId, (fence) =>
            adoptProcessBackendAfterRestart(
              this.options.registry,
              binding,
              fence,
            ),
          );
          record = this.mutate({
            type: "adopt_backend",
            invocationId: record.invocationId,
            expectedRevision: record.revision,
            at: this.now(),
            binding: {
              ...binding,
              registryId: backend.registryId,
              implementationGeneration: backend.implementationGeneration,
              implementationDigest: backend.implementationDigest,
              attestationVersion: backend.attestation.attestationVersion,
              attestationDigest: backend.attestationDigest,
              capabilities: backend.attestation.capabilities,
              lifecycle: backend.attestation.lifecycle,
            },
          });
          binding = requiredBinding(record);
        }
      }
    } catch (error) {
      this.applyFailure(
        record,
        "backend_unavailable",
        "Backend attestation changed before empty verification.",
      );
      throw new SubprocessRuntimeError(
        "backend_unavailable",
        "Backend attestation changed.",
        { cause: error },
      );
    }
    let verification = record.emptyVerification;
    if (!verification) {
      try {
        const verified = await this.journaledEffect(
          record.invocationId,
          "backend_verify_empty",
          (fence) => { assertAuthority(); return backend.backend.verifyEmpty(binding, fence); },
        );
        verification = parseProcessEmptyVerification(verified.result);
        record = this.current(record.invocationId);
        record = this.mutate({
          type: "record_empty_verification",
          invocationId: record.invocationId,
          expectedRevision: record.revision,
          at: this.now(),
          effectId: verified.effectId,
          verification,
        });
      } catch {
        const failed = this.applyFailure(
          record,
          "cleanup_blocked",
          "Malformed empty verification.",
          {
            state: "failed",
            failedAt: this.now(),
            code: "empty_verification_invalid",
            detail: "Backend empty verification was invalid.",
          },
        );
        return resultFromFailure(failed);
      }
    }
    const finishedAt = this.now();
    if (!verification.empty) {
      const failed = this.applyFailure(
        record,
        "cleanup_blocked",
        verification.detail,
        {
          state: "failed",
          failedAt: finishedAt,
          code: "verified_empty_failed",
          detail: verification.detail,
        },
      );
      return resultFromFailure(failed);
    }
    assertAuthority();
    let releaseEffectId: string;
    try {
      let fresh = await this.fencedEffect(record.invocationId, (fence) =>
        reattestProcessBackend(this.options.registry, binding, fence),
      );
      const released = await this.journaledEffect(
        record.invocationId,
        "backend_release",
        async (fence) => {
          assertAuthority();
          const deadline = this.options.clock.now().getTime() + AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS;
          for (;;) {
            try { return await fresh.backend.release(binding, fence); }
            catch (error) {
              if (!(error instanceof ProcessReleasePendingError) || this.options.clock.now().getTime() >= deadline) throw error;
              await this.options.clock.sleep(Math.min(25, Math.max(1, deadline - this.options.clock.now().getTime())));
              assertAuthority();
              fresh = await reattestProcessBackend(this.options.registry, binding, fence);
            }
          }
        },
      );
      parseProcessReleaseResult(released.result);
      releaseEffectId = released.effectId;
    } catch {
      const failed = this.applyFailure(
        record,
        "cleanup_blocked",
        "Backend release failed.",
        {
          state: "failed",
          failedAt: finishedAt,
          code: "backend_release_failed",
          detail: "Backend release was invalid or failed.",
        },
      );
      return resultFromFailure(failed);
    }
    const result = terminalResult(record, finishedAt);
    const cleanup: ProcessCleanupStatus = {
      state: "verified_empty",
      verifiedAt: finishedAt,
      ...(verification.proofArtifactId
        ? { proofArtifactId: verification.proofArtifactId }
        : {}),
    };
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "complete",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: finishedAt,
      effectId: releaseEffectId,
      cleanup,
      result,
    });
    this.maybeCompactSettledRecords();
    return resultFromRecord(record);
  }

  private maybeCompactSettledRecords(): void {
    const compact = this.options.store.compactSettledRecords;
    if (!compact) return;
    this.settledSinceCompaction += 1;
    if (this.settledSinceCompaction < 200) return;
    this.settledSinceCompaction = 0;
    try {
      const step = compact({
        keepRecentCount: 100,
        minRecordBytes: 24_576,
        maxRows: 100,
        afterRowId: this.lastAutoCompactRowId,
        vacuum: false,
      });
      if (step.lastScannedRowId !== undefined && step.lastScannedRowId > this.lastAutoCompactRowId) {
        this.lastAutoCompactRowId = step.lastScannedRowId;
      }
    } catch {
      // Non-fatal maintenance: active execution and fail-closed proofs never depend on compaction.
    }
  }

  private async escalate(snapshot: DurableSubprocessRecord): Promise<void> {
    const existing = this.termination.get(snapshot.invocationId);
    if (existing) return existing;
    const work = this.runEscalation(snapshot).finally(() =>
      this.termination.delete(snapshot.invocationId),
    );
    this.termination.set(snapshot.invocationId, work);
    return work;
  }
  private async runEscalation(
    snapshot: DurableSubprocessRecord,
  ): Promise<void> {
    let record = this.current(snapshot.invocationId);
    if (record.state === "backend_unavailable" && record.stopIntent)
      record = this.applyCurrent(record, (revision) => ({
        type: "request_stop",
        invocationId: record.invocationId,
        expectedRevision: revision,
        at: this.now(),
        reason: record.stopIntent!.reason,
      }));
    else if (
      record.state === "running" ||
      record.state === "backend_unavailable"
    )
      record = this.requestStopLatest(
        record.invocationId,
        record.stopIntent?.reason ?? "cancelled",
      );
    if (
      (record.state !== "stopping" && record.state !== "cleanup_blocked") ||
      !record.backendBinding
    ) return;
    const actions = ["interrupt", "terminate", "force_terminate"] as const;
    for (let index = 0; index < actions.length; index += 1) {
      record = this.current(record.invocationId);
      if (record.state !== "stopping" && record.state !== "cleanup_blocked") return;
      const action = actions[index]!;
      const prior = record.escalation.find((entry) => entry.action === action);
      if (prior && prior.outcome !== "requested") {
        if (prior.outcome === "exited") return;
        if (index < this.grace.length)
          await this.fencedEffect(record.invocationId, () =>
            this.options.clock.sleep(this.grace[index]!),
          );
        continue;
      }
      if (!prior) {
        record = this.mutate({
          type: "start_escalation",
          invocationId: record.invocationId,
          expectedRevision: record.revision,
          action,
          requestedAt: this.now(),
        });
      }
      let outcome: "running" | "exited" | "failed" = "failed";
      let detail: string | undefined;
      let signalEffectId: string | undefined;
      let selected: SelectedProcessBackend | undefined;
      let binding: ProcessBackendBinding | undefined;
      try {
        binding = requiredBinding(record);
        selected = await this.fencedEffect(record.invocationId, (fence) =>
          reattestProcessBackend(
            this.options.registry,
            binding!,
            fence,
          ),
        );
      } catch (error) {
        detail = error instanceof Error ? error.message : "Signal failed";
      }
      lifecycleTrace("process.signal", { invocationId: record.invocationId, action, reattested: Boolean(selected && binding), ...(detail ? { detail } : {}) });
      if (selected && binding) {
        const signalled = await this.journaledEffect(
          record.invocationId,
          "backend_signal",
          (fence) =>
            selected.backend.signal(binding!, action, fence),
        );
        const parsedOutcome = parseProcessSignalResult(signalled.result).state;
        signalEffectId = signalled.effectId;
        outcome =
          this.current(record.invocationId).state === "exited"
            ? "exited"
            : parsedOutcome;
      }
      record = this.current(record.invocationId);
      record = this.mutate({
        type: "finish_escalation",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        action,
        completedAt: this.now(),
        outcome,
        ...(detail ? { detail } : {}),
        ...(signalEffectId ? { effectId: signalEffectId } : {}),
      });
      lifecycleTrace("process.signal_result", { invocationId: record.invocationId, action, outcome, state: record.state });
      if (record.state === "exited") return;
      if (outcome === "failed") {
        if (record.state === "cleanup_blocked")
          throw new SubprocessRuntimeError(
            "identity_mismatch",
            "Blocked backend authority could not be freshly revalidated.",
          );
        this.applyFailure(
          record,
          "identity_mismatch",
          "Backend authority could not be freshly revalidated before signal.",
        );
        throw new SubprocessRuntimeError(
          "identity_mismatch",
          "Backend authority could not be freshly revalidated.",
        );
      }
      if (outcome === "exited") return;
      if (index < this.grace.length)
        await this.fencedEffect(record.invocationId, () =>
          this.options.clock.sleep(this.grace[index]!),
        );
    }
  }

  private async reconcileBackend(
    invocationId: string,
    selected: SelectedProcessBackend,
    binding: DurableBackendBinding,
  ): Promise<ReturnType<typeof parseProcessReconciliation>> {
    const journal = await this.journaledEffect(
      invocationId,
      "backend_reconcile",
      (fence) => selected.backend.reconcile(binding, fence),
    );
    const reconciliation = parseProcessReconciliation(journal.result);
    const record = this.current(invocationId);
    this.mutate({
      type: "record_reconciliation",
      invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      effectId: journal.effectId,
      outcome: reconciliation.state,
      ...(reconciliation.state === "exited" &&
      reconciliation.exitCode !== undefined
        ? { exitCode: reconciliation.exitCode }
        : {}),
      ...(reconciliation.state === "exited" && reconciliation.signal
        ? { signal: reconciliation.signal }
        : {}),
    });
    return reconciliation;
  }

  private async reconcileRecord(
    snapshot: DurableSubprocessRecord,
  ): Promise<void> {
    let record = this.current(snapshot.invocationId);
    let output: ProcessOutputSession;
    try {
      if (record.outputPrepared) {
        const reopened = await this.journaledEffect(
          record.invocationId,
          "output_reopen",
          (fence) => this.options.outputs.reopen(record.outputOwnerId, fence),
        );
        output = reopened.result;
        record = this.current(record.invocationId);
        record = this.mutate({
          type: "record_output_reopen",
          invocationId: record.invocationId,
          expectedRevision: record.revision,
          at: this.now(),
          effectId: reopened.effectId,
        });
      } else {
        output = await this.fencedEffect(record.invocationId, (fence) =>
          this.options.outputs.prepare(record.outputOwnerId, fence),
        );
        record = this.mutate({
          type: "mark_output_prepared",
          invocationId: record.invocationId,
          expectedRevision: record.revision,
          at: this.now(),
        });
      }
    } catch (error) {
      throw new SubprocessRuntimeError(
        "outcome_unknown",
        "Output ownership could not be reopened.",
        { cause: error },
      );
    }
    if (
      record.state === "cleanup_blocked" &&
      !record.backendBinding &&
      record.result?.outcome === "launch_failed"
    ) {
      try {
        await this.cleanupOutput(record, output);
      } catch {
        this.blockPrelaunchCleanup(record);
        return;
      }
      record = this.current(record.invocationId);
      this.mutate({
        type: "settle_output_cleanup",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
      });
      return;
    }
    if (record.state === "cleanup_blocked" && record.backendBinding) {
      await this.recoverBoundCleanup(record, output);
      return;
    }
    if (record.state === "prepared") {
      try {
        await this.cleanupOutput(record, output);
      } catch {
        this.blockPrelaunchCleanup(record);
        return;
      }
      record = this.current(record.invocationId);
      this.mutate({
        type: "fail_launch",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        detail: "Restart found prepared intent.",
      });
      return;
    }
    if (record.state === "launching") {
      this.applyFailure(
        record,
        "orphaned",
        "Restart found launch without durable identity.",
      );
      return;
    }
    if (record.state === "exited" || record.state === "verifying_empty") {
      await this.finish(record, output);
      return;
    }
    if (!record.backendBinding)
      throw new SubprocessRuntimeError(
        "identity_mismatch",
        "Recoverable process lacks durable identity.",
      );
    let binding = requiredBinding(record);
    let selected: SelectedProcessBackend;
    try {
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        reattestProcessBackend(
          this.options.registry,
          binding,
          fence,
        ),
      );
    } catch {
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        adoptProcessBackendAfterRestart(
          this.options.registry,
          binding,
          fence,
        ),
      );
      const prior = binding;
      record = this.mutate({
        type: "adopt_backend",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        binding: {
          ...prior,
          registryId: selected.registryId,
          implementationGeneration: selected.implementationGeneration,
          implementationDigest: selected.implementationDigest,
          attestationVersion: selected.attestation.attestationVersion,
          attestationDigest: selected.attestationDigest,
          capabilities: selected.attestation.capabilities,
          lifecycle: selected.attestation.lifecycle,
        },
      });
      binding = requiredBinding(record);
    }
    const activeBinding = binding;
    const reconciliation = await this.reconcileBackend(
      record.invocationId,
      selected,
      activeBinding,
    );
    if (reconciliation.state === "identity_mismatch") {
      this.applyFailure(
        record,
        "identity_mismatch",
        "Backend reconciliation rejected identity.",
      );
      return;
    }
    if (reconciliation.state === "outcome_unknown") {
      this.applyFailure(
        record,
        "outcome_unknown",
        "Backend reconciliation outcome is unknown.",
      );
      return;
    }
    if (reconciliation.state === "running") {
      if (record.stopIntent) await this.escalate(record);
      let observation;
      let observationEffectId: string;
      try {
        const observed = await this.journaledEffect(
          record.invocationId,
          "backend_observe",
          (fence) =>
            selected.backend.observe(
              activeBinding,
              (stream, bytes) => output.write(stream, bytes, fence),
              fence,
            ),
        );
        observation = parseProcessObservation(observed.result);
        observationEffectId = observed.effectId;
      } catch (error) {
        throw new SubprocessRuntimeError(
          "outcome_unknown",
          "Recovered observation failed.",
          { cause: error },
        );
      }
      record = this.current(record.invocationId);
      record = this.mutate({
        type: "record_exit",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        effectId: observationEffectId,
        observation: {
          ...(observation.exitCode === undefined
            ? {}
            : { exitCode: observation.exitCode }),
          ...(observation.signal ? { signal: observation.signal } : {}),
          observedAt: this.now(),
        },
      });
    } else {
      record = this.current(record.invocationId);
      record = this.mutate({
        type: "record_exit",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        observation: {
          ...(reconciliation.exitCode === undefined
            ? {}
            : { exitCode: reconciliation.exitCode }),
          ...(reconciliation.signal ? { signal: reconciliation.signal } : {}),
          observedAt: this.now(),
        },
      });
    }
    await this.finish(record, output, selected);
  }

  private async recoverBoundCleanup(
    snapshot: DurableSubprocessRecord,
    output: ProcessOutputSession,
  ): Promise<void> {
    let record = this.current(snapshot.invocationId);
    let binding = requiredBinding(record);
    let selected: SelectedProcessBackend;
    try {
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        reattestProcessBackend(this.options.registry, binding, fence),
      );
    } catch {
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        adoptProcessBackendAfterRestart(this.options.registry, binding, fence),
      );
      record = this.mutate({
        type: "adopt_backend",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: this.now(),
        binding: {
          ...binding,
          registryId: selected.registryId,
          implementationGeneration: selected.implementationGeneration,
          implementationDigest: selected.implementationDigest,
          attestationVersion: selected.attestation.attestationVersion,
          attestationDigest: selected.attestationDigest,
          capabilities: selected.attestation.capabilities,
          lifecycle: selected.attestation.lifecycle,
        },
      });
      binding = requiredBinding(record);
    }
    let reconciliation = await this.reconcileBackend(
      record.invocationId,
      selected,
      binding,
    );
    if (reconciliation.state === "running" && record.stopIntent) {
      await this.escalate(record);
      record = this.current(record.invocationId);
      if (record.state !== "cleanup_blocked") return;
      binding = requiredBinding(record);
      selected = await this.fencedEffect(record.invocationId, (fence) =>
        reattestProcessBackend(this.options.registry, binding, fence),
      );
      reconciliation = await this.reconcileBackend(
        record.invocationId,
        selected,
        binding,
      );
    }
    if (reconciliation.state !== "exited") return;
    record = this.current(record.invocationId);
    record = this.mutate({
      type: "resume_blocked_exit",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      observation: {
        ...(reconciliation.exitCode === undefined
          ? {}
          : { exitCode: reconciliation.exitCode }),
        ...(reconciliation.signal ? { signal: reconciliation.signal } : {}),
        observedAt: this.now(),
      },
    });
    await this.finish(record, output, selected);
  }

  private async classifyReconciliationFailure(
    snapshot: DurableSubprocessRecord,
    error: unknown,
  ): Promise<void> {
    const record = this.options.store.readByInvocation(snapshot.invocationId);
    if (
      !record ||
      ![
        "prepared",
        "launching",
        "running",
        "stopping",
        "exited",
        "verifying_empty",
        "backend_unavailable",
      ].includes(record.state)
    )
      return;
    try {
      if (record.state === "prepared")
        this.mutate({
          type: "fail_launch",
          invocationId: record.invocationId,
          expectedRevision: record.revision,
          at: this.now(),
          detail: "Reconciliation failed before launch.",
        });
      else
        this.applyFailure(
          record,
          "outcome_unknown",
          error instanceof Error ? error.message : "Reconciliation failed.",
        );
    } catch {}
  }
  private async recoverBlockedRetry(
    snapshot: DurableSubprocessRecord,
  ): Promise<GenericProcessResult> {
    const owned = this.takeRecoveryOwnership(snapshot);
    if (!owned) return resultFromRecord(snapshot);
    try {
      await this.reconcileRecord(owned);
    } catch (error) {
      await this.classifyReconciliationFailure(owned, error);
    }
    return resultFromRecord(this.current(snapshot.invocationId));
  }
  private takeRecoveryOwnership(
    snapshot: DurableSubprocessRecord,
    activeEffectMode?: "join_active_observation",
  ): DurableSubprocessRecord | undefined {
    let record = this.current(snapshot.invocationId);
    const leaseIsLive =
      Date.parse(record.leaseExpiresAt) > this.options.clock.now().getTime();
    if (
      record.pendingEffects.length > 0 &&
      !this.canJoinActiveObservationForSignal(
        record,
        leaseIsLive,
        activeEffectMode,
      )
    )
      return undefined;
    if (leaseIsLive && record.ownerId !== this.ownerId) return undefined;
    if (leaseIsLive) {
      this.fences.set(record.invocationId, record.fencingToken);
      record = this.applyCurrent(record, (revision) => ({
        type: "renew_lease",
        invocationId: record.invocationId,
        expectedRevision: revision,
        at: this.now(),
        leaseExpiresAt: this.leaseExpiry(),
      }));
    } else {
      record = this.writer.apply({
        type: "takeover_lease",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        ownerId: this.ownerId,
        fencingToken: record.fencingToken + 1,
        at: this.now(),
        leaseExpiresAt: this.leaseExpiry(),
      });
    }
    this.fences.set(record.invocationId, record.fencingToken);
    return record;
  }
  private canJoinActiveObservationForSignal(
    record: DurableSubprocessRecord,
    leaseIsLive: boolean,
    mode?: "join_active_observation",
  ): boolean {
    if (
      mode !== "join_active_observation" ||
      !leaseIsLive ||
      record.state !== "running" ||
      record.stopIntent !== undefined ||
      record.ownerId !== this.ownerId ||
      this.fences.get(record.invocationId) !== record.fencingToken ||
      record.pendingEffects.length !== 1
    )
      return false;
    const effect = record.pendingEffects[0]!;
    return (
      effect.family === "backend_observe" &&
      effect.phase === "started" &&
      effect.ownerId === record.ownerId &&
      effect.fencingToken === record.fencingToken &&
      this.activeJournalEffects
        .get(record.invocationId)
        ?.get(effect.effectId) === "backend_observe"
    );
  }
  private requestStopLatest(
    invocationId: string,
    reason: "cancelled" | "timed_out",
  ): DurableSubprocessRecord {
    const record = this.current(invocationId);
    if (record.stopIntent) return record;
    return this.applyCurrent(record, (revision) => ({
      type: "request_stop",
      invocationId,
      expectedRevision: revision,
      at: this.now(),
      reason,
    }));
  }
  private applyCurrent(
    record: DurableSubprocessRecord,
    make: (revision: number) => DurableProcessCommand,
  ): DurableSubprocessRecord {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return this.mutate(make(record.revision));
      } catch (error) {
        if (
          !/revision conflict/i.test(
            error instanceof Error ? error.message : "",
          ) ||
          attempt === 2
        )
          throw error;
        record = this.current(record.invocationId);
      }
    }
    throw new Error("unreachable");
  }
  private mutate(command: DurableProcessCommand): DurableSubprocessRecord {
    const fencingToken = this.fences.get(command.invocationId);
    if (fencingToken === undefined)
      throw new Error("Process owner fencing authority is unavailable.");
    return this.writer.apply({
      ...command,
      ownerId: this.ownerId,
      fencingToken,
    });
  }
  private applyFailure(
    record: DurableSubprocessRecord,
    state:
      | "orphaned"
      | "identity_mismatch"
      | "backend_unavailable"
      | "outcome_unknown"
      | "cleanup_blocked",
    detail: string,
    cleanup?: ProcessCleanupStatus,
  ): DurableSubprocessRecord {
    record = this.current(record.invocationId);
    const result =
      state === "cleanup_blocked"
        ? terminalResult(record, this.now(), "cleanup_failed")
        : undefined;
    return this.mutate({
      type: "fail",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      state,
      detail,
      ...(cleanup ? { cleanup } : {}),
      ...(result ? { result } : {}),
    });
  }
  private async cleanupOutput(
    record: DurableSubprocessRecord,
    output: ProcessOutputSession,
  ): Promise<void> {
    await this.fencedEffect(record.invocationId, (fence) =>
      output.cleanup(fence),
    );
  }
  /**
   * Diagnostic only: the launch failure's reason plus the error chain. Never throws. The `launch`
   * tag covers the whole launch step (authority callbacks and the backend); a lease or fence failure
   * keeps the more specific tag fencedEffect gave it.
   */
  private launchFailureDetail(reason: string, error: unknown, record: DurableSubprocessRecord, selected: SelectedProcessBackend): string {
    let diagnostic = "(diagnostic unavailable)";
    try {
      annotateFailure(error, { operation: "launch", context: `backend=${selected.attestation.backendId}` });
      diagnostic = describeFailureChain(error);
    } catch { /* Diagnostics never change the failure path. */ }
    lifecycleTrace("process.launch_failed", { invocationId: record.invocationId, reason, diagnostic });
    return `${reason} ${diagnostic}`;
  }
  private async failBeforeLaunch(
    record: DurableSubprocessRecord,
    output: ProcessOutputSession,
    detail: string,
  ): Promise<void> {
    try {
      await this.cleanupOutput(record, output);
    } catch {
      this.blockPrelaunchCleanup(record);
      return;
    }
    record = this.current(record.invocationId);
    this.mutate({
      type: "fail_launch",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      detail,
    });
  }
  private blockPrelaunchCleanup(
    record: DurableSubprocessRecord,
  ): DurableSubprocessRecord {
    record = this.current(record.invocationId);
    const at = this.now();
    return this.mutate({
      type: "fail",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at,
      state: "cleanup_blocked",
      detail: "Recoverable output owner cleanup failed.",
      cleanup: {
        state: "failed",
        failedAt: at,
        code: "output_cleanup_failed",
        detail: "Recoverable output owner cleanup failed.",
      },
      result: { outcome: "launch_failed", finishedAt: at },
    });
  }
  private current(id: string): DurableSubprocessRecord {
    const record = this.options.store.readByInvocation(id);
    if (!record) throw new Error(`Unknown process invocation ${id}.`);
    return record;
  }
  private async observeExisting(
    invocationId: string,
  ): Promise<GenericProcessResult> {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const record = this.options.store.readByInvocation(invocationId);
      if (!record)
        throw new SubprocessRuntimeError(
          "outcome_unknown",
          "Durable invocation disappeared.",
        );
      if (record.result) return resultFromRecord(record);
      if (
        ![
          "prepared",
          "launching",
          "running",
          "stopping",
          "exited",
          "verifying_empty",
          "backend_unavailable",
        ].includes(record.state)
      )
        throw new SubprocessRuntimeError(
          "outcome_unknown",
          `Durable invocation ended in ${record.state}.`,
        );
      await this.options.clock.sleep(1);
    }
    throw new SubprocessRuntimeError(
      "outcome_unknown",
      "Timed out observing the existing durable invocation.",
    );
  }
  private now(): string {
    return this.options.clock.now().toISOString();
  }
  private leaseExpiry(): string {
    return new Date(
      this.options.clock.now().getTime() + this.leaseMs,
    ).toISOString();
  }
  private renew(record: DurableSubprocessRecord): DurableSubprocessRecord {
    return this.mutate({
      type: "renew_lease",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: this.now(),
      leaseExpiresAt: this.leaseExpiry(),
    });
  }
  private fence(invocationId: string): ProcessEffectFence {
    const fencingToken = this.fences.get(invocationId);
    if (fencingToken === undefined)
      throw new Error("Process owner fencing authority is unavailable.");
    return Object.freeze({ ownerId: this.ownerId, fencingToken });
  }
  private assertFence(invocationId: string, fence: ProcessEffectFence): void {
    const record = this.current(invocationId);
    if (
      record.ownerId !== fence.ownerId ||
      record.fencingToken !== fence.fencingToken ||
      this.fences.get(invocationId) !== fence.fencingToken
    )
      throw new Error("Process owner fencing token is stale.");
  }
  private async fencedEffect<T>(
    invocationId: string,
    effect: (fence: ProcessEffectFence) => Promise<T>,
  ): Promise<T> {
    const fence = this.fence(invocationId);
    this.assertFence(invocationId, fence);
    const heartbeat = this.startHeartbeat(invocationId, fence);
    let result: T | undefined;
    let failure: unknown;
    try {
      result = await effect(fence);
    } catch (error) {
      failure = error;
    }
    const heartbeatFailure = await heartbeat.stop();
    try { this.assertFence(invocationId, fence); }
    catch (fenceFailure) { annotateFailure(fenceFailure, { operation: "fenced_effect.fence_check" }); throw fenceFailure; }
    if (heartbeatFailure) {
      annotateFailure(heartbeatFailure, { operation: "fenced_effect.lease_heartbeat" });
      throw heartbeatFailure;
    }
    if (failure) throw failure;
    return result as T;
  }
  private async journaledEffect<T>(
    invocationId: string,
    family: DurableProcessEffectFamily,
    effect: (fence: ProcessEffectFence) => Promise<T>,
  ): Promise<{ readonly result: T; readonly effectId: string }> {
    const fence = this.fence(invocationId);
    this.assertFence(invocationId, fence);
    const effectId = safeOwnerId(`effect-${randomUUID()}`);
    const current = this.current(invocationId);
    this.mutate({
      type: "begin_effect",
      invocationId,
      expectedRevision: current.revision,
      at: this.now(),
      effectId,
      family,
      resolution: "commit",
    });
    const active =
      this.activeJournalEffects.get(invocationId) ??
      new Map<string, DurableProcessEffectFamily>();
    active.set(effectId, family);
    this.activeJournalEffects.set(invocationId, active);
    const heartbeat = this.startHeartbeat(invocationId, fence);
    lifecycleTrace("effect.begin", { invocationId, family, effectId });
    let result: T | undefined;
    let failure: unknown;
    let rejected = false;
    try {
      result = await effect(fence);
    } catch (error) {
      rejected = true;
      failure = error;
    } finally {
      active.delete(effectId);
      if (active.size === 0) this.activeJournalEffects.delete(invocationId);
    }
    const heartbeatFailure = await heartbeat.stop();
    let fenceFailure: unknown;
    try {
      this.assertFence(invocationId, fence);
    } catch (error) {
      fenceFailure = error;
    }
    // Diagnostic only: name which of the three outcomes ended the effect. A lease or fence failure
    // replaces the effect's own outcome, so the log must say so.
    if (rejected) annotateFailure(failure, { operation: family });
    if (heartbeatFailure != null) annotateFailure(heartbeatFailure, { operation: `${family}.lease_heartbeat`, context: `effect ${rejected ? "rejected" : "settled"} before the heartbeat stopped` });
    if (fenceFailure !== undefined) annotateFailure(fenceFailure, { operation: `${family}.fence_check`, context: `effect ${rejected ? "rejected" : "settled"} before the fence check` });
    lifecycleTrace("effect.end", {
      invocationId, family, effectId,
      outcome: heartbeatFailure != null ? "lease_heartbeat_failed" : fenceFailure !== undefined ? "fence_failed" : rejected ? "rejected" : "settled",
      ...(rejected ? { error: describeFailureChain(failure) } : {}),
    });
    if (heartbeatFailure != null || fenceFailure !== undefined) {
      this.fences.delete(invocationId);
      throw heartbeatFailure ?? fenceFailure;
    }
    if (rejected) throw failure;
    const latest = this.current(invocationId);
    this.mutate({
      type: "complete_effect",
      invocationId,
      expectedRevision: latest.revision,
      at: this.now(),
      effectId,
      leaseExpiresAt: this.leaseExpiry(),
    });
    return { result: result as T, effectId };
  }
  private startHeartbeat(
    invocationId: string,
    fence: ProcessEffectFence,
  ): { stop(): Promise<unknown> } {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = Promise.resolve();
    let failure: unknown;
    const schedule = () => {
      if (stopped || failure) return;
      timer = setTimeout(() => {
        pending = Promise.resolve()
          .then(() => {
            this.assertFence(invocationId, fence);
            const current = this.current(invocationId);
            this.renew(current);
          })
          .catch((error) => {
            failure = error;
          })
          .finally(schedule);
      }, this.heartbeatMs);
      timer.unref?.();
    };
    schedule();
    return {
      stop: async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        await pending;
        return failure;
      },
    };
  }
  private stopTrigger(request: SnapshotInvocation): Promise<StopTrigger> {
    const candidates: Promise<StopTrigger>[] = [];
    if (request.signal) {
      if (request.signal.aborted)
        candidates.push(Promise.resolve({ reason: "cancelled" }));
      else
        candidates.push(
          new Promise((resolve) =>
            request.signal!.addEventListener(
              "abort",
              () => resolve({ reason: "cancelled" }),
              { once: true },
            ),
          ),
        );
    }
    if (request.deadline) {
      const delay = Math.max(
        0,
        request.deadline.getTime() - this.options.clock.now().getTime(),
      );
      candidates.push(
        this.options.clock.sleep(delay).then(() => ({ reason: "timed_out" })),
      );
    }
    return candidates.length
      ? Promise.race(candidates)
      : new Promise(() => undefined);
  }
}

/** Diagnostic text for a backend_unavailable failure: never the opaque identity or fencing token. */
function processFailureContext(
  phase: string,
  record: DurableSubprocessRecord,
  binding: { readonly backendId: string; readonly rootPid?: number },
): string {
  const escalation = record.escalation.map((entry) => `${entry.action}:${entry.outcome}${entry.detail ? `(${entry.detail})` : ""}`).join(",");
  const pending = record.pendingEffects.map((entry) => `${entry.family}:${entry.phase}`).join(",");
  return `phase=${phase} state=${record.state} backend=${binding.backendId} rootPid=${binding.rootPid ?? "unknown"}` +
    `${escalation ? ` escalation=${escalation}` : ""}${pending ? ` pendingEffects=${pending}` : ""}`;
}

export function createSubprocessRuntimeKernel(
  options: SubprocessRuntimeKernelOptions,
): SubprocessRuntimeKernel {
  const safeOptions = strictRecord(
    options,
    "runtime kernel options",
  ) as unknown as SubprocessRuntimeKernelOptions;
  assertKeys(
    safeOptions as unknown as Record<string, unknown>,
    new Set([
      "registry",
      "state",
      "stateKey",
      "clock",
      "environments",
      "outputs",
      "createLogicalProcessId",
      "escalationGraceMs",
      "leaseDurationMs",
      "leaseHeartbeatMs",
    ]),
    "runtime kernel options",
  );
  options = safeOptions;
  const registry = assertProcessBackendRegistryAuthority(options.registry);
  const stateKey = new Uint8Array(options.stateKey);
  const stateObject = strictRecord(options.state, "runtime state");
  assertKeys(stateObject, new Set(["kind", "path"]), "runtime state");
  if (stateObject.kind !== "memory" && stateObject.kind !== "sqlite")
    throw new Error("Runtime state is invalid.");
  if (stateObject.kind === "memory" && stateObject.path !== undefined)
    throw new Error("Runtime state is invalid.");
  if (stateObject.kind === "sqlite" && typeof stateObject.path !== "string")
    throw new Error("Runtime state is invalid.");
  const storeKernel =
    stateObject.kind === "memory"
      ? createInMemoryDurableProcessKernel(stateKey)
      : openSqliteDurableProcessKernel(stateObject.path as string, stateKey);
  const writer = runtimeWriterFromOwnedKernel(storeKernel);
  void writer;
  if (
    !(options.stateKey instanceof Uint8Array) ||
    options.stateKey.byteLength < 32
  )
    throw new Error("Runner state key is invalid.");
  const grants = new GrantVault(stateKey);
  const leaseDurationMs = positiveInteger(
    options.leaseDurationMs ?? 300_000,
    "leaseDurationMs",
  );
  const leaseHeartbeatMs = positiveInteger(
    options.leaseHeartbeatMs ?? Math.max(1, Math.floor(leaseDurationMs / 3)),
    "leaseHeartbeatMs",
  );
  if (leaseHeartbeatMs >= leaseDurationMs)
    throw new Error("Lease heartbeat must be shorter than the lease duration.");
  const clock = Object.freeze({
    now: options.clock.now.bind(options.clock),
    sleep: options.clock.sleep.bind(options.clock),
  });
  const environments = Object.freeze({
    prepare: options.environments.prepare.bind(options.environments),
    withChildEnvironment: options.environments.withChildEnvironment.bind(
      options.environments,
    ),
  });
  const outputs = Object.freeze({
    prepare: options.outputs.prepare.bind(options.outputs),
    reopen: options.outputs.reopen.bind(options.outputs),
  });
  const internal: InternalRuntimeOptions = Object.freeze({
    registry,
    writer,
    store: storeKernel.store,
    stateKey: new Uint8Array(options.stateKey),
    grants,
    clock,
    environments,
    outputs,
    leaseDurationMs,
    leaseHeartbeatMs,
    ...(options.createLogicalProcessId
      ? { createLogicalProcessId: options.createLogicalProcessId }
      : {}),
    ...(options.escalationGraceMs
      ? {
          escalationGraceMs: Object.freeze([
            ...options.escalationGraceMs,
          ]) as readonly [number, number],
        }
      : {}),
  });
  const core = new RunnerSubprocessRuntime(internal);
  const runtimeObject = Object.create(null) as Record<string, unknown>;
  Object.defineProperties(runtimeObject, {
    invoke: {
      value: core.invoke.bind(core),
      enumerable: true,
      writable: false,
      configurable: false,
    },
    cancel: {
      value: core.cancel.bind(core),
      enumerable: true,
      writable: false,
      configurable: false,
    },
    reconcileStartup: {
      value: core.reconcileStartup.bind(core),
      enumerable: true,
      writable: false,
      configurable: false,
    },
    recoverExceptional: {
      value: core.recoverExceptional.bind(core),
      enumerable: true,
      writable: false,
      configurable: false,
    },
  });
  const runtime = Object.freeze(runtimeObject) as unknown as SubprocessRuntime;
  const grantsController = Object.freeze({
    issue: (value: unknown) => grants.issue(value),
    revoke: (id: string) => grants.revoke(id),
  });
  return Object.freeze({
    runtime,
    grantsController,
    readOnlyStore: storeKernel.store,
    canRecoverExceptional: core.canRecoverExceptional.bind(core),
  });
}

function snapshotInvocation(value: unknown): SnapshotInvocation {
  const o = strictRecord(value, "invocation");
  assertKeys(
    o,
    new Set([
      "intent",
      "grantId",
      "ambientEnvironment",
      "explicitEnvironment",
      "credentialGrantId",
      "onOutput",
      "assertReuseAuthority",
      "reusePreparedEnvironment",
      "onPreparedEnvironment",
      "signal",
      "deadline",
    ]),
    "invocation",
  );
  const intentObject = strictRecord(o.intent, "intent");
  const intent = deepFreeze(
    parseExecutionInvocationIntent({
      ...intentObject,
      arguments: snapshotStrings(intentObject.arguments, "arguments"),
      requestedCapabilities: snapshotStrings(
        intentObject.requestedCapabilities,
        "requestedCapabilities",
      ),
    }),
  );
  const grantId = safeText(o.grantId, "grantId");
  const ambientEnvironment = snapshotEnvironment(o.ambientEnvironment);
  const explicitEnvironment =
    o.explicitEnvironment === undefined
      ? undefined
      : snapshotEnvironment(o.explicitEnvironment);
  const credentialGrantId =
    o.credentialGrantId === undefined
      ? undefined
      : safeText(o.credentialGrantId, "credentialGrantId");
  const assertReuseAuthority = o.assertReuseAuthority;
  if (assertReuseAuthority !== undefined && typeof assertReuseAuthority !== "function") throw new Error("Invocation reuse authority callback is invalid.");
  const reusePreparedEnvironment = o.reusePreparedEnvironment;
  if (reusePreparedEnvironment !== undefined && typeof reusePreparedEnvironment !== "function") throw new Error("Invocation reuse callback is invalid.");
  const onPreparedEnvironment = o.onPreparedEnvironment;
  if (onPreparedEnvironment !== undefined && typeof onPreparedEnvironment !== "function") throw new Error("Invocation environment observer is invalid.");
  const onOutput = o.onOutput;
  if (onOutput !== undefined && typeof onOutput !== "function") throw new Error("Invocation output observer is invalid.");
  const signal = o.signal === undefined ? undefined : o.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new Error("Invocation signal is invalid.");
  const deadline = o.deadline === undefined ? undefined : o.deadline;
  if (
    deadline !== undefined &&
    (!(deadline instanceof Date) || Number.isNaN(deadline.getTime()))
  )
    throw new Error("Invocation deadline is invalid.");
  return Object.freeze({
    intent,
    grantId,
    ambientEnvironment,
    ...(explicitEnvironment ? { explicitEnvironment } : {}),
    ...(credentialGrantId ? { credentialGrantId } : {}),
    ...(assertReuseAuthority ? {assertReuseAuthority: assertReuseAuthority as NonNullable<SubprocessInvocation["assertReuseAuthority"]>} : {}),
    ...(reusePreparedEnvironment ? {reusePreparedEnvironment: reusePreparedEnvironment as NonNullable<SubprocessInvocation["reusePreparedEnvironment"]>} : {}),
    ...(onPreparedEnvironment ? {onPreparedEnvironment: onPreparedEnvironment as NonNullable<SubprocessInvocation["onPreparedEnvironment"]>} : {}),
    ...(onOutput ? { onOutput: onOutput as NonNullable<SubprocessInvocation["onOutput"]> } : {}),
    ...(signal ? { signal } : {}),
    ...(deadline ? { deadline: new Date(deadline) } : {}),
  });
}
function consumeGrant(
  authority: GrantVault,
  id: string,
  intent: ExecutionInvocationIntent,
  now: Date,
): ConsumedExecutionGrant {
  let raw: unknown;
  try {
    raw = authority.consume(id);
  } catch {
    throw new Error("Execution grant is invalid.");
  }
  try {
    const grant = parseGrant(raw);
    if (
      grant.grantId !== id ||
      grant.runId !== intent.runId ||
      grant.invocationId !== intent.invocationId ||
      Date.parse(grant.issuedAt) > now.getTime() ||
      (grant.expiresAt && Date.parse(grant.expiresAt) <= now.getTime())
    )
      throw new Error();
    return grant;
  } catch {
    throw new Error("Execution grant is invalid.");
  }
}
function parseGrant(raw: unknown): ConsumedExecutionGrant {
  const o = strictRecord(raw, "execution grant");
  assertKeys(
    o,
    new Set([
      "grantId",
      "runId",
      "invocationId",
      "issuedAt",
      "expiresAt",
      "access",
    ]),
    "execution grant",
  );
  const access = parseAccess(o.access);
  const grant: ConsumedExecutionGrant = {
    grantId: safeText(o.grantId, "grantId"),
    runId: safeText(o.runId, "runId"),
    invocationId: safeText(o.invocationId, "invocationId"),
    issuedAt: dateText(o.issuedAt, "issuedAt"),
    ...(o.expiresAt === undefined
      ? {}
      : { expiresAt: dateText(o.expiresAt, "expiresAt") }),
    access,
  };
  return deepFreeze(grant);
}
function parseAccess(value: unknown): ExactPathAccess[] {
  if (!Array.isArray(value)) throw new Error();
  return value.map((entry) => {
    const o = strictRecord(entry, "access");
    assertKeys(o, new Set(["canonicalPath", "mode"]), "access");
    const mode = o.mode;
    if (mode !== "read" && mode !== "write" && mode !== "create")
      throw new Error();
    return Object.freeze({
      canonicalPath: safeText(o.canonicalPath, "canonicalPath"),
      mode,
    });
  });
}
function outputDisposition(
  result: BoundedOutputSpoolResult,
): ProcessOutputDisposition[] {
  const root = strictRecord(result, "output result");
  assertKeys(root, new Set(["streams"]), "output result");
  if (!Array.isArray(root.streams) || root.streams.length !== 2)
    throw new Error("Output result is invalid.");
  return root.streams.map((stream) => {
    const plain = strictRecord(stream, "output stream");
    assertKeys(
      plain,
      new Set([
        "stream",
        "tail",
        "tailBytesBase64",
        "tailByteLength",
        "tailDisplayTruncated",
        "totalBytes",
        "truncated",
        "spillBytes",
        "lossyBytes",
        "lossyOutput",
        "lossReason",
        "lossReasons",
        "spillState",
        "spillArtifactId",
      ]),
      "output stream",
    );
    if (
      (plain.stream !== "stdout" && plain.stream !== "stderr") ||
      typeof plain.tail !== "string" ||
      !nonNegative(plain.totalBytes) ||
      typeof plain.truncated !== "boolean" ||
      !nonNegative(plain.spillBytes) ||
      !nonNegative(plain.lossyBytes) ||
      typeof plain.lossyOutput !== "boolean" ||
      !Array.isArray(plain.lossReasons) ||
      typeof plain.spillState !== "string"
    )
      throw new Error("Output result is invalid.");
    return parseProcessOutputDisposition({
      stream: plain.stream,
      tail: plain.tail,
      ...(plain.tailBytesBase64 === undefined && plain.tailByteLength === undefined
        ? {} : { tailBytesBase64: plain.tailBytesBase64, tailByteLength: plain.tailByteLength }),
      totalBytes: plain.totalBytes,
      truncated: plain.truncated,
      ...(plain.spillArtifactId === undefined
        ? {}
        : { spillArtifactId: plain.spillArtifactId }),
      spillBytes: plain.spillBytes,
      lossyBytes: plain.lossyBytes,
    });
  });
}
function terminalResult(
  record: DurableSubprocessRecord,
  finishedAt: string,
  forced?: DurableSubprocessResult["outcome"],
): DurableSubprocessResult {
  const outcome = record.stopIntent?.reason ?? forced ?? "exited";
  return {
    outcome,
    ...(record.observation?.exitCode === undefined
      ? {}
      : { exitCode: record.observation.exitCode }),
    ...(record.observation?.signal
      ? { signal: record.observation.signal }
      : {}),
    ...(record.backendBinding
      ? { startedAt: record.backendBinding.startedAt }
      : {}),
    finishedAt,
  };
}
function resultFromFailure(
  record: DurableSubprocessRecord,
): GenericProcessResult {
  if (!record.result)
    throw new SubprocessRuntimeError(
      "outcome_unknown",
      `Durable invocation ended in ${record.state} without a result.`,
    );
  return {
    logicalProcessId: record.logicalProcessId,
    ...record.result,
    output: record.output ?? [],
    cleanup: record.cleanup,
  };
}
function resultFromRecord(
  record: DurableSubprocessRecord,
): GenericProcessResult {
  if (!record.result)
    throw new SubprocessRuntimeError(
      "outcome_unknown",
      "Durable process result is unavailable.",
    );
  return {
    logicalProcessId: record.logicalProcessId,
    ...record.result,
    output: record.output ?? [],
    cleanup: record.cleanup,
  };
}
function requiredBinding(
  record: DurableSubprocessRecord,
): ProcessBackendBinding {
  if (!record.backendBinding)
    throw new SubprocessRuntimeError(
      "identity_mismatch",
      "Durable backend identity is missing.",
    );
  const requiredScope = record.requiredLifecycleScope;
  const lifecycle = record.backendBinding.lifecycle;
  if (
    !requiredScope ||
    record.backendBinding.attestationVersion !== 2 ||
    !lifecycle ||
    !lifecycleScopeSatisfies(lifecycle.scope, requiredScope) ||
    lifecycle.termination !== "enforced" ||
    lifecycle.emptiness !== "enforced"
  )
    throw new SubprocessRuntimeError(
      "backend_unavailable",
      "Durable lifecycle scope is unavailable or cannot be re-proven.",
    );
  return record.backendBinding;
}
function recoverableLaunchBlocker(error: unknown): {
  readonly launch: ReturnType<typeof parseProcessLaunchResult>;
  readonly detail: string;
} | undefined {
  if (typeof error !== "object" || error === null || nodeTypes.isProxy(error)) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(error);
  const code = descriptors.code;
  const launchResult = descriptors.launchResult;
  const message = descriptors.message;
  // A failed launch that names the exact identity it created (process_launch_failed_with_identity) is kept the same
  // way: bound, reconciled and verified, never closed as "nothing was launched".
  if (
    !code || !("value" in code) ||
    (code.value !== "native_process_launch_cleanup_blocked" && code.value !== "process_launch_failed_with_identity") ||
    !launchResult || !("value" in launchResult)
  ) return undefined;
  const launch = parseProcessLaunchResult(launchResult.value);
  const detail = message && "value" in message && typeof message.value === "string" && message.value.trim()
    ? message.value
    : "Native process launch cleanup is blocked.";
  return { launch, detail };
}
function findPreLaunchRejectionMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || nodeTypes.isProxy(error)) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(error);
  const code = descriptors.code;
  const message = descriptors.message;
  if (
    code && "value" in code &&
    (code.value === "windows_batch_unsafe_argument" || code.value === "windows_batch_argv_unverified") &&
    message && "value" in message && typeof message.value === "string" && message.value.trim()
  ) {
    return message.value;
  }
  return undefined;
}
function strictRecord(value: unknown, label: string): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  )
    throw new Error(`${label} is invalid.`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new Error(`${label} is invalid.`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string" || !("value" in descriptors[key]!))
      throw new Error(`${label} is invalid.`);
    result[key] = descriptors[key]!.value;
  }
  return result;
}
function assertKeys(
  object: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  const unknown = Object.keys(object).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Unknown ${label} field ${unknown}.`);
}
function snapshotStrings(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    throw new Error(`${label} is invalid.`);
  return Object.freeze([...value]) as unknown as string[];
}
function snapshotEnvironment(
  value: unknown,
): Readonly<Record<string, string | undefined>> {
  const o = strictRecord(value, "environment");
  const result = Object.create(null) as Record<string, string | undefined>;
  for (const [key, entry] of Object.entries(o)) {
    if (typeof entry !== "string" && entry !== undefined)
      throw new Error("Environment is invalid.");
    result[key] = entry as string | undefined;
  }
  return Object.freeze(result);
}
function snapshotChildEnvironment(
  value: unknown,
): Readonly<Record<string, string>> {
  const snapshot = snapshotEnvironment(value);
  for (const entry of Object.values(snapshot))
    if (entry === undefined) throw new Error("Child environment is invalid.");
  return snapshot as Readonly<Record<string, string>>;
}
function safeText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label} is invalid.`);
  return value;
}
function dateText(value: unknown, label: string): string {
  const text = safeText(value, label);
  if (Number.isNaN(Date.parse(text))) throw new Error(`${label} is invalid.`);
  return text;
}
function safeOwnerId(value: string): string {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(value))
    throw new Error("Output owner id is invalid.");
  return value;
}
function nonNegative(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    throw new Error(`${label} is invalid.`);
  return value as number;
}
function digestText(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error("Digest is invalid.");
  return value;
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((key) => o[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(o[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function runtimeWriterFromOwnedKernel(
  kernel: DurableProcessStoreKernel,
): DurableProcessRuntimeWriter {
  for (const key of Object.getOwnPropertySymbols(kernel)) {
    const value = Object.getOwnPropertyDescriptor(kernel, key)?.value as
      Partial<DurableProcessRuntimeWriter> | undefined;
    if (
      value &&
      typeof value.claim === "function" &&
      typeof value.apply === "function"
    )
      return value as DurableProcessRuntimeWriter;
  }
  throw new Error("Durable process kernel authority is invalid.");
}

/** The launcher's explicit offline owner recovery. No move, new attempt, or backend signal is part of this operation. */
export async function retireInterruptedWindowsObservation(input: {
  readonly stateDirectory: string;
  readonly runId: string;
  readonly invocationId: string;
  readonly sameInstallationConfirmed: true;
}): Promise<{ readonly bootStartedAt: string; readonly bootRecordId: number }> {
  if (process.platform !== "win32" || input.sameInstallationConfirmed !== true || !/^inv-[a-f0-9]{64}$/.test(input.invocationId)) {
    throw new Error("Windows reboot recovery requires the exact invocation and confirmation of the original Windows installation.");
  }
  const release = tryAcquireLock(input.stateDirectory, "lifetime");
  if (!release) throw new Error("instance_running: Stop this project's Runner before Windows reboot recovery.");
  let key: Buffer | undefined;
  try {
    const runDirectory = join(input.stateDirectory, "builds", runnerRunStateSegment(input.runId));
    const statePath = join(runDirectory, "subprocess-runtime.sqlite");
    const keyPath = join(runDirectory, "subprocess-runtime.key");
    const schedulerPath = join(runDirectory, "scheduler.sqlite");
    const evidencePath = join(runDirectory, "evidence.sqlite");
    const stateFileIdentity = async (file: string) => {
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile() || (await realpath(file)).toLowerCase() !== file.toLowerCase()) {
        throw new Error("Windows reboot recovery requires the original local Runner state files.");
      }
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    };
    const files = [statePath, keyPath, schedulerPath, evidencePath];
    const identities = await Promise.all(files.map(stateFileIdentity));
    const evidenceStore = new SqliteEvidenceStore(evidencePath, { readOnly: true });
    const artifacts = new ArtifactStore(join(input.stateDirectory, "artifacts"));
    let scheduler: SqliteSchedulerStore | undefined;
    let expectedSession: string;
    try {
      scheduler = new SqliteSchedulerStore(schedulerPath, { readOnly: true, evidenceStore, artifacts });
      const projection = rebuildSchedulerProjection(scheduler.readRun(input.runId));
      const taskId = projection.pauseReason?.taskId;
      const task = taskId ? projection.tasks[taskId] : undefined;
      if (projection.status !== "paused" || !taskId || !task ||
          projection.pauseReason?.reason !== `process_stop_unproven:${taskId}` ||
          !projection.pauseReason.detail?.includes(input.invocationId)) {
        throw new Error("Windows reboot recovery applies only to the exact process holding a paused Build attempt.");
      }
      expectedSession = `worker:${input.runId}:${taskId}:${task.attempt}`;
    } finally { scheduler?.close(); evidenceStore.close(); }
    key = await readFile(keyPath);
    if (key.byteLength !== 32) throw new Error("The Runner subprocess state key is invalid.");
    const readOnly = openSqliteDurableProcessKernel(statePath, key, { readOnly: true });
    let record: DurableSubprocessRecord | undefined;
    try { record = readOnly.store.readByInvocation(input.invocationId); }
    finally { readOnly.store.close(); }
    if (!record || record.runId !== input.runId || record.sessionId !== expectedSession) {
      throw new Error("The authenticated Windows Job record does not belong to the paused Build attempt.");
    }
    const { attestWindowsObservationReboot } = await import("./windows-reboot-recovery.js");
    const proof = await attestWindowsObservationReboot({ stateDirectory: input.stateDirectory, record, sameInstallationConfirmed: true });
    const currentIdentities = await Promise.all(files.map(stateFileIdentity));
    if (currentIdentities.some((identity, index) => identity !== identities[index])) {
      throw new Error("Runner state changed while the Windows reboot was being verified.");
    }
    const kernel = openSqliteDurableProcessKernel(statePath, key);
    try {
      // The durable writer revalidates the revision, fence, effect and boot chronology in one transaction.
      runtimeWriterFromOwnedKernel(kernel).apply({
        type: "retire_windows_observation_after_reboot",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        ownerId: `owner-${randomUUID()}`,
        fencingToken: record.fencingToken + 1,
        at: new Date().toISOString(),
        proof,
      });
    } finally { kernel.store.close(); }
    return { bootStartedAt: proof.bootStartedAt, bootRecordId: proof.bootRecordId };
  } finally {
    key?.fill(0);
    release();
  }
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
  }
  return value;
}

/** Native recovery grants bind the whole captured target, action and deadline. */
export function exceptionalRecoveryCallId(request: Omit<ExceptionalRecoveryRequest, "authorization" | "assertGrant" | "userApproved">): string {
  const fields = [request.invocationId, request.runId, request.logicalProcessId, request.taskId ?? null, request.sessionId ?? null,
    request.expectedRevision, request.ownerId, request.fencingToken, request.backendIdentityFingerprint, request.birthFingerprint,
    request.action, request.expiresAt];
  return "recovery:" + createHmac("sha256", RECOVERY_FINGERPRINT_KEY).update(JSON.stringify(fields)).digest("hex");
}
