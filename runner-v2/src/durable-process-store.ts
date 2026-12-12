import { createHash } from "node:crypto";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabaseLocation } from "./windows-path-limits.mjs";
import { types as nodeTypes } from "node:util";

import {
  assertDurableExecutionSafetyValue,
  parseExecutionLifecycleAttestation,
  parseExecutionSafetyCapabilities,
  parseProcessOutputDisposition,
  type ExecutionLifecycleAttestation,
  type ExecutionLifecycleScope,
  type ExecutionSafetyCapabilities,
  type ExecutionSafetyCapabilityName,
  type ProcessCleanupStatus,
  type ProcessEscalationAction,
  type ProcessOutputDisposition,
} from "./execution-safety-contracts.js";

export const DURABLE_SUBPROCESS_SCHEMA_VERSION = 2 as const;
export type DurableSubprocessState =
  | "prepared"
  | "launching"
  | "reused"
  | "running"
  | "stopping"
  | "exited"
  | "verifying_empty"
  | "cleaned"
  | "reboot_retired"
  | "launch_not_proven"
  | "orphaned"
  | "identity_mismatch"
  | "backend_unavailable"
  | "outcome_unknown"
  | "cleanup_blocked";
export interface DurableSubprocessHistoryEntry {
  readonly state: DurableSubprocessState;
  readonly at: string;
  readonly reason?: string;
}
export interface DurableEnvironmentAudit {
  readonly scrubDecisions?: readonly import("./child-environment.js").ChildEnvironmentDecision[];
  readonly inheritedNames: readonly string[];
  readonly removedNames: readonly string[];
  readonly explicitSafeNames: readonly string[];
  readonly grantedNames: readonly string[];
}
export interface DurableBackendBinding {
  readonly registryId: string;
  readonly backendId: string;
  readonly implementationGeneration: string;
  readonly implementationDigest: string;
  readonly attestationVersion: number;
  readonly attestationDigest: string;
  /** Exact semantic states reported by the selected backend attestation. */
  readonly capabilities?: ExecutionSafetyCapabilities;
  /** Lifecycle scope is governed by the nested backend attestation version. */
  readonly lifecycle?: ExecutionLifecycleAttestation;
  readonly opaqueIdentity: string;
  readonly birthFingerprint: {
    readonly observedAt: string;
    readonly discriminator: string;
  };
  readonly rootPid?: number;
  readonly startedAt: string;
}
export interface DurableStopIntent {
  readonly reason: "cancelled" | "timed_out";
  readonly requestedAt: string;
}
export interface DurableEscalationEntry {
  readonly action: ProcessEscalationAction;
  readonly requestedAt: string;
  readonly completedAt?: string;
  readonly outcome: "requested" | "running" | "exited" | "failed";
  readonly detail?: string;
}
export interface DurableChildObservation {
  readonly exitCode?: number;
  readonly signal?: string;
  readonly observedAt: string;
}
export interface DurableOutputPrepareFailure {
  readonly failedAt: string;
  readonly detail: string;
}
export type DurableProcessEffectFamily =
  | "output_reopen"
  | "backend_reconcile"
  | "backend_observe"
  | "backend_signal"
  | "output_finalize"
  | "backend_verify_empty"
  | "backend_release";
export interface DurablePendingEffect {
  readonly effectId: string;
  readonly family: DurableProcessEffectFamily;
  readonly phase: "started" | "completed";
  readonly resolution: "settle" | "commit";
  readonly ownerId: string;
  readonly fencingToken: number;
  readonly startedAt: string;
  readonly completedAt?: string;
}
export type DurableEmptyVerification =
  | { readonly empty: true; readonly proofArtifactId?: string }
  | { readonly empty: false; readonly detail: string };
export interface DurableSubprocessResult {
  readonly outcome:
    "exited" | "timed_out" | "cancelled" | "launch_failed" | "cleanup_failed";
  readonly exitCode?: number;
  readonly signal?: string;
  readonly startedAt?: string;
  readonly finishedAt: string;
}
export type DurableProcessMutationKind =
  | "prepared"
  | "renew_lease"
  | "takeover_lease"
  | "retire_windows_observation_after_reboot"
  | "orphan_unbound_launch"
  | "mark_launching"
  | "mark_output_prepared"
  | "record_environment"
  | "record_output_prepare_failure"
  | "bind_launch"
  | "adopt_backend"
  | "request_stop"
  | "start_escalation"
  | "finish_escalation"
  | "record_exit"
  | "resume_blocked_exit"
  | "begin_verify"
  | "complete"
  | "record_reuse"
  | "fail_launch"
  | "fail"
  | "settle_output_cleanup"
  | "record_output_reopen"
  | "record_reconciliation"
  | "record_empty_verification"
  | "begin_effect"
  | "settle_effect"
  | "complete_effect"
  | "record_exceptional_observation"
  | "resume_exceptional_exit";
export interface DurableProcessMutation {
  readonly kind: DurableProcessMutationKind;
  readonly revision: number;
  readonly ownerId: string;
  readonly fencingToken: number;
  readonly at: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface WindowsFullRebootProof {
  readonly originalBootStartedAt: string;
  readonly originalBootRecordId: number;
  readonly bootStartedAt: string;
  readonly bootRecordId: number;
  readonly bootTypeRecordId: number;
  readonly supervisorLogHash: string;
  readonly bindingFingerprint: string;
  readonly interruptedEffectId: string;
  readonly sameInstallationConfirmed: true;
}

export interface DurableSubprocessRecord {
  readonly schemaVersion: typeof DURABLE_SUBPROCESS_SCHEMA_VERSION;
  readonly revision: number;
  readonly logicalProcessId: string;
  readonly invocationId: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly requestFingerprint: string;
  readonly retryKey: string;
  readonly ownerId: string;
  readonly fencingToken: number;
  readonly leaseExpiresAt: string;
  readonly outputOwnerId: string;
  readonly outputPrepared: boolean;
  readonly state: DurableSubprocessState;
  readonly history: readonly DurableSubprocessHistoryEntry[];
  /** Missing only on legacy records created before lifecycle-scope versioning. */
  readonly requiredLifecycleScope?: ExecutionLifecycleScope;
  readonly requiredCapabilities: readonly ExecutionSafetyCapabilityName[];
  readonly environmentAudit: DurableEnvironmentAudit;
  readonly escalation: readonly DurableEscalationEntry[];
  readonly cleanup: ProcessCleanupStatus;
  readonly reused_from?: string;
  readonly backendBinding?: DurableBackendBinding;
  readonly stopIntent?: DurableStopIntent;
  readonly observation?: DurableChildObservation;
  readonly outputPrepareFailure?: DurableOutputPrepareFailure;
  readonly pendingEffects: readonly DurablePendingEffect[];
  readonly emptyVerification?: DurableEmptyVerification;
  readonly output?: readonly ProcessOutputDisposition[];
  readonly result?: DurableSubprocessResult;
  readonly mutations: readonly DurableProcessMutation[];
}
export type PreparedSubprocessRecord = DurableSubprocessRecord & {
  readonly state: "prepared";
  readonly revision: 0;
};
export type PreparedSubprocessClaim = Omit<
  PreparedSubprocessRecord,
  "fencingToken" | "mutations" | "pendingEffects" | "emptyVerification" | "requiredLifecycleScope"
> & { readonly requiredLifecycleScope: ExecutionLifecycleScope };
export interface DurableClaimResult {
  readonly record: DurableSubprocessRecord;
  readonly won: boolean;
}

export type DurableProcessCommand =
  | {
      readonly type: "begin_effect";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly family: DurableProcessEffectFamily;
      readonly resolution: "settle" | "commit";
    }
  | {
      readonly type: "settle_effect" | "complete_effect";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly leaseExpiresAt: string;
    }
  | {
      readonly type: "record_output_reopen";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
    }
  | {
      readonly type: "record_reconciliation";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly outcome: "running" | "exited" | "identity_mismatch" | "outcome_unknown";
      readonly exitCode?: number;
      readonly signal?: string;
    }
  | {
      readonly type: "record_empty_verification";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly verification: DurableEmptyVerification;
    }
  | {
      readonly type: "renew_lease";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly leaseExpiresAt: string;
    }
  | {
      readonly type: "takeover_lease";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly leaseExpiresAt: string;
    }
  | {
      readonly type: "retire_windows_observation_after_reboot";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly proof: WindowsFullRebootProof;
    }
  | {
      readonly type: "orphan_unbound_launch";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly detail: string;
    }
  | {
      readonly type: "mark_launching";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
    }
  | {
      readonly type: "mark_output_prepared";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
    }
  | {
      readonly type: "record_environment";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly environmentAudit: DurableEnvironmentAudit;
    }
  | {
      readonly type: "record_output_prepare_failure";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly detail: string;
    }
  | {
      readonly type: "bind_launch";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly binding: DurableBackendBinding;
    }
  | {
      readonly type: "adopt_backend";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly binding: DurableBackendBinding;
    }
  | {
      readonly type: "request_stop";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly reason: "cancelled" | "timed_out";
    }
  | {
      readonly type: "start_escalation";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly action: ProcessEscalationAction;
      readonly requestedAt: string;
    }
  | {
      readonly type: "finish_escalation";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly action: ProcessEscalationAction;
      readonly completedAt: string;
      readonly outcome: "running" | "exited" | "failed";
      readonly detail?: string;
      readonly effectId?: string;
    }
  | {
      readonly type: "record_exit";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly observation: DurableChildObservation;
      readonly effectId?: string;
    }
  | {
      readonly type: "resume_blocked_exit";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly observation: DurableChildObservation;
    }
  | {
      readonly type: "begin_verify";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly output: readonly ProcessOutputDisposition[];
      readonly effectId?: string;
    }
  | {
      readonly type: "complete";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly cleanup: ProcessCleanupStatus;
      readonly result: DurableSubprocessResult;
      readonly effectId?: string;
    }
  | { readonly type: "record_reuse"; readonly invocationId: string; readonly expectedRevision: number; readonly at: string; readonly reused_from: string }
  | {
      readonly type: "fail_launch";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly detail: string;
    }
  | {
      readonly type: "fail";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly state:
        | "orphaned"
        | "identity_mismatch"
        | "backend_unavailable"
        | "outcome_unknown"
        | "cleanup_blocked";
      readonly detail: string;
      readonly cleanup?: ProcessCleanupStatus;
      readonly result?: DurableSubprocessResult;
      readonly output?: readonly ProcessOutputDisposition[];
    }
  | {
      readonly type: "settle_output_cleanup";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
    }
  /**
   * Exceptional-recovery observation. Legal only from an exceptional terminal
   * state, only while the caller holds the lease fence, and only once the
   * caller has re-proved the live backend identity (`identityProof`) against
   * the recorded binding. It never changes lifecycle state and never certifies
   * cleanup.
   */
  | {
      readonly type: "record_exceptional_observation";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly identityProof: string;
      readonly outcome: "running" | "exited" | "identity_mismatch" | "outcome_unknown";
    }
  /**
   * Exceptional-recovery cleanup proof. Legal only from an exceptional terminal
   * state after a proven-empty backend verification under the same identity
   * proof. It records `verified_empty` cleanup without inventing an exit
   * observation, an output disposition or a synthetic terminal result.
   */
  | {
      readonly type: "resume_exceptional_exit";
      readonly invocationId: string;
      readonly expectedRevision: number;
      readonly at: string;
      readonly effectId: string;
      readonly identityProof: string;
      readonly observation: DurableChildObservation;
    };

type OwnedDurableProcessCommand = DurableProcessCommand & {
  readonly ownerId: string;
  readonly fencingToken: number;
};

export interface DurableProcessRuntimeWriter {
  claim(record: PreparedSubprocessClaim): DurableClaimResult;
  apply(command: OwnedDurableProcessCommand): DurableSubprocessRecord;
}
export interface CompactSettledRecordsOptions {
  /** Number of newest rows (by rowid) to leave untouched. Defaults to 100. */
  readonly keepRecentCount?: number;
  /** Minimum record_json byte length to consider for compaction. Defaults to 8192. */
  readonly minRecordBytes?: number;
  /** Maximum rows to compact in one call. Defaults to 1000. */
  readonly maxRows?: number;
  /** Exclusive lower rowid bound for paginated draining across large tables. Defaults to 0. */
  readonly afterRowId?: number;
  /** Reclaim freed SQLite pages via VACUUM when >= 1 row was compacted. Defaults to false. */
  readonly vacuum?: boolean;
  /** Run VACUUM if SQLite freelist bytes meet or exceed this threshold (even when compactedRows === 0). */
  readonly vacuumIfFreelistAtLeastBytes?: number;
}

export interface CompactSettledRecordsResult {
  readonly scannedRows: number;
  readonly compactedRows: number;
  readonly skippedInvalidOrUnsettled: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly bytesSaved: number;
  readonly vacuumed: boolean;
  readonly lastScannedRowId?: number;
  readonly hasMore?: boolean;
}

export interface DurableProcessObservabilitySummary {
  /** All unsettled or integrity-suspect row ids (must be fully inspected). */
  readonly unsettledIds: readonly string[];
  /** Most recent settled row ids up to recentSettledLimit, in rowid insertion order. */
  readonly recentSettledIds: readonly string[];
  /** Exact rowid-ordered (invocationId, revision) pairs for unsettledIds ∪ recentSettledIds. */
  readonly includedRows?: readonly { readonly invocationId: string; readonly revision: number }[];
  /** Total rows in the store. */
  readonly total: number;
  /** Summary of older settled rows omitted from recentSettledIds (already HMAC-verified). */
  readonly hiddenSettled: {
    readonly count: number;
    readonly incompleteOutputs: number;
    readonly lossyBytes: number;
    readonly latestIncomplete: readonly string[];
  };
}

export interface DurableProcessStore {
  readonly coordinationId: string;
  readByInvocation(invocationId: string): DurableSubprocessRecord | undefined;
  listRowIds(): string[];
  /** Cheap change detector for read-only observers: every record id with its current revision. */
  listRowRevisions?(): Array<{ invocationId: string; revision: number }>;
  /**
   * Startup scans: every row id except rows whose integrity-verified record is settled with no pending
   * effect. A row that fails integrity or JSON parsing stays listed, so the full read reports it.
   */
  listUnsettledRowIds?(): string[];
  /**
   * Teardown scans: every unsettled or corrupt row id alongside verified cleaned backend bindings,
   * avoiding full-store re-deserialization of already-verified settled rows on close.
   */
  listUnsettledAndCleanedBindings?(): {
    readonly unsettledIds: string[];
    readonly cleanedEntries: readonly {
      readonly invocationId: string;
      readonly revision: number;
      readonly binding: NonNullable<DurableSubprocessRecord["backendBinding"]>;
    }[];
  };
  /**
   * P2-2: Safely compacts bulky output tails on older, HMAC-verified, strictly settled
   * (`cleaned` + `verified_empty` + zero pending effects) rows while preserving schema v2
   * rollback compatibility, mutation-log derivation parity, cleanup proofs, and HMAC integrity.
   * Never touches active, unsettled, or corrupt/tampered rows.
   */
  compactSettledRecords?(options?: CompactSettledRecordsOptions): CompactSettledRecordsResult;
  /**
   * Bounded observability summary: returns all unsettled/unverified row ids, the most recent
   * settled row ids, and exact aggregate counts for omitted older settled rows using the
   * HMAC-verified settled cache without re-reading or re-parsing tens of thousands of settled rows.
   */
  summarizeForObservability?(recentSettledLimit: number): DurableProcessObservabilitySummary;
  close(): void;
}

/**
 * States startup reconciliation and residue capture never act on once no effect is pending. Fully
 * re-validating every such row made a restart re-derive a finished run's whole process history: 19k
 * cleaned rows (906 MB) took 49s per pass and the runner took 2.5 minutes to listen (tunnel run).
 */
export const SETTLED_SUBPROCESS_STATES: ReadonlySet<DurableSubprocessState> = new Set(["reused", "cleaned", "launch_not_proven", "reboot_retired"]);

interface SettledOutputSummary {
  readonly logicalProcessId: string;
  readonly incomplete: boolean;
  readonly lossyBytes: number;
  /** Matches `processIsSettled` in build-observability.ts: only cleaned rows with all required capabilities enforced may be omitted from the observability list. */
  readonly observabilityHideable: boolean;
}

type StrictSettledInfo =
  | {
      readonly settled: true;
      readonly cleanedBinding?: NonNullable<DurableSubprocessRecord["backendBinding"]>;
      readonly outputSummary?: SettledOutputSummary;
    }
  | { readonly settled: false };

function extractSettledOutputSummary(
  record: {
    readonly logicalProcessId?: unknown;
    readonly state?: unknown;
    readonly cleanup?: unknown;
    readonly requiredCapabilities?: unknown;
    readonly output?: unknown;
  },
  cleanedBinding?: NonNullable<DurableSubprocessRecord["backendBinding"]>,
): SettledOutputSummary | undefined {
  if (typeof record.logicalProcessId !== "string" || record.logicalProcessId.length === 0) {
    return undefined;
  }
  const cleanup = record.cleanup && typeof record.cleanup === "object"
    ? (record.cleanup as { readonly state?: unknown })
    : undefined;
  if (!Array.isArray(record.requiredCapabilities)) return undefined;
  const capabilitiesEnforced = record.requiredCapabilities.every(
    (capability) =>
      typeof capability === "string" &&
      cleanedBinding?.capabilities?.[capability as keyof typeof cleanedBinding.capabilities] === "enforced",
  );
  const observabilityHideable =
    record.state === "cleaned" &&
    (cleanup?.state === "verified_empty" || cleanup?.state === "not_required") &&
    capabilitiesEnforced;
  if (!Array.isArray(record.output) || record.output.length === 0) {
    return {
      logicalProcessId: record.logicalProcessId,
      incomplete: false,
      lossyBytes: 0,
      observabilityHideable,
    };
  }
  let incomplete = false;
  let lossyBytes = 0;
  for (const entry of record.output) {
    if (!entry || typeof entry !== "object") continue;
    const stream = entry as { readonly truncated?: unknown; readonly lossyBytes?: unknown };
    const streamLossy = typeof stream.lossyBytes === "number" && Number.isFinite(stream.lossyBytes) && stream.lossyBytes > 0
      ? stream.lossyBytes
      : 0;
    lossyBytes += streamLossy;
    if (stream.truncated === true || streamLossy > 0) incomplete = true;
  }
  return {
    logicalProcessId: record.logicalProcessId,
    incomplete,
    lossyBytes,
    observabilityHideable,
  };
}

function extractStrictSettled(record: {
  readonly logicalProcessId?: unknown;
  readonly state?: unknown;
  readonly pendingEffect?: unknown;
  readonly pendingEffects?: unknown;
  readonly backendBinding?: unknown;
  readonly cleanup?: unknown;
  readonly requiredCapabilities?: unknown;
  readonly output?: unknown;
}): StrictSettledInfo {
  if (!SETTLED_SUBPROCESS_STATES.has(record.state as DurableSubprocessState)) return { settled: false };
  if (record.pendingEffect !== undefined) return { settled: false };
  if (!Array.isArray(record.pendingEffects) || record.pendingEffects.length > 0) return { settled: false };
  const cleanup = record.cleanup && typeof record.cleanup === "object"
    ? (record.cleanup as { readonly state?: unknown })
    : undefined;
  const noLaunch =
    record.backendBinding === undefined &&
    (record.state === "reused" || record.state === "launch_not_proven") &&
    cleanup?.state === "not_required";
  if (noLaunch) {
    const outputSummary = extractSettledOutputSummary(record);
    return { settled: true, ...(outputSummary ? { outputSummary } : {}) };
  }
  // This is process absence proven across a full reboot, never a host-release or output receipt.
  if (record.state === "reboot_retired") return { settled: cleanup?.state === "verified_empty" };
  const isCleaned = record.state === "cleaned" && cleanup?.state === "verified_empty";
  if (!isCleaned || record.backendBinding === undefined) return { settled: false };
  try {
    const cleanedBinding = parseBinding(record.backendBinding);
    const outputSummary = extractSettledOutputSummary(record, cleanedBinding);
    return {
      settled: true,
      cleanedBinding,
      ...(outputSummary ? { outputSummary } : {}),
    };
  } catch {
    return { settled: false };
  }
}
export interface DurableProcessStoreKernel {
  readonly store: DurableProcessStore;
}

export interface SemanticRequestFingerprintInput {
  readonly intent: unknown;
  readonly ambientEnvironment: unknown;
  readonly explicitEnvironment?: unknown;
  readonly credentialGrantId?: string;
  readonly grantId: string;
  readonly grantBindingDigest: string;
  readonly deadline?: string;
  readonly signalPresent: boolean;
  readonly signalInitiallyAborted: boolean;
}
export function semanticRequestFingerprint(
  key: Uint8Array,
  input: SemanticRequestFingerprintInput,
): string {
  return hmac(snapshotKey(key), canonicalJson(input));
}

const RUNTIME_WRITER = Symbol("runtime-writer");

abstract class AuthorityStore implements DurableProcessStore {
  abstract readonly coordinationId: string;
  constructor(protected readonly integrityKey: Uint8Array) {
    this.integrityKey = snapshotKey(integrityKey);
  }
  runtimeWriter(): DurableProcessRuntimeWriter {
    return Object.freeze({
      claim: (record: PreparedSubprocessClaim) => this.claim(record),
      apply: (command: OwnedDurableProcessCommand) => this.apply(command),
    });
  }
  protected abstract claim(record: PreparedSubprocessClaim): DurableClaimResult;
  protected abstract apply(
    command: OwnedDurableProcessCommand,
  ): DurableSubprocessRecord;
  abstract readByInvocation(
    invocationId: string,
  ): DurableSubprocessRecord | undefined;
  abstract listRowIds(): string[];
  abstract listRowRevisions(): Array<{ invocationId: string; revision: number }>;
  abstract listUnsettledRowIds(): string[];
  abstract listUnsettledAndCleanedBindings(): {
    readonly unsettledIds: string[];
    readonly cleanedEntries: readonly {
      readonly invocationId: string;
      readonly revision: number;
      readonly binding: NonNullable<DurableSubprocessRecord["backendBinding"]>;
    }[];
  };
  compactSettledRecords?(
    options?: CompactSettledRecordsOptions,
  ): CompactSettledRecordsResult;
  abstract summarizeForObservability(
    recentSettledLimit: number,
  ): DurableProcessObservabilitySummary;
  abstract close(): void;
}

class InMemoryDurableProcessStore extends AuthorityStore {
  readonly coordinationId = `memory-${randomUUID()}`;
  private readonly records = new Map<string, DurableSubprocessRecord>();
  constructor(key: Uint8Array, initial: readonly unknown[] = []) {
    super(key);
    for (const value of initial) {
      const record = parseDurableSubprocessRecord(value);
      this.records.set(record.invocationId, record);
    }
  }
  protected claim(record: PreparedSubprocessClaim): DurableClaimResult {
    const parsed = initializePreparedRecord(record);
    const existing = this.records.get(parsed.invocationId);
    if (existing) {
      const claim = claimRetry(existing, parsed);
      if (claim.won) this.records.set(parsed.invocationId, claim.record);
      return claim;
    }
    this.records.set(parsed.invocationId, parsed);
    return Object.freeze({ record: cloneRecord(parsed), won: true });
  }
  protected apply(
    command: OwnedDurableProcessCommand,
  ): DurableSubprocessRecord {
    const current = requiredRecord(
      this.records.get(command.invocationId),
      command.invocationId,
    );
    const next = applyCommand(current, command);
    this.records.set(command.invocationId, next);
    return cloneRecord(next);
  }
  readByInvocation(id: string): DurableSubprocessRecord | undefined {
    const value = this.records.get(id);
    return value ? cloneRecord(value) : undefined;
  }
  listRowIds(): string[] {
    return [...this.records.keys()].sort();
  }
  listRowRevisions(): Array<{ invocationId: string; revision: number }> {
    return [...this.records.values()]
      .map((record) => ({ invocationId: record.invocationId, revision: record.revision }));
  }
  listUnsettledRowIds(): string[] {
    return this.listRowIds().filter((id) => !extractStrictSettled(this.records.get(id)!).settled);
  }
  listUnsettledAndCleanedBindings() {
    const unsettledIds: string[] = [];
    const cleanedEntries: Array<{
      readonly invocationId: string;
      readonly revision: number;
      readonly binding: NonNullable<DurableSubprocessRecord["backendBinding"]>;
    }> = [];
    for (const id of this.listRowIds()) {
      const record = this.records.get(id)!;
      const settled = extractStrictSettled(record);
      if (!settled.settled) {
        unsettledIds.push(id);
      } else if (settled.cleanedBinding) {
        cleanedEntries.push({
          invocationId: record.invocationId,
          revision: record.revision,
          binding: structuredClone(settled.cleanedBinding),
        });
      }
    }
    return { unsettledIds, cleanedEntries };
  }
  summarizeForObservability(
    recentSettledLimit: number,
  ): DurableProcessObservabilitySummary {
    const limit = Number.isFinite(recentSettledLimit)
      ? Math.max(0, Math.floor(recentSettledLimit))
      : 20;
    const unsettledIds: string[] = [];
    const settledEntries: Array<{
      readonly invocationId: string;
      readonly outputSummary?: SettledOutputSummary;
    }> = [];
    for (const record of this.records.values()) {
      const settled = extractStrictSettled(record);
      if (!settled.settled || !settled.outputSummary?.observabilityHideable) {
        unsettledIds.push(record.invocationId);
      } else {
        settledEntries.push({
          invocationId: record.invocationId,
          outputSummary: settled.outputSummary,
        });
      }
    }
    const splitAt = Math.max(0, settledEntries.length - limit);
    const hidden = settledEntries.slice(0, splitAt);
    const recentSettledIds = settledEntries.slice(splitAt).map((entry) => entry.invocationId);
    const includedSet = new Set<string>([...unsettledIds, ...recentSettledIds]);
    const includedRows: Array<{ readonly invocationId: string; readonly revision: number }> = [];
    for (const record of this.records.values()) {
      if (includedSet.has(record.invocationId)) {
        includedRows.push({ invocationId: record.invocationId, revision: record.revision });
      }
    }
    let incompleteOutputs = 0;
    let lossyBytes = 0;
    const latestIncomplete: string[] = [];
    for (const entry of hidden) {
      if (entry.outputSummary?.incomplete) {
        incompleteOutputs += 1;
        lossyBytes += entry.outputSummary.lossyBytes;
        latestIncomplete.push(entry.outputSummary.logicalProcessId);
      }
    }
    return {
      unsettledIds,
      recentSettledIds,
      includedRows,
      total: this.records.size,
      hiddenSettled: {
        count: hidden.length,
        incompleteOutputs,
        lossyBytes,
        latestIncomplete: latestIncomplete.slice(-3),
      },
    };
  }
  close(): void {}
}

interface ProcessRow {
  rowid?: number;
  invocation_id: string;
  revision: number;
  record_json: string;
  integrity?: string | null;
}
interface ProcessMetaRow {
  invocation_id: string;
  revision: number;
  integrity?: string | null;
}
interface VerifiedSettledEntry {
  readonly revision: number;
  readonly integrity: string;
  readonly cleanedBinding?: NonNullable<DurableSubprocessRecord["backendBinding"]>;
  readonly outputSummary?: SettledOutputSummary;
}
class SqliteDurableProcessStore extends AuthorityStore {
  readonly coordinationId: string;
  private readonly database: DatabaseSync;
  private readonly readOnly: boolean;
  /**
   * Per-open-instance cache of HMAC-verified terminal settled rows keyed by invocation_id.
   * Always starts empty on store open so startup scans verify full HMAC integrity from SQLite;
   * subsequent scans check SQLite PRAGMA data_version (invalidating the cache on any external
   * connection commit, including in-place record_json tampering) and read only the covering
   * metadata index (invocation_id, revision, integrity), re-verifying any new, unsettled, or
   * modified row from record_json.
   */
  private readonly verifiedSettled = new Map<string, VerifiedSettledEntry>();
  private verifiedDataVersion: number | undefined;
  constructor(
    path: string,
    key: Uint8Array,
    options: { readonly readOnly?: boolean } = {},
  ) {
    const readOnly = options.readOnly ?? false;
    super(key);
    this.coordinationId = `sqlite-${resolve(path).toLowerCase()}`;
    this.readOnly = readOnly;
    if (!readOnly) mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(sqliteDatabaseLocation(path), { readOnly });
    this.database.exec("PRAGMA busy_timeout = 5000");
    if (!readOnly) {
      try {
        this.migrateSchema();
      } catch (error) {
        this.database.close();
        throw error;
      }
    }
  }
  protected claim(record: PreparedSubprocessClaim): DurableClaimResult {
    this.assertWritable();
    const parsed = initializePreparedRecord(record);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.readByInvocation(parsed.invocationId);
      if (existing) {
        const claim = claimRetry(existing, parsed);
        if (claim.won) {
          const json = JSON.stringify(claim.record);
          this.database
            .prepare(
              "UPDATE durable_processes SET revision=?, record_json=?, integrity=? WHERE invocation_id=? AND revision=?",
            )
            .run(
              claim.record.revision,
              json,
              this.sign(claim.record.invocationId, claim.record.revision, json),
              claim.record.invocationId,
              existing.revision,
            );
        }
        this.database.exec("COMMIT");
        if (claim.won) this.verifiedSettled.delete(claim.record.invocationId);
        return claim;
      }
      const json = JSON.stringify(parsed);
      this.database
        .prepare(
          "INSERT INTO durable_processes (invocation_id, revision, record_json, integrity) VALUES (?, ?, ?, ?)",
        )
        .run(
          parsed.invocationId,
          parsed.revision,
          json,
          this.sign(parsed.invocationId, parsed.revision, json),
        );
      this.database.exec("COMMIT");
      this.verifiedSettled.delete(parsed.invocationId);
      return Object.freeze({ record: cloneRecord(parsed), won: true });
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
  protected apply(
    command: OwnedDurableProcessCommand,
  ): DurableSubprocessRecord {
    this.assertWritable();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.readByInvocation(command.invocationId);
      if (!current)
        throw new Error(`Unknown process invocation ${command.invocationId}.`);
      const next = applyCommand(current, command);
      const json = JSON.stringify(next);
      const integrity = this.sign(next.invocationId, next.revision, json);
      const result = this.database
        .prepare(
          "UPDATE durable_processes SET revision = ?, record_json = ?, integrity = ? WHERE invocation_id = ? AND revision = ?",
        )
        .run(
          next.revision,
          json,
          integrity,
          next.invocationId,
          current.revision,
        );
      if (result.changes !== 1)
        throw new Error(
          `Process revision conflict for ${command.invocationId}.`,
        );
      this.database.exec("COMMIT");
      const settled = extractStrictSettled(next);
      if (settled.settled) {
        this.verifiedSettled.set(next.invocationId, {
          revision: next.revision,
          integrity,
          ...(settled.cleanedBinding ? { cleanedBinding: structuredClone(settled.cleanedBinding) } : {}),
          ...(settled.outputSummary ? { outputSummary: settled.outputSummary } : {}),
        });
      } else {
        this.verifiedSettled.delete(next.invocationId);
      }
      return cloneRecord(next);
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
  readByInvocation(id: string): DurableSubprocessRecord | undefined {
    const row = this.database
      .prepare("SELECT * FROM durable_processes WHERE invocation_id = ?")
      .get(id) as ProcessRow | undefined;
    if (!row) return undefined;
    try {
      const expected = this.sign(
        row.invocation_id,
        row.revision,
        row.record_json,
      );
      if (!safeEqual(expected, row.integrity))
        throw new Error("integrity mismatch");
      return parseDurableSubprocessRecord(JSON.parse(row.record_json));
    } catch (error) {
      throw new Error(`Stored durable process record ${id} is corrupt.`, {
        cause: error,
      });
    }
  }
  listRowIds(): string[] {
    return (
      this.database
        .prepare(
          "SELECT invocation_id FROM durable_processes ORDER BY invocation_id",
        )
        .all() as unknown as Array<{ invocation_id: string }>
    ).map((row) => row.invocation_id);
  }
  listRowRevisions(): Array<{ invocationId: string; revision: number }> {
    return (
      this.database
        .prepare(
          // Insertion order: observability lists the latest settled processes.
          "SELECT invocation_id, revision FROM durable_processes ORDER BY rowid",
        )
        .all() as unknown as Array<{ invocation_id: string; revision: number }>
    ).map((row) => ({ invocationId: row.invocation_id, revision: Number(row.revision) }));
  }
  listUnsettledRowIds(): string[] {
    return this.scanSettledState(false).unsettledIds;
  }
  listUnsettledAndCleanedBindings() {
    return this.scanSettledState(true);
  }
  summarizeForObservability(
    recentSettledLimit: number,
  ): DurableProcessObservabilitySummary {
    const limit = Number.isFinite(recentSettledLimit)
      ? Math.max(0, Math.floor(recentSettledLimit))
      : 20;
    const { unsettledIds: scanUnsettled } = this.scanSettledState(false);
    const unsettledSet = new Set(scanUnsettled);
    const ordered = this.listRowRevisions();
    const unsettledIds: string[] = [];
    const settledEntries: Array<{
      readonly invocationId: string;
      readonly outputSummary?: SettledOutputSummary;
    }> = [];
    for (const row of ordered) {
      const cached = this.verifiedSettled.get(row.invocationId);
      if (
        unsettledSet.has(row.invocationId) ||
        !cached ||
        cached.revision !== row.revision ||
        !cached.outputSummary?.observabilityHideable
      ) {
        unsettledIds.push(row.invocationId);
      } else {
        settledEntries.push({
          invocationId: row.invocationId,
          outputSummary: cached.outputSummary,
        });
      }
    }
    const splitAt = Math.max(0, settledEntries.length - limit);
    const hidden = settledEntries.slice(0, splitAt);
    const recentSettledIds = settledEntries.slice(splitAt).map((entry) => entry.invocationId);
    const includedSet = new Set<string>([...unsettledIds, ...recentSettledIds]);
    const includedRows = ordered.filter((row) => includedSet.has(row.invocationId));
    let incompleteOutputs = 0;
    let lossyBytes = 0;
    const latestIncomplete: string[] = [];
    for (const entry of hidden) {
      if (entry.outputSummary?.incomplete) {
        incompleteOutputs += 1;
        lossyBytes += entry.outputSummary.lossyBytes;
        latestIncomplete.push(entry.outputSummary.logicalProcessId);
      }
    }
    return {
      unsettledIds,
      recentSettledIds,
      includedRows,
      total: ordered.length,
      hiddenSettled: {
        count: hidden.length,
        incompleteOutputs,
        lossyBytes,
        latestIncomplete: latestIncomplete.slice(-3),
      },
    };
  }
  private scanSettledState(collectCleanedBindings: boolean): {
    readonly unsettledIds: string[];
    readonly cleanedEntries: readonly {
      readonly invocationId: string;
      readonly revision: number;
      readonly binding: NonNullable<DurableSubprocessRecord["backendBinding"]>;
    }[];
  } {
    const unsettledIds: string[] = [];
    const cleanedEntries: Array<{
      readonly invocationId: string;
      readonly revision: number;
      readonly binding: NonNullable<DurableSubprocessRecord["backendBinding"]>;
    }> = [];
    const verifyRow = (row: ProcessRow): void => {
      let settled: StrictSettledInfo = { settled: false };
      try {
        if (typeof row.integrity === "string" && safeEqual(this.sign(row.invocation_id, row.revision, row.record_json), row.integrity)) {
          const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
          if (parsed.invocationId === row.invocation_id && parsed.revision === row.revision) {
            settled = extractStrictSettled(parsed);
          }
        }
      } catch {}
      if (settled.settled && typeof row.integrity === "string") {
        this.verifiedSettled.set(row.invocation_id, {
          revision: row.revision,
          integrity: row.integrity,
          ...(settled.cleanedBinding ? { cleanedBinding: structuredClone(settled.cleanedBinding) } : {}),
          ...(settled.outputSummary ? { outputSummary: settled.outputSummary } : {}),
        });
        if (collectCleanedBindings && settled.cleanedBinding) {
          cleanedEntries.push({
            invocationId: row.invocation_id,
            revision: row.revision,
            binding: structuredClone(settled.cleanedBinding),
          });
        }
      } else {
        this.verifiedSettled.delete(row.invocation_id);
        unsettledIds.push(row.invocation_id);
      }
    };
    this.database.exec("BEGIN DEFERRED");
    try {
      // Acquire a consistent MVCC read snapshot before reading PRAGMA data_version so the version
      // check and row scan observe the exact same snapshot. Any commit by another SQLite connection
      // (including in-place record_json tampering) increments data_version and forces a full re-scan.
      this.database.prepare("SELECT 1 FROM durable_processes LIMIT 1").get();
      const versionRow = this.database.prepare("PRAGMA data_version").get() as { readonly data_version?: number } | undefined;
      const currentDataVersion = Number(versionRow?.data_version ?? -1);
      const externalChange = this.verifiedDataVersion === undefined || currentDataVersion !== this.verifiedDataVersion;
      if (externalChange) {
        this.verifiedSettled.clear();
      }
      // Cold startup scan or external-write invalidation: stream all rows once to verify full HMAC
      // integrity without holding the whole table in memory (1.6 GB for large runs) and seed cache.
      if (externalChange || this.verifiedSettled.size === 0) {
        const rows = this.database
          .prepare("SELECT * FROM durable_processes ORDER BY invocation_id")
          .iterate() as Iterable<ProcessRow>;
        for (const row of rows) verifyRow(row);
        this.verifiedDataVersion = currentDataVersion;
        this.database.exec("COMMIT");
        return { unsettledIds, cleanedEntries };
      }
      // Warm single-connection scan: read only the covering metadata index (invocation_id, revision,
      // integrity) and re-read + HMAC-verify record_json only for new, unsettled, or changed rows.
      const metaRows = this.database
        .prepare("SELECT invocation_id, revision, integrity FROM durable_processes ORDER BY invocation_id")
        .iterate() as Iterable<ProcessMetaRow>;
      let readRecordStmt: ReturnType<DatabaseSync["prepare"]> | undefined;
      let seenCount = 0;
      for (const meta of metaRows) {
        seenCount += 1;
        const cached = this.verifiedSettled.get(meta.invocation_id);
        if (cached && cached.revision === meta.revision && cached.integrity === meta.integrity) {
          if (collectCleanedBindings && cached.cleanedBinding) {
            cleanedEntries.push({
              invocationId: meta.invocation_id,
              revision: meta.revision,
              binding: structuredClone(cached.cleanedBinding),
            });
          }
          continue;
        }
        readRecordStmt ??= this.database.prepare(
          "SELECT invocation_id, revision, record_json, integrity FROM durable_processes WHERE invocation_id = ?",
        );
        const full = readRecordStmt.get(meta.invocation_id) as ProcessRow | undefined;
        if (!full) {
          this.verifiedSettled.delete(meta.invocation_id);
          continue;
        }
        verifyRow(full);
      }
      // Prune any cache entry whose row disappeared from SQLite (rare, e.g. manual cleanup).
      if (this.verifiedSettled.size > seenCount) {
        const present = new Set(this.listRowIds());
        for (const id of [...this.verifiedSettled.keys()]) {
          if (!present.has(id)) this.verifiedSettled.delete(id);
        }
      }
      this.verifiedDataVersion = currentDataVersion;
      this.database.exec("COMMIT");
      return { unsettledIds, cleanedEntries };
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
  compactSettledRecords(
    options: CompactSettledRecordsOptions = {},
  ): CompactSettledRecordsResult {
    this.assertWritable();
    const keepRecentCount =
      typeof options.keepRecentCount === "number" && Number.isFinite(options.keepRecentCount)
        ? Math.max(0, Math.floor(options.keepRecentCount))
        : 100;
    const minRecordBytes =
      typeof options.minRecordBytes === "number" && Number.isFinite(options.minRecordBytes)
        ? Math.max(0, Math.floor(options.minRecordBytes))
        : 8_192;
    const maxRows =
      typeof options.maxRows === "number" && Number.isFinite(options.maxRows)
        ? Math.max(1, Math.floor(options.maxRows))
        : 1_000;
    const afterRowId =
      typeof options.afterRowId === "number" && Number.isFinite(options.afterRowId)
        ? Math.max(0, Math.floor(options.afterRowId))
        : 0;
    let scannedRows = 0;
    let compactedRows = 0;
    let skippedInvalidOrUnsettled = 0;
    let bytesBefore = 0;
    let bytesAfter = 0;
    let lastScannedRowId: number | undefined;
    let hasMore = false;
    const committedCacheUpdates: Array<{
      readonly invocationId: string;
      readonly entry: VerifiedSettledEntry;
    }> = [];

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const cutoffRow = keepRecentCount > 0
        ? (this.database
            .prepare(
              "SELECT rowid FROM durable_processes ORDER BY rowid DESC LIMIT 1 OFFSET ?",
            )
            .get(keepRecentCount) as { readonly rowid?: number } | undefined)
        : undefined;
      const maxEligibleRowId = keepRecentCount > 0 ? cutoffRow?.rowid : undefined;
      if (keepRecentCount > 0 && maxEligibleRowId === undefined) {
        this.database.exec("COMMIT");
        return {
          scannedRows: 0,
          compactedRows: 0,
          skippedInvalidOrUnsettled: 0,
          bytesBefore: 0,
          bytesAfter: 0,
          bytesSaved: 0,
          vacuumed: false,
          hasMore: false,
        };
      }

      const candidates = (
        maxEligibleRowId !== undefined
          ? this.database
              .prepare(
                "SELECT rowid, invocation_id, revision, record_json, integrity FROM durable_processes WHERE rowid > ? AND rowid <= ? AND length(record_json) >= ? ORDER BY rowid ASC LIMIT ?",
              )
              .all(afterRowId, maxEligibleRowId, minRecordBytes, maxRows)
          : this.database
              .prepare(
                "SELECT rowid, invocation_id, revision, record_json, integrity FROM durable_processes WHERE rowid > ? AND length(record_json) >= ? ORDER BY rowid ASC LIMIT ?",
              )
              .all(afterRowId, minRecordBytes, maxRows)
      ) as unknown as ProcessRow[];
      hasMore = candidates.length === maxRows;

      const updateStmt = this.database.prepare(
        "UPDATE durable_processes SET record_json = ?, integrity = ? WHERE invocation_id = ? AND revision = ? AND integrity = ?",
      );

      for (const row of candidates) {
        scannedRows += 1;
        if (typeof row.rowid === "number") lastScannedRowId = row.rowid;
        // 1. Fail-closed HMAC verification BEFORE touching anything — never mask tampering.
        if (
          typeof row.integrity !== "string" ||
          !safeEqual(this.sign(row.invocation_id, row.revision, row.record_json), row.integrity)
        ) {
          skippedInvalidOrUnsettled += 1;
          continue;
        }
        let parsed: DurableSubprocessRecord;
        try {
          parsed = parseDurableSubprocessRecord(JSON.parse(row.record_json));
          if (parsed.invocationId !== row.invocation_id || parsed.revision !== row.revision) {
            skippedInvalidOrUnsettled += 1;
            continue;
          }
        } catch {
          skippedInvalidOrUnsettled += 1;
          continue;
        }
        // 2. Strictly settled cleaned + verified_empty rows only.
        const settled = extractStrictSettled(parsed);
        if (
          !settled.settled ||
          parsed.state !== "cleaned" ||
          parsed.cleanup.state !== "verified_empty" ||
          parsed.pendingEffects.length > 0 ||
          !parsed.output ||
          parsed.output.length === 0
        ) {
          skippedInvalidOrUnsettled += 1;
          continue;
        }

        // 3. Strip bulky output tails inside output-bearing mutations (begin_verify / fail) and re-derive the exact v2 record.
        let anyChanged = false;
        const compactedMutations = parsed.mutations.map((mutation) => {
          if (
            (mutation.kind !== "begin_verify" && mutation.kind !== "fail") ||
            !Array.isArray(mutation.data.output)
          ) {
            return mutation;
          }
          let mutationChanged = false;
          const nextOutput = (mutation.data.output as readonly ProcessOutputDisposition[]).map((entry) => {
            if (entry.tail.length === 0 && entry.tailBytesBase64 === undefined && entry.tailByteLength === undefined) {
              return entry;
            }
            mutationChanged = true;
            anyChanged = true;
            const {
              tailBytesBase64: _dropB64,
              tailByteLength: _dropLen,
              ...rest
            } = entry;
            return {
              ...rest,
              tail: "",
              truncated: entry.totalBytes > 0,
            };
          });
          return mutationChanged
            ? { ...mutation, data: { ...mutation.data, output: nextOutput } }
            : mutation;
        });
        if (!anyChanged) continue;

        const compacted = parseDurableSubprocessRecord(deriveRecord(compactedMutations));
        const nextJson = canonicalJson(compacted);
        if (nextJson.length >= row.record_json.length) continue;

        const nextIntegrity = this.sign(compacted.invocationId, compacted.revision, nextJson);
        const res = updateStmt.run(
          nextJson,
          nextIntegrity,
          row.invocation_id,
          row.revision,
          row.integrity,
        );
        if (res.changes !== 1) continue;

        compactedRows += 1;
        bytesBefore += row.record_json.length;
        bytesAfter += nextJson.length;
        const compactedSettled = extractStrictSettled(compacted);
        if (settled.cleanedBinding) {
          committedCacheUpdates.push({
            invocationId: compacted.invocationId,
            entry: {
              revision: compacted.revision,
              integrity: nextIntegrity,
              cleanedBinding: structuredClone(settled.cleanedBinding),
              ...(compactedSettled.settled && compactedSettled.outputSummary
                ? { outputSummary: compactedSettled.outputSummary }
                : {}),
            },
          });
        }
      }
      if (!hasMore) {
        if (maxEligibleRowId !== undefined && maxEligibleRowId > afterRowId) {
          lastScannedRowId = Math.max(lastScannedRowId ?? 0, maxEligibleRowId);
        } else if (maxEligibleRowId === undefined) {
          const maxRow = this.database
            .prepare("SELECT MAX(rowid) AS rowid FROM durable_processes")
            .get() as { readonly rowid?: number | null } | undefined;
          if (typeof maxRow?.rowid === "number" && maxRow.rowid > afterRowId) {
            lastScannedRowId = Math.max(lastScannedRowId ?? 0, maxRow.rowid);
          }
        }
      }
      this.database.exec("COMMIT");
      for (const update of committedCacheUpdates) {
        this.verifiedSettled.set(update.invocationId, update.entry);
      }
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {}
      throw error;
    }

    let vacuumed = false;
    let shouldVacuum = options.vacuum === true && compactedRows > 0;
    if (
      !shouldVacuum &&
      typeof options.vacuumIfFreelistAtLeastBytes === "number" &&
      Number.isFinite(options.vacuumIfFreelistAtLeastBytes) &&
      options.vacuumIfFreelistAtLeastBytes > 0
    ) {
      const freelistRow = this.database.prepare("PRAGMA freelist_count").get() as
        | { readonly freelist_count?: number }
        | undefined;
      const pageSizeRow = this.database.prepare("PRAGMA page_size").get() as
        | { readonly page_size?: number }
        | undefined;
      const freelistBytes =
        Number(freelistRow?.freelist_count ?? 0) * Number(pageSizeRow?.page_size ?? 4096);
      if (freelistBytes >= options.vacuumIfFreelistAtLeastBytes) {
        shouldVacuum = true;
      }
    }
    if (shouldVacuum) {
      this.database.exec("VACUUM");
      vacuumed = true;
    }

    return {
      scannedRows,
      compactedRows,
      skippedInvalidOrUnsettled,
      bytesBefore,
      bytesAfter,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter),
      vacuumed,
      ...(lastScannedRowId !== undefined ? { lastScannedRowId } : {}),
      hasMore,
    };
  }
  close(): void {
    this.verifiedSettled.clear();
    this.verifiedDataVersion = undefined;
    this.database.close();
  }
  private assertWritable(): void {
    if (this.readOnly) throw new Error("Durable process store is read-only.");
  }
  private sign(id: string, revision: number, json: string): string {
    return hmac(this.integrityKey, `${id}\0${revision}\0${json}`);
  }
  private migrateSchema(): void {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let began = false;
      try {
        this.database.exec("PRAGMA journal_mode = WAL");
        this.database.exec("BEGIN IMMEDIATE");
        began = true;
        this.database.exec(
          "CREATE TABLE IF NOT EXISTS durable_processes (invocation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record_json TEXT NOT NULL, integrity TEXT NOT NULL)",
        );
        const columns = new Set(
          (
            this.database
              .prepare("PRAGMA table_info(durable_processes)")
              .all() as unknown as Array<{ name: string }>
          ).map(({ name }) => name),
        );
        if (!columns.has("revision"))
          this.database.exec(
            "ALTER TABLE durable_processes ADD COLUMN revision INTEGER",
          );
        if (!columns.has("integrity"))
          this.database.exec(
            "ALTER TABLE durable_processes ADD COLUMN integrity TEXT",
          );
        this.database.exec(
          "CREATE INDEX IF NOT EXISTS durable_processes_meta_idx ON durable_processes (invocation_id, revision, integrity)",
        );
        this.database.exec("COMMIT");
        return;
      } catch (error) {
        if (began) {
          try {
            this.database.exec("ROLLBACK");
          } catch {}
        }
        if (!isSqliteBusy(error) || attempt === 7) throw error;
        synchronousBackoff(25 * (attempt + 1));
      }
    }
  }
}

function kernelFor(store: AuthorityStore): DurableProcessStoreKernel {
  const publicStore = Object.freeze({
    coordinationId: store.coordinationId,
    readByInvocation: store.readByInvocation.bind(store),
    listRowIds: store.listRowIds.bind(store),
    listRowRevisions: store.listRowRevisions.bind(store),
    listUnsettledRowIds: store.listUnsettledRowIds.bind(store),
    listUnsettledAndCleanedBindings: store.listUnsettledAndCleanedBindings.bind(store),
    summarizeForObservability: store.summarizeForObservability.bind(store),
    ...(store.compactSettledRecords
      ? { compactSettledRecords: store.compactSettledRecords.bind(store) }
      : {}),
    close: store.close.bind(store),
  });
  const kernel = { store: publicStore };
  Object.defineProperty(kernel, RUNTIME_WRITER, {
    value: store.runtimeWriter(),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(kernel);
}

/**
 * Drains settled subprocess compaction in bounded rowid-paginated batches and optionally runs
 * a single VACUUM when freed SQLite pages exceed `vacuumIfFreelistAtLeastBytes`.
 */
export function drainCompactSettledRecords(
  store: Pick<DurableProcessStore, "compactSettledRecords">,
  options: {
    readonly keepRecentCount?: number;
    readonly minRecordBytes?: number;
    readonly batchRows?: number;
    readonly maxBatches?: number;
    readonly vacuumIfFreelistAtLeastBytes?: number;
  } = {},
): CompactSettledRecordsResult {
  if (!store.compactSettledRecords) {
    return {
      scannedRows: 0,
      compactedRows: 0,
      skippedInvalidOrUnsettled: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      bytesSaved: 0,
      vacuumed: false,
      hasMore: false,
    };
  }
  const keepRecentCount = options.keepRecentCount ?? 100;
  const minRecordBytes = options.minRecordBytes ?? 24_576;
  const batchRows = options.batchRows ?? 500;
  const maxBatches = options.maxBatches ?? 200;
  let afterRowId = 0;
  let scannedRows = 0;
  let compactedRows = 0;
  let skippedInvalidOrUnsettled = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let lastScannedRowId: number | undefined;
  let hasMore = false;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const step = store.compactSettledRecords({
      keepRecentCount,
      minRecordBytes,
      maxRows: batchRows,
      afterRowId,
      vacuum: false,
    });
    scannedRows += step.scannedRows;
    compactedRows += step.compactedRows;
    skippedInvalidOrUnsettled += step.skippedInvalidOrUnsettled;
    bytesBefore += step.bytesBefore;
    bytesAfter += step.bytesAfter;
    if (step.lastScannedRowId !== undefined) lastScannedRowId = step.lastScannedRowId;
    hasMore = step.hasMore === true && step.lastScannedRowId !== undefined && step.lastScannedRowId > afterRowId;
    if (!hasMore) break;
    afterRowId = step.lastScannedRowId!;
  }
  let vacuumed = false;
  const vacuumThreshold = options.vacuumIfFreelistAtLeastBytes;
  if (typeof vacuumThreshold === "number" && Number.isFinite(vacuumThreshold) && vacuumThreshold > 0) {
    const vacuumPass = store.compactSettledRecords({
      keepRecentCount: 0,
      minRecordBytes,
      maxRows: 1,
      afterRowId: Number.MAX_SAFE_INTEGER,
      vacuum: false,
      vacuumIfFreelistAtLeastBytes: vacuumThreshold,
    });
    vacuumed = vacuumPass.vacuumed;
  }
  return {
    scannedRows,
    compactedRows,
    skippedInvalidOrUnsettled,
    bytesBefore,
    bytesAfter,
    bytesSaved: Math.max(0, bytesBefore - bytesAfter),
    vacuumed,
    ...(lastScannedRowId !== undefined ? { lastScannedRowId } : {}),
    hasMore,
  };
}
export function createInMemoryDurableProcessKernel(
  key: Uint8Array,
  initial: readonly unknown[] = [],
): DurableProcessStoreKernel {
  return kernelFor(new InMemoryDurableProcessStore(key, initial));
}
export function openSqliteDurableProcessKernel(
  path: string,
  key: Uint8Array,
  options: { readonly readOnly?: boolean } = {},
): DurableProcessStoreKernel {
  return kernelFor(new SqliteDurableProcessStore(path, key, options));
}

const STATES = new Set<DurableSubprocessState>([
  "prepared",
  "launching",
  "reused",
  "running",
  "stopping",
  "exited",
  "verifying_empty",
  "cleaned",
  "reboot_retired",
  "launch_not_proven",
  "orphaned",
  "identity_mismatch",
  "backend_unavailable",
  "outcome_unknown",
  "cleanup_blocked",
]);
const EFFECT_FAMILIES = new Set<DurableProcessEffectFamily>([
  "output_reopen",
  "backend_reconcile",
  "backend_observe",
  "backend_signal",
  "output_finalize",
  "backend_verify_empty",
  "backend_release",
]);
const EFFECT_CONSUMERS: Readonly<
  Record<DurableProcessEffectFamily, readonly DurableProcessMutationKind[]>
> = Object.freeze({
  output_reopen: Object.freeze(["record_output_reopen"] as const),
  backend_reconcile: Object.freeze([
    "record_reconciliation",
    "record_exceptional_observation",
    "resume_exceptional_exit",
  ] as const),
  backend_observe: Object.freeze(["record_exit"] as const),
  backend_signal: Object.freeze([
    "finish_escalation",
    "record_exceptional_observation",
  ] as const),
  output_finalize: Object.freeze(["begin_verify"] as const),
  backend_verify_empty: Object.freeze([
    "record_empty_verification",
  ] as const),
  backend_release: Object.freeze(["complete"] as const),
});

/** Terminal classifications that ordinary lifecycle commands may never leave. */
const EXCEPTIONAL_STATES: ReadonlySet<DurableSubprocessState> = new Set([
  "orphaned",
  "identity_mismatch",
  "backend_unavailable",
  "outcome_unknown",
]);

/** Exceptional states that were completely frozen before Task 11. */
const FROZEN_EXCEPTIONAL_STATES: ReadonlySet<DurableSubprocessState> = new Set([
  "orphaned",
  "identity_mismatch",
  "outcome_unknown",
]);

/**
 * The closed set of commands an exceptional-recovery caller may apply. Every
 * other lifecycle command stays illegal from these states, so no routine path
 * gains new authority. `backend_unavailable` keeps its pre-existing ordinary
 * transitions in addition to these.
 */
const EXCEPTIONAL_RECOVERY_COMMANDS: ReadonlySet<DurableProcessMutationKind> =
  new Set([
    "begin_effect",
    "settle_effect",
    "complete_effect",
    "renew_lease",
    "takeover_lease",
    "adopt_backend",
    "record_exceptional_observation",
    "resume_exceptional_exit",
  ]);

/**
 * History reasons an exceptional state may repeat with. Reasons are derived
 * from the mutation log (never stored independently), so this cannot be forged
 * by a hand-written record.
 */
const EXCEPTIONAL_SELF_HISTORY_REASONS: ReadonlySet<string> = new Set([
  "effect_backend_reconcile_started",
  "effect_backend_reconcile_completed",
  "effect_backend_reconcile_settled",
  "effect_backend_signal_started",
  "effect_backend_signal_completed",
  "effect_backend_signal_settled",
  "effect_backend_verify_empty_started",
  "effect_backend_verify_empty_completed",
  "effect_backend_verify_empty_settled",
  "lease_renewed",
  "lease_takeover",
  "exceptional_recovery_observed_running",
  "exceptional_recovery_observed_exited",
  "exceptional_recovery_observed_identity_mismatch",
  "exceptional_recovery_observed_outcome_unknown",
  "backend_restart_adopted",
]);
const LEGAL_HISTORY: Readonly<
  Record<DurableSubprocessState, readonly DurableSubprocessState[]>
> = {
  prepared: ["prepared", "launching", "launch_not_proven", "cleanup_blocked"],
  launching: [
    "cleanup_blocked",
    "reused",
    "launching",
    "running",
    "stopping",
    "launch_not_proven",
    "orphaned",
    "identity_mismatch",
    "backend_unavailable",
    "outcome_unknown",
  ],
  running: [
    "running",
    "reboot_retired",
    "stopping",
    "exited",
    "identity_mismatch",
    "backend_unavailable",
    "outcome_unknown",
    "cleanup_blocked",
  ],
  stopping: [
    "stopping",
    "exited",
    "identity_mismatch",
    "backend_unavailable",
    "outcome_unknown",
  ],
  exited: [
    "exited",
    "verifying_empty",
    "cleanup_blocked",
    "backend_unavailable",
    "outcome_unknown",
  ],
  verifying_empty: [
    "verifying_empty",
    "cleaned",
    "cleanup_blocked",
    "backend_unavailable",
    "outcome_unknown",
  ],
  backend_unavailable: [
    "exited",
    "stopping",
    "identity_mismatch",
    "outcome_unknown",
    "backend_unavailable",
  ],
  reused: [],
  cleaned: [],
  reboot_retired: [],
  launch_not_proven: [],
  orphaned: [],
  identity_mismatch: [],
  outcome_unknown: [],
  cleanup_blocked: ["cleanup_blocked", "exited", "launch_not_proven"],
};
const BASE_KEYS = [
  "schemaVersion",
  "revision",
  "logicalProcessId",
  "invocationId",
  "runId",
  "taskId",
  "sessionId",
  "requestFingerprint",
  "retryKey",
  "ownerId",
  "fencingToken",
  "leaseExpiresAt",
  "outputOwnerId",
  "outputPrepared",
  "state",
  "history",
  "requiredLifecycleScope",
  "requiredCapabilities",
  "environmentAudit",
  "escalation",
  "cleanup",
  "pendingEffect",
  "pendingEffects",
  "emptyVerification",
  "mutations",
];
const OPTIONAL_BY_STATE: Record<DurableSubprocessState, readonly string[]> = {
  prepared: ["stopIntent", "outputPrepareFailure"],
  launching: ["stopIntent"],
  reused: ["reused_from"],
  running: ["backendBinding"],
  stopping: ["backendBinding", "stopIntent"],
  exited: ["backendBinding", "stopIntent", "observation"],
  verifying_empty: [
    "backendBinding",
    "stopIntent",
    "observation",
    "output",
    "emptyVerification",
  ],
  cleaned: ["backendBinding", "stopIntent", "observation", "output", "result"],
  reboot_retired: ["backendBinding"],
  launch_not_proven: ["result"],
  orphaned: ["stopIntent"],
  identity_mismatch: ["backendBinding", "stopIntent"],
  backend_unavailable: [
    "backendBinding",
    "stopIntent",
    "observation",
    "output",
  ],
  outcome_unknown: ["backendBinding", "stopIntent", "observation", "output"],
  cleanup_blocked: [
    "backendBinding",
    "stopIntent",
    "observation",
    "outputPrepareFailure",
    "output",
    "result",
    "emptyVerification",
  ],
};

export function parseDurableSubprocessRecord(
  value: unknown,
): DurableSubprocessRecord {
  const object = strictRecord(value, "durable process record");
  const record = parseRecordShape(object);
  const derived = deriveRecord(record.mutations);
  if (canonicalJson(record) !== canonicalJson(derived))
    throw new Error(
      "Durable process projection does not match its mutation log.",
    );
  assertStateInvariants(record);
  assertDurableProcessValue(record);
  return deepFreeze(structuredClone(record));
}

function parseRecordShape(
  object: Record<string, unknown>,
): DurableSubprocessRecord {
  const state = requiredEnum(object.state, STATES, "state");
  assertKeys(
    object,
    new Set([...BASE_KEYS, ...OPTIONAL_BY_STATE[state]]),
    "durable process record",
  );
  if (object.pendingEffect !== undefined && object.pendingEffects !== undefined)
    throw new Error("Durable process record has conflicting effect journals.");
  const pendingEffects =
    object.pendingEffects === undefined
      ? object.pendingEffect === undefined
        ? []
        : [parsePendingEffect(object.pendingEffect)]
      : parsePendingEffects(object.pendingEffects);
  const record: DurableSubprocessRecord = {
    schemaVersion: requiredInteger(
      object.schemaVersion,
      "schemaVersion",
      2,
      2,
    ) as 2,
    revision: requiredInteger(object.revision, "revision", 0),
    logicalProcessId: text(object.logicalProcessId, "logicalProcessId"),
    invocationId: text(object.invocationId, "invocationId"),
    runId: text(object.runId, "runId"),
    ...optionalText(object, "taskId"),
    ...optionalText(object, "sessionId"),
    requestFingerprint: digest(object.requestFingerprint, "requestFingerprint"),
    retryKey: digest(object.retryKey, "retryKey"),
    ownerId: safeId(object.ownerId, "ownerId"),
    fencingToken: requiredInteger(object.fencingToken, "fencingToken", 1),
    leaseExpiresAt: dateText(object.leaseExpiresAt, "leaseExpiresAt"),
    outputOwnerId: safeId(object.outputOwnerId, "outputOwnerId"),
    outputPrepared: requiredBoolean(object.outputPrepared, "outputPrepared"),
    state,
    history: parseHistory(object.history, state),
    ...(object.requiredLifecycleScope === undefined ? {} : { requiredLifecycleScope: parseLifecycleScope(object.requiredLifecycleScope) }),
    requiredCapabilities: parseCapabilities(object.requiredCapabilities),
    environmentAudit: parseAudit(object.environmentAudit),
    escalation: parseEscalation(object.escalation),
    cleanup: parseCleanup(object.cleanup),
    ...optionalText(object, "reused_from"),
    ...(object.backendBinding === undefined
      ? {}
      : { backendBinding: parseBinding(object.backendBinding) }),
    ...(object.stopIntent === undefined
      ? {}
      : { stopIntent: parseStop(object.stopIntent) }),
    ...(object.observation === undefined
      ? {}
      : { observation: parseObservation(object.observation) }),
    ...(object.outputPrepareFailure === undefined
      ? {}
      : {
          outputPrepareFailure: parseOutputPrepareFailure(
            object.outputPrepareFailure,
          ),
        }),
    pendingEffects,
    ...(object.emptyVerification === undefined
      ? {}
      : { emptyVerification: parseEmptyVerification(object.emptyVerification) }),
    ...(object.output === undefined
      ? {}
      : { output: parseOutput(object.output) }),
    ...(object.result === undefined
      ? {}
      : { result: parseResult(object.result) }),
    mutations: parseMutations(object.mutations),
  };
  return record;
}

function initializePreparedRecord(
  value: PreparedSubprocessClaim,
): PreparedSubprocessRecord {
  const o = strictRecord(value, "prepared process claim");
  const allowed = new Set([
    "schemaVersion",
    "revision",
    "logicalProcessId",
    "invocationId",
    "runId",
    "taskId",
    "sessionId",
    "requestFingerprint",
    "retryKey",
    "ownerId",
    "leaseExpiresAt",
    "outputOwnerId",
    "outputPrepared",
    "state",
    "history",
    "requiredLifecycleScope",
    "requiredCapabilities",
    "environmentAudit",
    "escalation",
    "cleanup",
  ]);
  assertKeys(o, allowed, "prepared process claim");
  const history = parseHistory(o.history, "prepared");
  const audit = parseAudit(o.environmentAudit);
  const escalation = parseEscalation(o.escalation);
  const cleanup = parseCleanup(o.cleanup);
  if (
    o.schemaVersion !== 2 ||
    o.revision !== 0 ||
    o.state !== "prepared" ||
    o.outputPrepared !== false ||
    history.length !== 1 ||
    history[0]?.state !== "prepared" ||
    history[0]?.reason !== undefined ||
    escalation.length !== 0 ||
    cleanup.state !== "pending" ||
    Object.values(audit).some((names) => names.length !== 0)
  )
    throw new Error("Prepared process claim is invalid.");
  const mutation = parseMutation({
    kind: "prepared",
    revision: 0,
    ownerId: safeId(o.ownerId, "ownerId"),
    fencingToken: 1,
    at: dateText(history[0].at, "prepared at"),
    data: {
      logicalProcessId: text(o.logicalProcessId, "logicalProcessId"),
      invocationId: text(o.invocationId, "invocationId"),
      runId: text(o.runId, "runId"),
      ...(o.taskId === undefined ? {} : { taskId: text(o.taskId, "taskId") }),
      ...(o.sessionId === undefined
        ? {}
        : { sessionId: text(o.sessionId, "sessionId") }),
      requestFingerprint: digest(o.requestFingerprint, "requestFingerprint"),
      retryKey: digest(o.retryKey, "retryKey"),
      leaseExpiresAt: dateText(o.leaseExpiresAt, "leaseExpiresAt"),
      outputOwnerId: safeId(o.outputOwnerId, "outputOwnerId"),
      requiredLifecycleScope: parseLifecycleScope(o.requiredLifecycleScope),
      requiredCapabilities: parseCapabilities(o.requiredCapabilities),
    },
  });
  const derived = deriveRecord([mutation]) as PreparedSubprocessRecord;
  const supplied = canonicalJson(o);
  const expectedObject = structuredClone(derived) as unknown as Record<
    string,
    unknown
  >;
  delete expectedObject.fencingToken;
  delete expectedObject.mutations;
  delete expectedObject.pendingEffects;
  delete expectedObject.emptyVerification;
  if (supplied !== canonicalJson(expectedObject))
    throw new Error("Prepared process claim does not match its mutation.");
  assertStateInvariants(derived);
  assertDurableProcessValue(derived);
  return deepFreeze(structuredClone(derived));
}

function parseMutations(value: unknown): DurableProcessMutation[] {
  if (!Array.isArray(value) || value.length < 1)
    throw new Error("Durable process mutation log is invalid.");
  return value.map(parseMutation);
}

function parseMutation(value: unknown): DurableProcessMutation {
  const o = strictRecord(value, "process mutation");
  assertExactKeys(
    o,
    ["kind", "revision", "ownerId", "fencingToken", "at", "data"],
    [],
    "process mutation",
  );
  const kind = requiredEnum(
    o.kind,
    new Set<DurableProcessMutationKind>([
      "prepared",
      "renew_lease",
      "takeover_lease",
      "retire_windows_observation_after_reboot",
      "orphan_unbound_launch",
      "mark_launching",
      "mark_output_prepared",
      "record_environment",
      "record_output_prepare_failure",
      "bind_launch",
      "adopt_backend",
      "request_stop",
      "start_escalation",
      "finish_escalation",
      "record_exit",
      "resume_blocked_exit",
      "begin_verify",
      "complete",
      "record_reuse",
      "fail_launch",
      "fail",
      "settle_output_cleanup",
      "record_output_reopen",
      "record_reconciliation",
      "record_empty_verification",
      "begin_effect",
      "settle_effect",
      "complete_effect",
      "record_exceptional_observation",
      "resume_exceptional_exit",
    ]),
    "mutation kind",
  );
  const data = strictRecord(o.data, "mutation data");
  const keysByKind: Record<
    DurableProcessMutationKind,
    { required: readonly string[]; optional?: readonly string[] }
  > = {
    prepared: {
      required: [
        "logicalProcessId",
        "invocationId",
        "runId",
        "requestFingerprint",
        "retryKey",
        "leaseExpiresAt",
        "outputOwnerId",
        "requiredCapabilities",
      ],
      optional: ["taskId", "sessionId", "requiredLifecycleScope"],
    },
    renew_lease: { required: ["leaseExpiresAt"] },
    takeover_lease: { required: ["leaseExpiresAt"] },
    retire_windows_observation_after_reboot: { required: ["proof"] },
    orphan_unbound_launch: { required: ["detail"] },
    mark_launching: { required: [] },
    mark_output_prepared: { required: [] },
    record_environment: { required: ["environmentAudit"] },
    record_output_prepare_failure: { required: ["detail"] },
    bind_launch: { required: ["binding"] },
    adopt_backend: { required: ["binding"] },
    request_stop: { required: ["reason"] },
    start_escalation: { required: ["action"] },
    finish_escalation: {
      required: ["action", "outcome"],
      optional: ["detail", "effectId"],
    },
    record_exit: { required: ["observation"], optional: ["effectId"] },
    resume_blocked_exit: { required: ["observation"] },
    begin_verify: { required: ["output"], optional: ["effectId"] },
    complete: { required: ["cleanup", "result"], optional: ["effectId"] },
    record_reuse: { required: ["reused_from"] },
    fail_launch: { required: ["detail"] },
    fail: {
      required: ["state", "detail"],
      optional: ["cleanup", "result", "output"],
    },
    settle_output_cleanup: { required: [] },
    record_output_reopen: { required: ["effectId"] },
    record_reconciliation: {
      required: ["effectId", "outcome"],
      optional: ["exitCode", "signal"],
    },
    record_empty_verification: {
      required: ["effectId", "verification"],
    },
    begin_effect: {
      required: ["effectId", "family", "resolution"],
    },
    settle_effect: { required: ["effectId", "leaseExpiresAt"] },
    complete_effect: { required: ["effectId", "leaseExpiresAt"] },
    record_exceptional_observation: {
      required: ["effectId", "identityProof", "outcome"],
    },
    resume_exceptional_exit: {
      required: ["effectId", "identityProof", "observation"],
    },
  };
  const shape = keysByKind[kind];
  assertExactKeys(
    data,
    shape.required,
    shape.optional ?? [],
    `${kind} mutation data`,
  );
  return deepFreeze({
    kind,
    revision: requiredInteger(o.revision, "mutation revision", 0),
    ownerId: safeId(o.ownerId, "mutation ownerId"),
    fencingToken: requiredInteger(o.fencingToken, "mutation fencingToken", 1),
    at: dateText(o.at, "mutation at"),
    data: deepFreeze(structuredClone(data)),
  });
}

function deriveRecord(
  mutations: readonly DurableProcessMutation[],
): DurableSubprocessRecord {
  const first = mutations[0];
  if (
    !first ||
    first.kind !== "prepared" ||
    first.revision !== 0 ||
    first.fencingToken !== 1
  )
    throw new Error("Durable process mutation origin is invalid.");
  const initial = first.data;
  let record: DurableSubprocessRecord = {
    schemaVersion: 2,
    revision: 0,
    logicalProcessId: text(initial.logicalProcessId, "logicalProcessId"),
    invocationId: text(initial.invocationId, "invocationId"),
    runId: text(initial.runId, "runId"),
    ...optionalText(initial, "taskId"),
    ...optionalText(initial, "sessionId"),
    requestFingerprint: digest(
      initial.requestFingerprint,
      "requestFingerprint",
    ),
    retryKey: digest(initial.retryKey, "retryKey"),
    ownerId: first.ownerId,
    fencingToken: first.fencingToken,
    leaseExpiresAt: dateText(initial.leaseExpiresAt, "leaseExpiresAt"),
    outputOwnerId: safeId(initial.outputOwnerId, "outputOwnerId"),
    outputPrepared: false,
    state: "prepared",
    history: [{ state: "prepared", at: first.at }],
    ...(initial.requiredLifecycleScope === undefined ? {} : { requiredLifecycleScope: parseLifecycleScope(initial.requiredLifecycleScope) }),
    requiredCapabilities: parseCapabilities(initial.requiredCapabilities),
    environmentAudit: {
      inheritedNames: [],
      removedNames: [],
      explicitSafeNames: [],
      grantedNames: [],
    },
    escalation: [],
    cleanup: { state: "pending" },
    pendingEffects: [],
    mutations: [first],
  };
  for (let index = 1; index < mutations.length; index += 1) {
    const mutation = mutations[index]!;
    if (mutation.revision !== record.revision + 1)
      throw new Error("Durable process mutation sequence is invalid.");
    if (mutation.kind === "takeover_lease") {
      if (
        record.pendingEffects.length > 0 ||
        Date.parse(record.leaseExpiresAt) > Date.parse(mutation.at) ||
        mutation.fencingToken !== record.fencingToken + 1
      )
        throw new Error("Durable process lease takeover is invalid.");
    } else if (mutation.kind === "retire_windows_observation_after_reboot") {
      if (mutation.fencingToken !== record.fencingToken + 1 || mutation.ownerId === record.ownerId)
        throw new Error("Windows reboot retirement requires a new exact fence.");
    } else if (mutation.kind === "orphan_unbound_launch") {
      if (
        record.state !== "launching" ||
        record.backendBinding ||
        Date.parse(record.leaseExpiresAt) > Date.parse(mutation.at) ||
        mutation.ownerId !== record.ownerId ||
        mutation.fencingToken !== record.fencingToken + 1
      )
        throw new Error("Durable unbound launch classification is invalid.");
    } else if (
      mutation.ownerId !== record.ownerId ||
      mutation.fencingToken !== record.fencingToken
    ) {
      throw new Error("Durable process mutation fence is invalid.");
    }
    assertEffectMutationAllowed(record, mutation.kind);
    record = reduceMutation(record, mutation);
    assertStateInvariants(record);
  }
  return record;
}

function reduceMutation(
  current: DurableSubprocessRecord,
  mutation: DurableProcessMutation,
): DurableSubprocessRecord {
  const data = mutation.data;
  const consumed = consumeEffectForMutation(current, mutation);
  const base = {
    ...consumed,
    revision: mutation.revision,
    mutations: [...current.mutations, mutation],
  };
  switch (mutation.kind) {
    case "prepared":
      throw new Error("Prepared mutation may appear only once.");
    case "begin_effect":
      if (
        current.pendingEffects.some(
          ({ effectId }) => effectId === safeId(data.effectId, "effectId"),
        )
      )
        throw new Error("A durable process effect ID is already unresolved.");
      return historyOnly(
        {
          ...base,
          pendingEffects: [
            ...current.pendingEffects,
            {
              effectId: safeId(data.effectId, "effectId"),
              family: requiredEnum(
                data.family,
                EFFECT_FAMILIES,
                "effect family",
              ),
              phase: "started",
              resolution: requiredEnum(
                data.resolution,
                new Set<"settle" | "commit">(["settle", "commit"]),
                "effect resolution",
              ),
              ownerId: mutation.ownerId,
              fencingToken: mutation.fencingToken,
              startedAt: mutation.at,
            },
          ],
        },
        mutation.at,
        `effect_${requiredEnum(data.family, EFFECT_FAMILIES, "effect family")}_started`,
      );
    case "settle_effect": {
      const effect = requiredPendingEffect(current, data.effectId, "started");
      return historyOnly(
        {
          ...current,
          revision: mutation.revision,
          mutations: [...current.mutations, mutation],
          leaseExpiresAt: dateText(data.leaseExpiresAt, "leaseExpiresAt"),
          pendingEffects: current.pendingEffects.filter(
            ({ effectId }) => effectId !== effect.effectId,
          ),
        },
        mutation.at,
        `effect_${effect.family}_settled`,
      );
    }
    case "complete_effect": {
      const effect = requiredPendingEffect(current, data.effectId, "started");
      if (effect.resolution !== "commit")
        throw new Error("A settled effect cannot await a durable commit.");
      return historyOnly(
        {
          ...base,
          leaseExpiresAt: dateText(data.leaseExpiresAt, "leaseExpiresAt"),
          pendingEffects: current.pendingEffects.map((candidate) =>
            candidate.effectId === effect.effectId
              ? { ...effect, phase: "completed" as const, completedAt: mutation.at }
              : candidate,
          ),
        },
        mutation.at,
        `effect_${effect.family}_completed`,
      );
    }
    case "renew_lease":
      return historyOnly(
        {
          ...base,
          leaseExpiresAt: dateText(data.leaseExpiresAt, "leaseExpiresAt"),
        },
        mutation.at,
        "lease_renewed",
      );
    case "takeover_lease":
      return historyOnly(
        {
          ...base,
          ownerId: mutation.ownerId,
          fencingToken: mutation.fencingToken,
          leaseExpiresAt: dateText(data.leaseExpiresAt, "leaseExpiresAt"),
        },
        mutation.at,
        "lease_takeover",
      );
    case "retire_windows_observation_after_reboot": {
      const proof = parseWindowsFullRebootProof(data.proof);
      assertInterruptedWindowsObservation(current, proof, mutation.at);
      return moveDerived({
        ...base,
        ownerId: mutation.ownerId,
        fencingToken: mutation.fencingToken,
        leaseExpiresAt: mutation.at,
        pendingEffects: [],
        cleanup: { state: "verified_empty", verifiedAt: mutation.at },
      }, "reboot_retired", mutation.at, "windows_full_reboot_interrupted_observation");
    }
    case "orphan_unbound_launch":
      requireState(current, ["launching"]);
      if (
        current.backendBinding ||
        Date.parse(current.leaseExpiresAt) > Date.parse(mutation.at)
      )
        throw new Error("Unbound launch is not eligible for classification.");
      return moveDerived(
        { ...base, fencingToken: mutation.fencingToken },
        "orphaned",
        mutation.at,
        text(data.detail, "detail"),
      );
    case "mark_output_prepared":
      requireState(current, ["prepared"]);
      {
        const { outputPrepareFailure: _failure, ...withoutFailure } = base;
        return historyOnly(
          { ...withoutFailure, outputPrepared: true },
          mutation.at,
          "output_prepared",
        );
      }
    case "record_environment":
      requireState(current, ["prepared"]);
      if (!current.outputPrepared)
        throw new Error("Output ownership is not prepared.");
      return historyOnly(
        { ...base, environmentAudit: parseAudit(data.environmentAudit) },
        mutation.at,
        "environment_prepared",
      );
    case "record_output_prepare_failure":
      requireState(current, ["prepared"]);
      return historyOnly(
        {
          ...base,
          outputPrepareFailure: {
            failedAt: mutation.at,
            detail: text(data.detail, "detail"),
          },
          leaseExpiresAt: mutation.at,
        },
        mutation.at,
        "output_prepare_failed",
      );
    case "mark_launching":
      requireState(current, ["prepared"]);
      if (!current.outputPrepared)
        throw new Error("Output ownership is not prepared.");
      return moveDerived(base, "launching", mutation.at);
    case "bind_launch": {
      requireState(current, ["launching"]);
      const binding = parseBinding(data.binding);
      return moveDerived(
        { ...base, backendBinding: binding },
        current.stopIntent ? "stopping" : "running",
        mutation.at,
      );
    }
    case "adopt_backend": {
      requireState(current, ["orphaned", "identity_mismatch", "outcome_unknown",
        "running",
        "stopping",
        "exited",
        "verifying_empty",
        "backend_unavailable",
        "cleanup_blocked",
      ]);
      const binding = parseBinding(data.binding);
      if (
        !current.backendBinding ||
        current.backendBinding.opaqueIdentity !== binding.opaqueIdentity ||
        current.backendBinding.birthFingerprint.discriminator !==
          binding.birthFingerprint.discriminator
      )
        throw new Error("Backend adoption cannot change process identity.");
      if (binding.implementationDigest !== current.backendBinding?.implementationDigest) throw new Error("Backend adoption cannot change implementation.");
      return historyOnly(
        { ...base, backendBinding: binding },
        mutation.at,
        "backend_restart_adopted",
      );
    }
    case "request_stop": {
      requireState(current, [
        "prepared",
        "launching",
        "running",
        "stopping",
        "backend_unavailable",
        "cleanup_blocked",
      ]);
      const reason = requiredEnum(
        data.reason,
        new Set<"cancelled" | "timed_out">(["cancelled", "timed_out"]),
        "stop reason",
      );
      const stopIntent = current.stopIntent ?? {
        reason,
        requestedAt: mutation.at,
      };
      const state =
        current.state === "running" || current.state === "backend_unavailable"
          ? "stopping"
          : current.state;
      return historyOnly(
        {
          ...base,
          stopIntent,
          state,
          ...(current.state === "cleanup_blocked" && current.result
            ? { result: { ...current.result, outcome: stopIntent.reason } }
            : {}),
        },
        mutation.at,
        stopIntent.reason,
      );
    }
    case "start_escalation": {
      requireState(current, ["stopping", "cleanup_blocked"]);
      if (current.escalation.some((entry) => entry.outcome === "requested"))
        throw new Error("An escalation effect is already pending.");
      const action = requiredEnum(
        data.action,
        new Set<ProcessEscalationAction>([
          "interrupt",
          "terminate",
          "force_terminate",
        ]),
        "action",
      );
      return historyOnly(
        {
          ...base,
          escalation: [
            ...current.escalation,
            { action, requestedAt: mutation.at, outcome: "requested" },
          ],
        },
        mutation.at,
        `${action}_requested`,
      );
    }
    case "finish_escalation": {
      if (current.state === "exited") {
        if (data.effectId === undefined)
          throw new Error(
            "Exited escalation completion requires its exact signal effect.",
          );
      } else requireState(current, ["stopping", "cleanup_blocked"]);
      const action = requiredEnum(
        data.action,
        new Set<ProcessEscalationAction>([
          "interrupt",
          "terminate",
          "force_terminate",
        ]),
        "action",
      );
      const outcome = requiredEnum(
        data.outcome,
        new Set<"running" | "exited" | "failed">([
          "running",
          "exited",
          "failed",
        ]),
        "outcome",
      );
      const pending = current.escalation.at(-1);
      if (
        !pending ||
        pending.outcome !== "requested" ||
        pending.action !== action
      )
        throw new Error(
          "Escalation completion has no matching durable request.",
        );
      const durableOutcome = current.state === "exited" ? "exited" : outcome;
      const completed: DurableEscalationEntry = {
        ...pending,
        completedAt: mutation.at,
        outcome: durableOutcome,
        ...optionalText(data, "detail"),
      };
      return historyOnly(
        {
          ...base,
          escalation: [...current.escalation.slice(0, -1), completed],
        },
        mutation.at,
        `${action}_${durableOutcome}`,
      );
    }
    case "record_exit":
      requireState(current, ["running", "stopping", "backend_unavailable"]);
      return moveDerived(
        { ...base, observation: parseObservation(data.observation) },
        "exited",
        mutation.at,
      );
    case "resume_blocked_exit": {
      requireState(current, ["cleanup_blocked"]);
      if (!current.backendBinding)
        throw new Error("Blocked cleanup recovery requires backend identity.");
      const {
        result: _result,
        output: _output,
        emptyVerification: _emptyVerification,
        ...withoutTerminalBlocker
      } = base;
      return moveDerived(
        {
          ...withoutTerminalBlocker,
          cleanup: { state: "pending" },
          observation: parseObservation(data.observation),
        },
        "exited",
        mutation.at,
        "blocked_identity_exited",
      );
    }
    case "begin_verify":
      requireState(current, ["exited"]);
      return moveDerived(
        { ...base, output: parseOutput(data.output) },
        "verifying_empty",
        mutation.at,
      );
    case "complete":
      requireState(current, ["verifying_empty"]);
      if (data.effectId !== undefined && current.emptyVerification?.empty !== true)
        throw new Error("Backend emptiness has not been verified.");
      return moveDerived(
        {
          ...base,
          cleanup: parseCleanup(data.cleanup),
          result: parseResult(data.result),
        },
        "cleaned",
        mutation.at,
      );
    case "record_reuse":
      requireState(current, ["launching"]);
      if (current.backendBinding || current.stopIntent || current.pendingEffects.length) throw new Error("Reuse requires a settled no-launch invocation.");
      return moveDerived({...base, reused_from: text(data.reused_from, "reused_from"), cleanup: {state: "not_required"}}, "reused", mutation.at, "observed_evidence_reused_no_launch");
    case "fail_launch": {
      requireState(current, ["prepared", "launching"]);
      // A stop requested while prepared or launching is satisfied by a launch that never ran;
      // keeping it made the record invalid and turned a paused command into "Durable stop intent is
      // inconsistent" (tunnel run).
      const { stopIntent: _satisfied, ...unlaunched } = base;
      return moveDerived(
        {
          ...unlaunched,
          result: { outcome: "launch_failed", finishedAt: mutation.at },
          cleanup: { state: "not_required" },
        },
        "launch_not_proven",
        mutation.at,
        text(data.detail, "detail"),
      );
    }
    case "fail": {
      requireState(current, [
        "prepared",
        "launching",
        "running",
        "stopping",
        "exited",
        "verifying_empty",
        "backend_unavailable",
        "cleanup_blocked",
      ]);
      const state = requiredEnum(
        data.state,
        new Set<
          | "orphaned"
          | "identity_mismatch"
          | "backend_unavailable"
          | "outcome_unknown"
          | "cleanup_blocked"
        >([
          "orphaned",
          "identity_mismatch",
          "backend_unavailable",
          "outcome_unknown",
          "cleanup_blocked",
        ]),
        "failure state",
      );
      return moveDerived(
        {
          ...base,
          ...(data.cleanup === undefined
            ? {}
            : { cleanup: parseCleanup(data.cleanup) }),
          ...(data.result === undefined
            ? {}
            : { result: parseResult(data.result) }),
          ...(data.output === undefined
            ? {}
            : { output: parseOutput(data.output) }),
        },
        state,
        mutation.at,
        text(data.detail, "detail"),
      );
    }
    case "settle_output_cleanup":
      requireState(current, ["cleanup_blocked"]);
      if (current.backendBinding || current.result?.outcome !== "launch_failed")
        throw new Error("Output cleanup settlement is invalid.");
      {
        const { outputPrepareFailure: _failure, ...withoutFailure } = base;
        return moveDerived(
          { ...withoutFailure, cleanup: { state: "not_required" } },
          "launch_not_proven",
          mutation.at,
          "output_owner_cleaned",
        );
      }
    case "record_output_reopen":
      return historyOnly(base, mutation.at, "output_reopened");
    case "record_reconciliation":
      const outcome = requiredEnum(
        data.outcome,
        new Set<
          "running" | "exited" | "identity_mismatch" | "outcome_unknown"
        >([
          "running",
          "exited",
          "identity_mismatch",
          "outcome_unknown",
        ]),
        "reconciliation outcome",
      );
      if (
        outcome !== "exited" &&
        (data.exitCode !== undefined || data.signal !== undefined)
      )
        throw new Error("Non-exit reconciliation contains exit evidence.");
      if (data.exitCode !== undefined)
        requiredInteger(
          data.exitCode,
          "reconciliation exitCode",
          -2147483648,
          4294967295,
        );
      if (data.signal !== undefined)
        text(data.signal, "reconciliation signal");
      return historyOnly(
        base,
        mutation.at,
        `backend_reconciled_${outcome}`,
      );
    case "record_empty_verification":
      return historyOnly(
        current.state === "verifying_empty"
          ? {
              ...base,
              emptyVerification: parseEmptyVerification(data.verification),
            }
          : base,
        mutation.at,
        "backend_empty_verified",
      );
    case "record_exceptional_observation": {
      requireExceptionalState(current);
      identityProof(data.identityProof, current);
      const observed = requiredEnum(
        data.outcome,
        new Set<"running" | "exited" | "identity_mismatch" | "outcome_unknown">([
          "running",
          "exited",
          "identity_mismatch",
          "outcome_unknown",
        ]),
        "exceptional recovery outcome",
      );
      // Observation only: the lifecycle classification and cleanup proof are
      // deliberately left untouched.
      return historyOnly(base, mutation.at, `exceptional_recovery_observed_${observed}`);
    }
    case "resume_exceptional_exit": {
      requireExceptionalState(current);
      identityProof(data.identityProof, current);
      const { result: _result, output: _output, emptyVerification: _verification, ...recoverable } = base;
      return moveDerived({ ...recoverable, observation: parseObservation(data.observation), cleanup: { state: "pending" } },
        "exited", mutation.at, "exceptional_recovery_exited");
    }
  }
}

function requireExceptionalState(record: DurableSubprocessRecord): void {
  if (!EXCEPTIONAL_STATES.has(record.state))
    throw new Error(
      `Exceptional recovery is not legal from ${record.state}.`,
    );
}

function identityProof(value: unknown, record: DurableSubprocessRecord): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error("Exceptional recovery identity proof is invalid.");
  if (!record.backendBinding || value !== durableRecoveryIdentity(record.backendBinding)) throw new Error("Recovery identity proof does not match this backend binding.");
  return value;
}

export function durableRecoveryIdentity(binding: DurableBackendBinding): string {
  // Registry/generation IDs are host-instance authority, not process identity.
  // Restart adoption is allowed only when the stable implementation and fresh
  // attestation still match, so recovery identity remains bound to those facts
  // plus the opaque native identity and birth proof.
  return createHash("sha256").update(JSON.stringify({
    backendId: binding.backendId,
    implementationDigest: binding.implementationDigest,
    attestationVersion: binding.attestationVersion,
    attestationDigest: binding.attestationDigest,
    opaqueIdentity: binding.opaqueIdentity,
    birthFingerprint: binding.birthFingerprint,
    ...(binding.rootPid === undefined ? {} : { rootPid: binding.rootPid }),
    startedAt: binding.startedAt,
  })).digest("hex");
}

function parseWindowsFullRebootProof(value: unknown): WindowsFullRebootProof {
  const proof = strictRecord(value, "Windows reboot proof");
  assertExactKeys(proof, ["originalBootStartedAt", "originalBootRecordId", "bootStartedAt", "bootRecordId", "bootTypeRecordId",
    "supervisorLogHash", "bindingFingerprint", "interruptedEffectId", "sameInstallationConfirmed"], [], "Windows reboot proof");
  if (proof.sameInstallationConfirmed !== true) throw new Error("The original Windows installation must be confirmed.");
  return {
    originalBootStartedAt: dateText(proof.originalBootStartedAt, "original boot time"),
    originalBootRecordId: requiredInteger(proof.originalBootRecordId, "original boot event", 1),
    bootStartedAt: dateText(proof.bootStartedAt, "current boot time"),
    bootRecordId: requiredInteger(proof.bootRecordId, "current boot event", 1),
    bootTypeRecordId: requiredInteger(proof.bootTypeRecordId, "current boot type event", 1),
    supervisorLogHash: digest(proof.supervisorLogHash, "supervisor log hash"),
    bindingFingerprint: digest(proof.bindingFingerprint, "backend binding fingerprint"),
    interruptedEffectId: safeId(proof.interruptedEffectId, "interrupted effect"),
    sameInstallationConfirmed: true,
  };
}

function assertInterruptedWindowsObservation(record: DurableSubprocessRecord, proof: WindowsFullRebootProof, at: string): void {
  const binding = record.backendBinding;
  if (record.state !== "running" || !binding || binding.backendId !== "runner-windows-job-v1" || !binding.rootPid ||
      record.cleanup.state !== "pending" || record.escalation.length || record.pendingEffects.length !== 1) {
    throw new Error("Windows reboot retirement requires one interrupted observation of a bound Job.");
  }
  const effect = requiredPendingEffect(record, proof.interruptedEffectId, "started");
  if (effect.family !== "backend_observe" || effect.resolution !== "commit" || durableRecoveryIdentity(binding) !== proof.bindingFingerprint) {
    throw new Error("Windows reboot proof does not match the interrupted observation and process identity.");
  }
  const boot = Date.parse(proof.bootStartedAt);
  if (!(proof.originalBootRecordId < proof.bootRecordId && proof.bootRecordId < proof.bootTypeRecordId) ||
      Date.parse(proof.originalBootStartedAt) >= Date.parse(binding.startedAt) ||
      [binding.startedAt, binding.birthFingerprint.observedAt, effect.startedAt, record.leaseExpiresAt, record.history.at(-1)!.at]
        .some((stamp) => Date.parse(stamp) >= boot) || boot > Date.parse(at)) {
    throw new Error("The full reboot must follow the exact Job birth, observation and expired lease.");
  }
}

function assertEffectMutationAllowed(
  record: DurableSubprocessRecord,
  kind: DurableProcessMutationKind,
): void {
  if (kind === "takeover_lease" && record.pendingEffects.length > 0)
    throw new Error("Process effect outcome is unresolved.");
  if (
    (kind === "settle_effect" || kind === "complete_effect") &&
    record.pendingEffects.length === 0
  )
    throw new Error("Durable process effect settlement has no matching start.");
}

function requiredPendingEffect(
  record: DurableSubprocessRecord,
  rawEffectId: unknown,
  phase: DurablePendingEffect["phase"],
): DurablePendingEffect {
  const effectId = safeId(rawEffectId, "effectId");
  const effect = record.pendingEffects.find(
    (candidate) => candidate.effectId === effectId,
  );
  if (
    !effect ||
    effect.effectId !== effectId ||
    effect.phase !== phase ||
    effect.ownerId !== record.ownerId ||
    effect.fencingToken !== record.fencingToken
  )
    throw new Error("Durable process effect settlement is stale or replayed.");
  return effect;
}

function consumeEffectForMutation(
  record: DurableSubprocessRecord,
  mutation: DurableProcessMutation,
): DurableSubprocessRecord {
  const rawEffectId = mutation.data.effectId;
  if (rawEffectId === undefined) {
    if (
      record.pendingEffects.some(
        (effect) =>
          effect.phase === "completed" &&
          EFFECT_CONSUMERS[effect.family].includes(mutation.kind),
      )
    )
      throw new Error("Completed process effect requires its exact effect ID.");
    return record;
  }
  if (
    mutation.kind === "begin_effect" ||
    mutation.kind === "settle_effect" ||
    mutation.kind === "complete_effect"
  )
    return record;
  const effect = requiredPendingEffect(record, rawEffectId, "completed");
  if (!EFFECT_CONSUMERS[effect.family].includes(mutation.kind))
    throw new Error("Completed process effect has the wrong semantic consumer family.");
  return {
    ...record,
    pendingEffects: record.pendingEffects.filter(
      ({ effectId }) => effectId !== effect.effectId,
    ),
  };
}

function historyOnly(
  current: DurableSubprocessRecord,
  at: string,
  reason: string,
): DurableSubprocessRecord {
  return {
    ...current,
    history: [...current.history, { state: current.state, at, reason }],
  };
}

function moveDerived(
  current: DurableSubprocessRecord,
  state: DurableSubprocessState,
  at: string,
  reason?: string,
): DurableSubprocessRecord {
  return {
    ...current,
    state,
    history: [...current.history, { state, at, ...(reason ? { reason } : {}) }],
  };
}

function commandData(
  command: OwnedDurableProcessCommand,
): Readonly<Record<string, unknown>> {
  switch (command.type) {
    case "begin_effect":
      return {
        effectId: command.effectId,
        family: command.family,
        resolution: command.resolution,
      };
    case "settle_effect":
    case "complete_effect":
      return {
        effectId: command.effectId,
        leaseExpiresAt: command.leaseExpiresAt,
      };
    case "renew_lease":
    case "takeover_lease":
      return { leaseExpiresAt: command.leaseExpiresAt };
    case "retire_windows_observation_after_reboot":
      return { proof: command.proof };
    case "record_environment":
      return { environmentAudit: command.environmentAudit };
    case "record_reuse":
      return {reused_from: command.reused_from};
    case "record_output_prepare_failure":
    case "fail_launch":
    case "orphan_unbound_launch":
      return { detail: command.detail };
    case "bind_launch":
    case "adopt_backend":
      return { binding: command.binding };
    case "request_stop":
      return { reason: command.reason };
    case "start_escalation":
      return { action: command.action };
    case "finish_escalation":
      return {
        action: command.action,
        outcome: command.outcome,
        ...(command.detail === undefined ? {} : { detail: command.detail }),
        ...(command.effectId === undefined ? {} : { effectId: command.effectId }),
      };
    case "record_exit":
      return {
        observation: command.observation,
        ...(command.effectId === undefined ? {} : { effectId: command.effectId }),
      };
    case "resume_blocked_exit":
      return { observation: command.observation };
    case "begin_verify":
      return {
        output: command.output,
        ...(command.effectId === undefined ? {} : { effectId: command.effectId }),
      };
    case "complete":
      return {
        cleanup: command.cleanup,
        result: command.result,
        ...(command.effectId === undefined ? {} : { effectId: command.effectId }),
      };
    case "fail":
      return {
        state: command.state,
        detail: command.detail,
        ...(command.cleanup === undefined ? {} : { cleanup: command.cleanup }),
        ...(command.result === undefined ? {} : { result: command.result }),
        ...(command.output === undefined ? {} : { output: command.output }),
      };
    case "mark_launching":
    case "mark_output_prepared":
    case "settle_output_cleanup":
      return {};
    case "record_output_reopen":
      return { effectId: command.effectId };
    case "record_reconciliation":
      return {
        effectId: command.effectId,
        outcome: command.outcome,
        ...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
        ...(command.signal === undefined ? {} : { signal: command.signal }),
      };
    case "record_empty_verification":
      return { effectId: command.effectId, verification: command.verification };
    case "record_exceptional_observation":
      return {
        effectId: command.effectId,
        identityProof: command.identityProof,
        outcome: command.outcome,
      };
    case "resume_exceptional_exit":
      return { effectId: command.effectId, identityProof: command.identityProof, observation: command.observation };
  }
}

function applyCommand(
  current: DurableSubprocessRecord,
  command: OwnedDurableProcessCommand,
): DurableSubprocessRecord {
  if (command.expectedRevision !== current.revision)
    throw new Error(`Process revision conflict for ${current.invocationId}.`);
  if (command.type === "takeover_lease") {
    if (current.pendingEffects.length > 0)
      throw new Error("Process effect outcome is unresolved.");
    if (Date.parse(current.leaseExpiresAt) > Date.parse(command.at))
      throw new Error("Process lease is still live.");
    if (command.fencingToken !== current.fencingToken + 1)
      throw new Error("Process fencing token is invalid.");
  } else if (command.type === "retire_windows_observation_after_reboot") {
    if (command.fencingToken !== current.fencingToken + 1 || command.ownerId === current.ownerId)
      throw new Error("Windows reboot retirement requires a new exact fence.");
  } else if (command.type === "orphan_unbound_launch") {
    if (
      current.state !== "launching" ||
      current.backendBinding ||
      Date.parse(current.leaseExpiresAt) > Date.parse(command.at)
    )
      throw new Error("Unbound launch is not eligible for classification.");
    if (
      command.ownerId !== current.ownerId ||
      command.fencingToken !== current.fencingToken + 1
    )
      throw new Error("Process orphan fence is invalid.");
  } else if (
    command.ownerId !== current.ownerId ||
    command.fencingToken !== current.fencingToken
  ) {
    throw new Error("Process lease owner or fencing token is stale.");
  }
  // `orphaned`, `identity_mismatch` and `outcome_unknown` are frozen terminal
  // classifications: before exceptional recovery existed, no command at all was
  // legal from them. Only the closed recovery command set is added here, so no
  // routine lifecycle path gains authority it did not already have.
  if (
    FROZEN_EXCEPTIONAL_STATES.has(current.state) &&
    !EXCEPTIONAL_RECOVERY_COMMANDS.has(command.type)
  )
    throw new Error(
      `Illegal process transition from ${current.state}.`,
    );
  assertEffectMutationAllowed(current, command.type);
  const mutation = parseMutation({
    kind: command.type,
    revision: current.revision + 1,
    ownerId: command.ownerId,
    fencingToken: command.fencingToken,
    at:
      command.type === "start_escalation"
        ? command.requestedAt
        : command.type === "finish_escalation"
          ? command.completedAt
          : command.at,
    data: commandData(command),
  });
  const next = deriveRecord([...current.mutations, mutation]);
  assertStateInvariants(next);
  assertDurableProcessValue(next);
  return deepFreeze(structuredClone(next));
}
function compareRetry(
  existing: DurableSubprocessRecord,
  incoming: DurableSubprocessRecord,
): DurableSubprocessRecord {
  if (
    existing.requestFingerprint !== incoming.requestFingerprint ||
    existing.retryKey !== incoming.retryKey
  )
    throw new Error(
      `Process idempotency conflict for ${incoming.invocationId}.`,
    );
  return cloneRecord(existing);
}
function claimRetry(
  existing: DurableSubprocessRecord,
  incoming: DurableSubprocessRecord,
): DurableClaimResult {
  compareRetry(existing, incoming);
  const now = incoming.history[0]!.at;
  if (
    existing.state === "prepared" &&
    Date.parse(existing.leaseExpiresAt) <= Date.parse(now)
  ) {
    const record = applyCommand(existing, {
      type: "takeover_lease",
      invocationId: existing.invocationId,
      expectedRevision: existing.revision,
      ownerId: incoming.ownerId,
      fencingToken: existing.fencingToken + 1,
      at: now,
      leaseExpiresAt: incoming.leaseExpiresAt,
    });
    return Object.freeze({ record, won: true });
  }
  return Object.freeze({ record: cloneRecord(existing), won: false });
}
function assertStateInvariants(record: DurableSubprocessRecord): void {
  if (record.state === "reused" && (!record.reused_from || record.backendBinding || record.result || record.output || record.observation || record.cleanup.state !== "not_required")) throw new Error("Reuse must describe no new process execution.");
  if (record.state !== "reused" && record.reused_from) throw new Error("Reuse provenance requires the no-launch terminal state.");
  if (
    record.history[0]?.state !== "prepared" ||
    record.history.length !== record.revision + 1 ||
    record.mutations.length !== record.revision + 1 ||
    record.mutations.at(-1)?.revision !== record.revision
  )
    throw new Error("Durable process mutation/history/revision is invalid.");
  if (record.state !== "prepared" && !record.outputPrepared)
    throw new Error(
      "Durable process output must be prepared from launching onward.",
    );
  if (
    record.outputPrepareFailure &&
    (record.state !== "prepared" || record.outputPrepared)
  )
    throw new Error("Durable output prepare failure is inconsistent.");
  if (
    record.pendingEffects.some(
      (effect) =>
        effect.ownerId !== record.ownerId ||
        effect.fencingToken !== record.fencingToken ||
        (effect.phase === "completed" && effect.resolution !== "commit"),
    )
  )
    throw new Error("Durable pending effect authority is inconsistent.");
  const needsBinding = [
    "running",
    "stopping",
    "exited",
    "verifying_empty",
    "cleaned",
    "reboot_retired",
  ].includes(record.state);
  if (needsBinding && !record.backendBinding)
    throw new Error(
      `Durable process record in ${record.state} requires backend binding.`,
    );
  if (
    record.backendBinding &&
    ![
      "running",
      "stopping",
      "exited",
      "verifying_empty",
      "cleaned",
      "reboot_retired",
      "identity_mismatch",
      "backend_unavailable",
      "outcome_unknown",
      "cleanup_blocked",
    ].includes(record.state)
  )
    throw new Error("Durable process backend binding is inconsistent.");
  if (record.state === "stopping" && !record.stopIntent)
    throw new Error("Durable process record in stopping requires stop intent.");
  if (
    record.emptyVerification &&
    !["verifying_empty", "cleanup_blocked", "cleaned"].includes(record.state)
  )
    throw new Error("Durable empty verification is inconsistent.");
  // An orphaned record may carry the stop intent (OPTIONAL_BY_STATE allows it); a launch that is
  // not proven drops it in fail_launch, because nothing ran for the stop to apply to.
  if (
    record.stopIntent &&
    ![
      "prepared",
      "launching",
      "running",
      "stopping",
      "exited",
      "verifying_empty",
      "cleaned",
      "orphaned",
      "identity_mismatch",
      "backend_unavailable",
      "outcome_unknown",
      "cleanup_blocked",
    ].includes(record.state)
  )
    throw new Error("Durable stop intent is inconsistent.");
  if (
    ["exited", "verifying_empty", "cleaned"].includes(record.state) &&
    !record.observation
  )
    throw new Error(
      `Durable process record in ${record.state} requires observation.`,
    );
  if (
    record.observation &&
    ![
      "exited",
      "verifying_empty",
      "cleaned",
      "backend_unavailable",
      "outcome_unknown",
      "cleanup_blocked",
    ].includes(record.state)
  )
    throw new Error("Durable observation is inconsistent.");
  if (["verifying_empty", "cleaned"].includes(record.state) && !record.output)
    throw new Error(
      `Durable process record in ${record.state} requires output.`,
    );
  if (
    record.output &&
    ![
      "verifying_empty",
      "cleaned",
      "backend_unavailable",
      "outcome_unknown",
      "cleanup_blocked",
    ].includes(record.state)
  )
    throw new Error("Durable output is inconsistent.");
  if (
    record.state === "cleaned" &&
    (!record.result ||
      record.cleanup.state !== "verified_empty" ||
      !resultMatches(record))
  )
    throw new Error(
      "Durable process record in cleaned requires consistent verified cleanup and result.",
    );
  if (
    record.state === "cleanup_blocked" &&
    (!record.result ||
      record.cleanup.state !== "failed" ||
      !resultMatches(record))
  )
    throw new Error(
      "Durable process record in cleanup_blocked requires consistent failed cleanup and result.",
    );
  if (
    record.state === "launch_not_proven" &&
    (record.result?.outcome !== "launch_failed" ||
      record.cleanup.state !== "not_required" ||
      record.observation)
  )
    throw new Error("Durable process record in launch_not_proven is invalid.");
  if (
    !["cleaned", "cleanup_blocked", "launch_not_proven"].includes(
      record.state,
    ) &&
    record.result
  )
    throw new Error(
      `Durable process record in ${record.state} cannot contain a result.`,
    );
  if (
    !["reused", "cleaned", "cleanup_blocked", "launch_not_proven", "reboot_retired"].includes(
      record.state,
    ) &&
    record.cleanup.state !== "pending"
  )
    throw new Error("Nonterminal durable process cleanup must be pending.");
  if (record.state === "reboot_retired" && (record.pendingEffects.length !== 0 || record.cleanup.state !== "verified_empty" ||
    record.mutations.at(-1)?.kind !== "retire_windows_observation_after_reboot")) {
    throw new Error("A reboot-retired process requires its exact reboot retirement proof.");
  }
  if (
    record.escalation.length > 0 &&
    ![
      "stopping",
      "exited",
      "verifying_empty",
      "cleaned",
      "backend_unavailable",
      "identity_mismatch",
      "outcome_unknown",
      "cleanup_blocked",
    ].includes(record.state)
  )
    throw new Error("Durable process escalation history is invalid.");
  const pending = record.escalation.filter(
    (entry) => entry.outcome === "requested",
  );
  if (
    pending.length > 1 ||
    record.escalation.length > 3 ||
    record.escalation.some(
      (entry, index) =>
        entry.action !== ["interrupt", "terminate", "force_terminate"][index],
    ) ||
    (record.escalation.length > 0 && !record.stopIntent)
  )
    throw new Error("Durable process escalation history is invalid.");
  validateHistory(record.history);
  if (record.history.at(-1)?.state !== record.state)
    throw new Error("Durable process history does not match current state.");
}
function parseHistory(
  value: unknown,
  _state: DurableSubprocessState,
): DurableSubprocessHistoryEntry[] {
  if (!Array.isArray(value) || value.length < 1)
    throw new Error("Durable process history is invalid.");
  return value.map((entry) => {
    const object = strictRecord(entry, "history entry");
    assertKeys(object, new Set(["state", "at", "reason"]), "history entry");
    return {
      state: requiredEnum(object.state, STATES, "history state"),
      at: text(object.at, "history at"),
      ...optionalText(object, "reason"),
    };
  });
}
function parseAudit(value: unknown): DurableEnvironmentAudit {
  const o = strictRecord(value, "environment audit");
  assertKeys(
    o,
    new Set([
      "inheritedNames",
      "scrubDecisions",
      "removedNames",
      "explicitSafeNames",
      "grantedNames",
    ]),
    "environment audit",
  );
  return {
    ...(o.scrubDecisions !== undefined ? {scrubDecisions: parseScrubDecisions(o.scrubDecisions)} : {}),
    inheritedNames: strings(o.inheritedNames),
    removedNames: strings(o.removedNames),
    explicitSafeNames: strings(o.explicitSafeNames),
    grantedNames: strings(o.grantedNames),
  };
}
function parseBinding(value: unknown): DurableBackendBinding {
  const o = strictRecord(value, "backend binding");
  assertKeys(
    o,
    new Set([
      "registryId",
      "backendId",
      "implementationGeneration",
      "implementationDigest",
      "attestationVersion",
      "attestationDigest",
      "capabilities",
      "lifecycle",
      "opaqueIdentity",
      "birthFingerprint",
      "rootPid",
      "startedAt",
    ]),
    "backend binding",
  );
  const birth = strictRecord(o.birthFingerprint, "birth fingerprint");
  assertKeys(
    birth,
    new Set(["observedAt", "discriminator"]),
    "birth fingerprint",
  );
  const attestationVersion = requiredInteger(o.attestationVersion, "attestationVersion", 1);
  if (attestationVersion !== 1 && attestationVersion !== 2) throw new Error("Backend binding attestation version is unsupported.");
  const lifecycle = o.lifecycle === undefined ? undefined : parseExecutionLifecycleAttestation(o.lifecycle);
  if (attestationVersion === 1 && lifecycle !== undefined) throw new Error("Legacy backend binding cannot claim v2 lifecycle scope.");
  if (attestationVersion === 2 && lifecycle === undefined) throw new Error("V2 backend binding is missing lifecycle scope.");
  return {
    registryId: safeId(o.registryId, "registryId"),
    backendId: text(o.backendId, "backendId"),
    implementationGeneration: safeId(
      o.implementationGeneration,
      "implementationGeneration",
    ),
    implementationDigest: digest(
      o.implementationDigest,
      "implementationDigest",
    ),
    attestationVersion,
    attestationDigest: digest(o.attestationDigest, "attestationDigest"),
    ...(o.capabilities === undefined ? {} : { capabilities: parseExecutionSafetyCapabilities(o.capabilities) }),
    ...(lifecycle === undefined ? {} : { lifecycle }),
    opaqueIdentity: text(o.opaqueIdentity, "opaqueIdentity"),
    birthFingerprint: {
      observedAt: text(birth.observedAt, "observedAt"),
      discriminator: text(birth.discriminator, "discriminator"),
    },
    ...(o.rootPid === undefined
      ? {}
      : { rootPid: requiredInteger(o.rootPid, "rootPid", 1) }),
    startedAt: text(o.startedAt, "startedAt"),
  };
}
function parseStop(value: unknown): DurableStopIntent {
  const o = strictRecord(value, "stop intent");
  assertKeys(o, new Set(["reason", "requestedAt"]), "stop intent");
  return {
    reason: requiredEnum(
      o.reason,
      new Set(["cancelled", "timed_out"]),
      "stop reason",
    ),
    requestedAt: text(o.requestedAt, "requestedAt"),
  };
}
function parseEscalation(value: unknown): DurableEscalationEntry[] {
  if (!Array.isArray(value)) throw new Error("Escalation history is invalid.");
  return value.map((entry) => {
    const o = strictRecord(entry, "escalation entry");
    assertKeys(
      o,
      new Set(["action", "requestedAt", "completedAt", "outcome", "detail"]),
      "escalation entry",
    );
    const outcome = requiredEnum(
      o.outcome,
      new Set<"requested" | "running" | "exited" | "failed">([
        "requested",
        "running",
        "exited",
        "failed",
      ]),
      "outcome",
    );
    if (outcome === "requested" && o.completedAt !== undefined)
      throw new Error("Requested escalation cannot already be completed.");
    if (outcome !== "requested" && o.completedAt === undefined)
      throw new Error("Completed escalation requires completion time.");
    return {
      action: requiredEnum(
        o.action,
        new Set(["interrupt", "terminate", "force_terminate"]),
        "action",
      ),
      requestedAt: text(o.requestedAt, "requestedAt"),
      ...(o.completedAt === undefined
        ? {}
        : { completedAt: text(o.completedAt, "completedAt") }),
      outcome,
      ...optionalText(o, "detail"),
    };
  });
}
function parseObservation(value: unknown): DurableChildObservation {
  const o = strictRecord(value, "observation");
  assertKeys(o, new Set(["exitCode", "signal", "observedAt"]), "observation");
  return {
    ...(o.exitCode === undefined
      ? {}
      : {
          exitCode: requiredInteger(
            o.exitCode,
            "exitCode",
            -2147483648,
            4294967295,
          ),
        }),
    ...optionalText(o, "signal"),
    observedAt: text(o.observedAt, "observedAt"),
  };
}
function parseOutputPrepareFailure(
  value: unknown,
): DurableOutputPrepareFailure {
  const o = strictRecord(value, "output prepare failure");
  assertKeys(o, new Set(["failedAt", "detail"]), "output prepare failure");
  return {
    failedAt: dateText(o.failedAt, "failedAt"),
    detail: text(o.detail, "detail"),
  };
}
function parsePendingEffect(value: unknown): DurablePendingEffect {
  const o = strictRecord(value, "pending effect");
  assertKeys(
    o,
    new Set([
      "effectId",
      "family",
      "phase",
      "resolution",
      "ownerId",
      "fencingToken",
      "startedAt",
      "completedAt",
    ]),
    "pending effect",
  );
  const phase = requiredEnum(
    o.phase,
    new Set<"started" | "completed">(["started", "completed"]),
    "effect phase",
  );
  if ((phase === "completed") !== (o.completedAt !== undefined))
    throw new Error("Pending effect completion evidence is invalid.");
  return {
    effectId: safeId(o.effectId, "effectId"),
    family: requiredEnum(o.family, EFFECT_FAMILIES, "effect family"),
    phase,
    resolution: requiredEnum(
      o.resolution,
      new Set<"settle" | "commit">(["settle", "commit"]),
      "effect resolution",
    ),
    ownerId: safeId(o.ownerId, "effect ownerId"),
    fencingToken: requiredInteger(o.fencingToken, "effect fencingToken", 1),
    startedAt: dateText(o.startedAt, "effect startedAt"),
    ...(o.completedAt === undefined
      ? {}
      : { completedAt: dateText(o.completedAt, "effect completedAt") }),
  };
}
function parsePendingEffects(value: unknown): DurablePendingEffect[] {
  if (!Array.isArray(value)) throw new Error("Pending effect journal is invalid.");
  const effects = value.map(parsePendingEffect);
  if (new Set(effects.map(({ effectId }) => effectId)).size !== effects.length)
    throw new Error("Pending effect journal contains a duplicate effect ID.");
  return effects;
}
function parseEmptyVerification(value: unknown): DurableEmptyVerification {
  const o = strictRecord(value, "empty verification");
  if (o.empty === true) {
    assertKeys(o, new Set(["empty", "proofArtifactId"]), "empty verification");
    return { empty: true, ...optionalText(o, "proofArtifactId") };
  }
  if (o.empty === false) {
    assertKeys(o, new Set(["empty", "detail"]), "empty verification");
    return { empty: false, detail: text(o.detail, "detail") };
  }
  throw new Error("Empty verification is invalid.");
}
function parseOutput(value: unknown): ProcessOutputDisposition[] {
  if (!Array.isArray(value)) throw new Error("Output is invalid.");
  return value.map((entry) => {
    const o = strictRecord(entry, "output disposition");
    assertKeys(
      o,
      new Set([
        "stream",
        "tail",
        "tailBytesBase64",
        "tailByteLength",
        "totalBytes",
        "truncated",
        "spillArtifactId",
        "spillBytes",
        "lossyBytes",
      ]),
      "output disposition",
    );
    return parseProcessOutputDisposition(o);
  });
}
function parseResult(value: unknown): DurableSubprocessResult {
  const o = strictRecord(value, "result");
  assertKeys(
    o,
    new Set(["outcome", "exitCode", "signal", "startedAt", "finishedAt"]),
    "result",
  );
  return {
    outcome: requiredEnum(
      o.outcome,
      new Set([
        "exited",
        "timed_out",
        "cancelled",
        "launch_failed",
        "cleanup_failed",
      ]),
      "result outcome",
    ),
    ...(o.exitCode === undefined
      ? {}
      : {
          exitCode: requiredInteger(
            o.exitCode,
            "exitCode",
            -2147483648,
            4294967295,
          ),
        }),
    ...optionalText(o, "signal"),
    ...optionalText(o, "startedAt"),
    finishedAt: text(o.finishedAt, "finishedAt"),
  };
}
function parseCleanup(value: unknown): ProcessCleanupStatus {
  const o = strictRecord(value, "cleanup");
  const state = requiredEnum(
    o.state,
    new Set<"not_required" | "pending" | "verified_empty" | "failed">([
      "not_required",
      "pending",
      "verified_empty",
      "failed",
    ]),
    "cleanup state",
  );
  if (state === "not_required") {
    assertKeys(o, new Set(["state"]), "cleanup");
    return { state: "not_required" };
  }
  if (state === "pending") {
    assertKeys(o, new Set(["state"]), "cleanup");
    return { state: "pending" };
  }
  if (state === "verified_empty") {
    assertKeys(
      o,
      new Set(["state", "verifiedAt", "proofArtifactId"]),
      "cleanup",
    );
    return {
      state: "verified_empty",
      verifiedAt: text(o.verifiedAt, "verifiedAt"),
      ...optionalText(o, "proofArtifactId"),
    };
  }
  assertKeys(o, new Set(["state", "failedAt", "code", "detail"]), "cleanup");
  return {
    state: "failed",
    failedAt: text(o.failedAt, "failedAt"),
    code: text(o.code, "code"),
    detail: text(o.detail, "detail"),
  };
}
function parseLifecycleScope(value: unknown): ExecutionLifecycleScope {
  return requiredEnum(
    value,
    new Set<ExecutionLifecycleScope>(["process_group", "contained_workload"]),
    "requiredLifecycleScope",
  );
}
function parseCapabilities(value: unknown): ExecutionSafetyCapabilityName[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new Error("Capabilities are invalid.");
  const all = {
    tree_termination: "enforced",
    crash_cleanup: "enforced",
    verified_emptiness: "enforced",
    write_confinement: "enforced",
  };
  parseExecutionSafetyCapabilities(all);
  const allowed = new Set(Object.keys(all));
  if (value.some((v) => !allowed.has(v as string)))
    throw new Error("Capabilities are invalid.");
  return [...value] as ExecutionSafetyCapabilityName[];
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
  const desc = Object.getOwnPropertyDescriptors(value);
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(desc)) {
    if (typeof key !== "string" || !("value" in desc[key]!))
      throw new Error(`${label} is invalid.`);
    out[key] = desc[key]!.value;
  }
  return out;
}
function assertKeys(
  object: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  const key = Object.keys(object).find((candidate) => !allowed.has(candidate));
  if (key) throw new Error(`${label} contains unknown field ${key}.`);
}
function assertExactKeys(
  object: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  assertKeys(object, new Set([...required, ...optional]), label);
  const missing = required.find((key) => !Object.hasOwn(object, key));
  if (missing) throw new Error(`${label} is missing ${missing}.`);
}
function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label} is invalid.`);
  return value;
}
function safeId(value: unknown, label: string): string {
  const v = text(value, label);
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(v))
    throw new Error(`${label} is invalid.`);
  return v;
}
function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error(`${label} is invalid.`);
  return value;
}
function requiredInteger(
  value: unknown,
  label: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    throw new Error(`${label} is invalid.`);
  return value as number;
}
function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} is invalid.`);
  return value;
}
function dateText(value: unknown, label: string): string {
  const valueText = text(value, label);
  if (Number.isNaN(Date.parse(valueText)))
    throw new Error(`${label} is invalid.`);
  return valueText;
}
function requiredEnum<T extends string>(
  value: unknown,
  allowed: Set<T>,
  label: string,
): T {
  if (typeof value !== "string" || !allowed.has(value as T))
    throw new Error(`${label} is invalid.`);
  return value as T;
}
function optionalText<K extends string>(
  o: Record<string, unknown>,
  key: K,
): { [P in K]?: string } {
  return o[key] === undefined
    ? {}
    : ({ [key]: text(o[key], key) } as { [P in K]?: string });
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new Error("String list is invalid.");
  return [...value] as string[];
}
function requireState(
  record: DurableSubprocessRecord,
  states: readonly DurableSubprocessState[],
): void {
  if (!states.includes(record.state))
    throw new Error(`Illegal process transition from ${record.state}.`);
}
function validateHistory(
  history: readonly DurableSubprocessHistoryEntry[],
): void {
  for (let index = 1; index < history.length; index += 1) {
    const prior = history[index - 1]!.state;
    const entry = history[index]!;
    const next = entry.state;
    if (LEGAL_HISTORY[prior].includes(next)) continue;
    if (EXCEPTIONAL_STATES.has(prior) && next === "exited" && entry.reason === "exceptional_recovery_exited") continue;
    // The only additional legal edges are exceptional-recovery self-entries,
    // whose reasons are derived from the closed exceptional mutation kinds and
    // from the lease/journal mutations those kinds require.
    if (
      prior === next &&
      EXCEPTIONAL_STATES.has(prior) &&
      entry.reason !== undefined &&
      EXCEPTIONAL_SELF_HISTORY_REASONS.has(entry.reason)
    )
      continue;
    throw new Error(
      `Durable process history contains illegal transition ${prior} -> ${next}.`,
    );
  }
}
function requiredRecord(
  record: DurableSubprocessRecord | undefined,
  id: string,
): DurableSubprocessRecord {
  if (!record) throw new Error(`Unknown process invocation ${id}.`);
  return record;
}
function cloneRecord(record: DurableSubprocessRecord): DurableSubprocessRecord {
  return parseDurableSubprocessRecord(record);
}
function assertDurableProcessValue(record: DurableSubprocessRecord): void {
  const snapshot = structuredClone(record) as unknown as Record<
    string,
    unknown
  >;
  delete snapshot.fencingToken;
  if (Array.isArray(snapshot.pendingEffects))
    snapshot.pendingEffects = snapshot.pendingEffects.map((entry) => {
      const effect = { ...(entry as Record<string, unknown>) };
      delete effect.fencingToken;
      return effect;
    });
  if (Array.isArray(snapshot.mutations)) {
    snapshot.mutations = snapshot.mutations.map((entry) => {
      const mutation = { ...(entry as Record<string, unknown>) };
      delete mutation.fencingToken;
      return mutation;
    });
  }
  assertDurableExecutionSafetyValue(snapshot);
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
  }
  return value;
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function snapshotKey(key: Uint8Array): Uint8Array {
  if (!(key instanceof Uint8Array) || key.byteLength < 32)
    throw new Error("Runner state integrity key is invalid.");
  return new Uint8Array(key);
}
function hmac(key: Uint8Array, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}
function safeEqual(left: string, right: unknown): boolean {
  if (typeof right !== "string" || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { errcode?: unknown; message?: unknown };
  return (
    value.errcode === 5 ||
    value.errcode === 6 ||
    (typeof value.message === "string" &&
      /database (?:is )?(?:locked|busy)/i.test(value.message))
  );
}
function synchronousBackoff(milliseconds: number): void {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, milliseconds);
}
function resultMatches(record: DurableSubprocessRecord): boolean {
  const result = record.result!;
  if (record.stopIntent && result.outcome !== record.stopIntent.reason)
    return false;
  if (
    !record.stopIntent &&
    record.state === "cleaned" &&
    result.outcome !== "exited"
  )
    return false;
  if (
    record.observation?.exitCode !== result.exitCode ||
    record.observation?.signal !== result.signal
  )
    return false;
  if (record.backendBinding?.startedAt !== result.startedAt) return false;
  return true;
}

/**
 * The scrub decision kinds that Runner 0.3.20 parses in a durable process record (its parseScrubDecisions). A record that
 * holds any other kind is corrupt to 0.3.20, and `aiboard update --rollback` runs 0.3.20 on the state this release wrote.
 */
export const ROLLBACK_PARSEABLE_SCRUB_KINDS: ReadonlySet<string> = new Set([
  "removed_runner_path", "removed_ambient", "removed_explicit", "applied_explicit", "rejected_explicit", "granted_credential", "applied_runner",
]);

/**
 * The scrub decisions a durable process record keeps: only kinds a rollback to 0.3.20 parses. The Runner parses
 * removed_packaged_alias_path (R3) from 0.3.21 but does not persist it yet: `aiboard update --rollback` returns to the
 * version installed before the update, which can be older than the release that first parsed a kind (an update from
 * 0.3.20 straight to a later release rolls back to 0.3.20). The scrub itself still happens, and the decision stays in
 * the in-memory and tool-result audit. Persisting it waits for a rollback floor at or above 0.3.21.
 */
export function persistableScrubDecisions(
  decisions: readonly import("./child-environment.js").ChildEnvironmentDecision[],
): import("./child-environment.js").ChildEnvironmentDecision[] {
  return decisions.filter((decision) => ROLLBACK_PARSEABLE_SCRUB_KINDS.has(decision.kind)).map((decision) => ({ ...decision }));
}

function parseScrubDecisions(value: unknown): import("./child-environment.js").ChildEnvironmentDecision[] {
  if (!Array.isArray(value)) throw new Error("Invalid scrub audit.");
  return value.map((entry) => {
    const o = strictRecord(entry, "scrub decision");
    if (typeof o.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.name)) throw new Error("Invalid scrub name.");
    if (o.kind === "removed_runner_path" || o.kind === "removed_packaged_alias_path") {
      assertKeys(o, new Set(["kind", "name", "count"]), "scrub decision");
      if (!Number.isSafeInteger(o.count) || (o.count as number) < 1) throw new Error("Invalid path scrub count.");
      return {kind: o.kind, name: o.name, count: o.count as number};
    }
    assertKeys(o, new Set(["kind", "name"]), "scrub decision");
    // VF7b: applied_runner names a Runner-set value (the Playwright CLI session's), never a caller's.
    if (!["removed_ambient", "removed_explicit", "applied_explicit", "rejected_explicit", "granted_credential", "applied_runner"].includes(o.kind as string)) throw new Error("Invalid scrub decision.");
    return {kind: o.kind as "removed_ambient", name: o.name};
  });
}
