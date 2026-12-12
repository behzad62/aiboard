import { resolveEvidenceContent } from "./evidence-content.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabaseLocation } from "./windows-path-limits.mjs";

import type {
  NewSchedulerEvent,
  SchedulerActor,
  SchedulerEvent,
  SchedulerEventType,
  SchedulerProjection,
  SchedulerStore,
} from "./scheduler-store.js";
import {
  finalVerificationEventArtifactHashes,
  reduceSchedulerEventForReplay,
  explicitStartBlocked,
  newPolicyTaskAdmissionBlocked,
  validateSchedulerEvidenceEvent,
} from "./scheduler-store.js";
import type { EvidenceStore } from "./evidence-store.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { FinalVerificationCleanupReceiptIdentity } from "./final-verification-cleanup.js";
import type { FinalVerificationExecutionProfile } from "./final-verification-profile.js";

interface EventRow {
  event_id: string;
  run_id: string;
  sequence: number;
  event_type: SchedulerEventType;
  occurred_at: string;
  actor_json: string;
  idempotency_key: string;
  payload_json: string;
}

export interface SqliteSchedulerStoreOptions {
  /** Opens an existing durable store without schema or journal mutations. */
  readOnly?: boolean;
  /**
   * Required whenever a run carries acceptance-evidence events. It may be
   * omitted only for deterministic legacy runs that contain no such events;
   * those events fail closed if this store is absent.
   */
  evidenceStore?: EvidenceStore;
  /** Required for final-verification facts that cite content-addressed artifacts. */
  artifacts?: Pick<ArtifactStore, "verifySync">;
  /** Production authority for exact-owned cleanup receipts. */
  validateCleanupReceipt?: (identity: FinalVerificationCleanupReceiptIdentity) => void;
  /** Production authority for runner-inspected exact-revision profiles. */
  validateExecutionProfile?: (input: {
    runId: string;
    targetRevision: string;
    profile: FinalVerificationExecutionProfile;
  }) => void;
}

/** A full replay re-checks every event against the evidence and artifact stores at least this often. */
const FULL_REPLAY_INTERVAL_MS = 30_000;

/** One run's validated events, the exact rows they decode from, and the projection they fold to. */
interface RunReplay {
  readonly rows: readonly string[];
  readonly validatedAt: number;
  readonly dataVersion: number;
  readonly localWriteVersion: number;
  readonly events: readonly SchedulerEvent[];
  readonly projection: SchedulerProjection | undefined;
}

export class SqliteSchedulerStore implements SchedulerStore {
  private readonly database: DatabaseSync;
  private readonly replays = new Map<string, RunReplay>();
  private localWriteVersion = 0;
  private readonly readOnly: boolean;
  private readonly evidenceStore?: EvidenceStore;
  private readonly artifacts?: Pick<ArtifactStore, "verifySync">;
  private readonly validateCleanupReceipt?: SqliteSchedulerStoreOptions["validateCleanupReceipt"];
  private readonly validateExecutionProfile?: SqliteSchedulerStoreOptions["validateExecutionProfile"];

  constructor(databasePath: string, options: SqliteSchedulerStoreOptions = {}) {
    this.readOnly = options.readOnly ?? false;
    this.evidenceStore = options.evidenceStore;
    this.artifacts = options.artifacts;
    this.validateCleanupReceipt = options.validateCleanupReceipt;
    this.validateExecutionProfile = options.validateExecutionProfile;
    if (!this.readOnly) mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new DatabaseSync(sqliteDatabaseLocation(databasePath), { readOnly: this.readOnly });
    if (this.readOnly) return;
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS scheduler_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(run_id, sequence),
        UNIQUE(run_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_scheduler_events
      ON scheduler_events(run_id, sequence);
    `);
  }

  append(input: NewSchedulerEvent): SchedulerEvent {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.replayed(input.runId, true);
      const priorEvents = prior.events;
      // Copy-on-write replay reducer never mutates prior.projection, so a refused
      // append leaves the cached replay untouched without cloning multi-MB history.
      const priorProjection = prior.projection;
      const existing = this.database
        .prepare(
          "SELECT * FROM scheduler_events WHERE run_id = ? AND idempotency_key = ?"
        )
        .get(input.runId, input.idempotencyKey) as EventRow | undefined;
      if (existing) {
        const event = decode(existing);
        if (
          event.type !== input.type ||
          (
            JSON.stringify(event.payload) !== JSON.stringify(input.payload) &&
            !sameLegacyGuidanceSubmissionReplay(event, input)
          ) ||
          JSON.stringify(event.actor) !== JSON.stringify(input.actor)
        ) {
          throw new Error(
            `Scheduler idempotency conflict for ${input.idempotencyKey}.`
          );
        }
        this.database.exec("COMMIT");
        return event;
      }
      if (input.type === "architect.handoff_selected" || input.type === "verifier.selection_selected") {
        const pending = input.type === "architect.handoff_selected" ? priorProjection?.runtime.architect.handoff !== undefined : priorProjection?.verifierSelection?.status === "required";
        const type = input.type === "architect.handoff_selected" ? "architect.handoff_required" : "verifier.selection_required";
        const sequence = priorEvents.findLast((event) => event.type === type)?.sequence;
        if (!pending || input.payload.requiredSequence !== sequence || !Number.isSafeInteger(sequence)) throw new Error("Selection answer refused: exact current pending requirement sequence is required.");
      }
      // Live admission only: old assignment events still replay byte-for-byte.
      // Reducer order first (existence, then semantic admission), owner start
      // and source artifact verification only for an admissible task.
      if (priorProjection?.planningPolicyVersion === 1 && input.type === "task.transitioned" &&
          (input.payload.status === "assigned" || input.payload.status === "running")) {
        const taskId = input.payload.taskId;
        if (typeof taskId === "string") {
          if (!priorProjection.tasks[taskId]) throw new Error(`Unknown task ${taskId}.`);
          const admissionBlocked = newPolicyTaskAdmissionBlocked(priorProjection, taskId);
          if (admissionBlocked) throw new Error(admissionBlocked);
        }
        const blocked = explicitStartBlocked(priorProjection);
        if (blocked) throw new Error(blocked);
        const source = priorProjection.planning?.source;
        const manifest = source?.manifestsById[source.currentManifestId];
        if (!manifest) throw new Error("Current planning source manifest is unavailable.");
        if (!this.artifacts) throw new Error("Current planning source artifact authority unavailable.");
        const record = this.artifacts.verifySync(manifest.artifactDigest);
        if (record.byteLength !== manifest.byteLength) throw new Error("Current planning source artifact byte length drift.");
      }
      if (
        input.type === "user.guidance_submitted" &&
        input.payload.interruptionProtocolVersion !== 1
      ) {
        throw new Error("New user guidance requires managed interruption protocol version 1.");
      }
      if (input.type === "user.guidance_acknowledged") {
        const guidanceId = input.payload.guidanceId;
        const guidance = typeof guidanceId === "string"
          ? priorProjection?.userGuidance[guidanceId]
          : undefined;
        if (guidance && guidance.interruptionStatus !== "completed") {
          throw new Error(
            `User guidance ${guidanceId} interruption must complete before acknowledgement.`,
          );
        }
      }
      if (
        input.type === "final_verification.generation_created" &&
        priorProjection?.finalVerification?.current
      ) {
        const current = priorProjection.finalVerification.current;
        if (sameGenerationPayload(input.payload, current)) {
          const generationEvent = priorEvents.find(
            (candidate) =>
              candidate.type === "final_verification.generation_created" &&
              sameGenerationPayload(candidate.payload, current) &&
              JSON.stringify(candidate.actor) === JSON.stringify(input.actor),
          );
          if (generationEvent) {
            this.database.exec("COMMIT");
            return generationEvent;
          }
        }
      }
      const row = this.database
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM scheduler_events WHERE run_id = ?"
        )
        .get(input.runId) as { sequence: number };
      const event: SchedulerEvent = {
        ...input,
        eventId: `sched_${randomUUID()}`,
        sequence: row.sequence,
      };
      const nextProjection = reduceSchedulerEventForReplay(priorProjection, event);
      validateSchedulerEvent(
        priorProjection,
        event,
        this.evidenceStore,
        this.artifacts,
        this.validateCleanupReceipt,
        this.validateExecutionProfile,
      );
      this.database
        .prepare(
          `INSERT INTO scheduler_events (
            event_id, run_id, sequence, event_type, occurred_at,
            actor_json, idempotency_key, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          event.eventId,
          event.runId,
          event.sequence,
          event.type,
          event.occurredAt,
          JSON.stringify(event.actor),
          event.idempotencyKey,
          JSON.stringify(event.payload)
        );
      this.database.exec("COMMIT");
      this.localWriteVersion += 1;
      this.replays.set(input.runId, {
        rows: [...prior.rows, rowKey({
          event_id: event.eventId,
          run_id: event.runId,
          sequence: event.sequence,
          event_type: event.type,
          occurred_at: event.occurredAt,
          actor_json: JSON.stringify(event.actor),
          idempotency_key: event.idempotencyKey,
          payload_json: JSON.stringify(event.payload),
        })],
        validatedAt: prior.validatedAt,
        dataVersion: prior.dataVersion,
        localWriteVersion: this.localWriteVersion,
        events: [...prior.events, structuredClone(event)],
        projection: nextProjection,
      });
      return event;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  readRun(runId: string, afterSequence = 0): SchedulerEvent[] {
    return structuredClone(this.replayed(runId).events.filter((event) => event.sequence > afterSequence));
  }

  readProjection(runId: string): SchedulerProjection | undefined {
    const projection = this.replayed(runId).projection;
    return projection && structuredClone(projection);
  }

  readRunSnapshot(runId: string): {
    readonly events: readonly SchedulerEvent[];
    readonly projection: SchedulerProjection | undefined;
  } {
    const replay = this.replayed(runId);
    return { events: replay.events, projection: replay.projection };
  }

  /**
   * The run's validated events and projection. Every read and append used to decode and re-validate
   * the whole log; with the client polling events and the projection every second, that kept the
   * runner's event loop saturated and every evidence command waited behind it (tunnel run).
   * When neither this connection (`localWriteVersion`) nor another connection (`PRAGMA data_version`)
   * has committed since the last validated replay within `FULL_REPLAY_INTERVAL_MS`, the cached
   * replay is returned directly without re-scanning the table. Otherwise the raw rows are read,
   * unchanged prefixes keep their validated events, new rows are folded and validated, and any
   * rewritten row or aged replay falls back to a full replay.
   */
  private replayed(runId: string, inTransaction = false): RunReplay {
    if (!inTransaction) this.database.exec("BEGIN DEFERRED");
    try {
      // Acquire a consistent MVCC read snapshot before reading PRAGMA data_version so the
      // version check and row scan observe the exact same committed state.
      this.database.prepare("SELECT 1 FROM scheduler_events LIMIT 1").get();
      const versionRow = this.database.prepare("PRAGMA data_version").get() as
        | { readonly data_version?: number }
        | undefined;
      const currentDataVersion = Number(versionRow?.data_version ?? -1);
      const cached = this.replays.get(runId);
      if (
        cached &&
        cached.dataVersion === currentDataVersion &&
        cached.localWriteVersion === this.localWriteVersion &&
        Date.now() - cached.validatedAt < FULL_REPLAY_INTERVAL_MS
      ) {
        if (!inTransaction) this.database.exec("COMMIT");
        return cached;
      }
      const rows = this.database
        .prepare("SELECT * FROM scheduler_events WHERE run_id = ? ORDER BY sequence")
        .all(runId) as unknown as EventRow[];
      const keys = rows.map(rowKey);
      this.replays.delete(runId);
      if (
        cached && Date.now() - cached.validatedAt < FULL_REPLAY_INTERVAL_MS &&
        keys.length >= cached.rows.length && cached.rows.every((key, index) => key === keys[index])
      ) {
        const added = rows.slice(cached.rows.length).map(decode);
        let projection = cached.projection;
        for (const event of added) {
          const next = reduceSchedulerEventForReplay(projection, event);
          validateSchedulerEvent(projection, event, this.evidenceStore, this.artifacts, this.validateCleanupReceipt, this.validateExecutionProfile);
          projection = next;
        }
        const extended: RunReplay = {
          rows: keys,
          validatedAt: cached.validatedAt,
          dataVersion: currentDataVersion,
          localWriteVersion: this.localWriteVersion,
          events: added.length ? [...cached.events, ...added] : cached.events,
          projection,
        };
        this.replays.set(runId, extended);
        if (!inTransaction) this.database.exec("COMMIT");
        return extended;
      }
      const events = rows.map(decode);
      const projection = replaySchedulerEvents(
        events,
        this.evidenceStore,
        this.artifacts,
        this.validateCleanupReceipt,
        this.validateExecutionProfile,
      );
      const replay: RunReplay = {
        rows: keys,
        validatedAt: Date.now(),
        dataVersion: currentDataVersion,
        localWriteVersion: this.localWriteVersion,
        events,
        projection,
      };
      this.replays.set(runId, replay);
      if (!inTransaction) this.database.exec("COMMIT");
      return replay;
    } catch (error) {
      if (!inTransaction) {
        try { this.database.exec("ROLLBACK"); } catch {}
      }
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }
}

function sameLegacyGuidanceSubmissionReplay(
  existing: SchedulerEvent,
  input: NewSchedulerEvent,
): boolean {
  if (
    existing.type !== "user.guidance_submitted" ||
    input.type !== "user.guidance_submitted" ||
    existing.payload.interruptionProtocolVersion !== undefined ||
    input.payload.interruptionProtocolVersion !== 1
  ) {
    return false;
  }
  const { interruptionProtocolVersion: _ignored, ...currentPayload } = input.payload;
  return JSON.stringify(existing.payload) === JSON.stringify(currentPayload);
}

function sameGenerationPayload(
  payload: Record<string, unknown>,
  current: NonNullable<NonNullable<SchedulerProjection["finalVerification"]>["current"]>,
): boolean {
  return payload.taskId === current.taskId &&
    payload.generationId === current.generationId &&
    payload.targetRevision === current.targetRevision &&
    payload.planVersion === current.planVersion &&
    canonicalJson(payload.plan) === canonicalJson(current.plan);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function replaySchedulerEvents(
  events: readonly SchedulerEvent[],
  evidenceStore?: EvidenceStore,
  artifacts?: Pick<ArtifactStore, "verifySync">,
  validateCleanupReceipt?: SqliteSchedulerStoreOptions["validateCleanupReceipt"],
  validateExecutionProfile?: SqliteSchedulerStoreOptions["validateExecutionProfile"],
): SchedulerProjection | undefined {
  let projection: SchedulerProjection | undefined;
  for (const event of events) {
    const next = reduceSchedulerEventForReplay(projection, event);
    validateSchedulerEvent(
      projection,
      event,
      evidenceStore,
      artifacts,
      validateCleanupReceipt,
      validateExecutionProfile,
    );
    projection = next;
  }
  return projection;
}

function validateSchedulerEvent(
  projection: SchedulerProjection | undefined,
  event: SchedulerEvent,
  evidenceStore?: EvidenceStore,
  artifacts?: Pick<ArtifactStore, "verifySync">,
  validateCleanupReceipt?: SqliteSchedulerStoreOptions["validateCleanupReceipt"],
  validateExecutionProfile?: SqliteSchedulerStoreOptions["validateExecutionProfile"],
): void {
  if (requiresAuthoritativeEvidenceStore(projection, event) && !evidenceStore) {
    throw new Error(
      "An authoritative evidence store is required for acceptance evidence events.",
    );
  }
  if (evidenceStore) {
    validateSchedulerEvidenceEvent(projection, event, evidenceStore);
  }
  if (event.type === "repair.approach_decided" && event.payload.contentPolicyVersion !== undefined) {
    if (!evidenceStore || !artifacts || !projection) throw new Error("Repair content policy requires authoritative stores.");
    const issue = projection.repairIssues?.[String(event.payload.issueId)];
    const ids = [...(event.payload.diagnosticSet as string[]), ...(event.payload.evidenceIds as string[]), ...(issue?.approaches.flatMap((entry) => [...entry.diagnosticSet, ...entry.evidenceIds, ...entry.failureEvidenceIds]) ?? [])];
    const actual = resolveEvidenceContent(evidenceStore, artifacts, event.runId, ids);
    const claimed = event.payload.evidenceContentDigests;
    if (!claimed || typeof claimed !== "object" || Array.isArray(claimed) || Object.keys(actual).length !== Object.keys(claimed).length || Object.entries(actual).some(([id, digest]) => (claimed as Record<string, unknown>)[id] !== digest)) throw new Error("Forged or unresolved repair content authority.");
  }
  const artifactHashes = finalVerificationEventArtifactHashes(event);
  if (artifactHashes.length > 0 && !artifacts) {
    throw new Error("An ArtifactStore is required for final-verification evidence artifacts.");
  }
  for (const hash of artifactHashes) artifacts!.verifySync(hash);
  if (event.type === "final_verification.generation_created") {
    if (!validateExecutionProfile) {
      throw new Error(
        "A runner-owned execution-profile authority is required for final verification.",
      );
    }
    validateExecutionProfile({
      runId: event.runId,
      targetRevision: requiredEventString(event.payload, "targetRevision"),
      profile: event.payload.executionProfile as FinalVerificationExecutionProfile,
    });
  }
  if (event.type === "final_verification.cleanup_succeeded") {
    const current = projection?.finalVerification?.current;
    if (current?.cleanup?.status === "started" && (current.submissionResult || current.failure)) {
      if (!validateCleanupReceipt) {
        throw new Error("An authentic owned cleanup receipt validator is required.");
      }
      validateCleanupReceipt({
        runId: event.runId,
        generationId: requiredEventString(event.payload, "generationId"),
        taskId: requiredEventString(event.payload, "taskId"),
        targetRevision: requiredEventString(event.payload, "targetRevision"),
        ...(typeof event.payload.diagnosticsPath === "string"
          ? { diagnosticsPath: event.payload.diagnosticsPath }
          : {}),
        requiresDiagnostics: current.failure !== undefined,
      });
    }
  }
}

function requiredEventString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required.`);
  return value;
}

function requiresAuthoritativeEvidenceStore(
  projection: SchedulerProjection | undefined,
  event: SchedulerEvent,
): boolean {
  if (!projection) return false;
  // T6a: command outcomes of deliverable reviews and boundary checks must
  // resolve to durable evidence.
  if (event.type === "repair.approach_decided" && event.payload.contentPolicyVersion !== undefined) return true;
  if (event.type === "delivery.boundary_checked") return true;
  if (event.type === "delivery.depth_recorded") return true;
  if (event.type === "delivery.test_integrity_baseline_recorded") return true;
  if (event.type === "delivery.findings_recorded") {
    const depth = event.payload.depth;
    return typeof depth === "object" && depth !== null && !Array.isArray(depth) &&
      ((depth as Record<string, unknown>).affectedTests !== undefined ||
        (depth as Record<string, unknown>).probe !== undefined);
  }
  if (event.type === "user.guidance_acknowledged") {
    const resolution = event.payload.resolution;
    return typeof resolution === "object" &&
      resolution !== null &&
      !Array.isArray(resolution) &&
      (resolution as Record<string, unknown>).type === "no_plan_change";
  }
  if (
    event.type !== "task.transitioned" &&
    event.type !== "review.requested" &&
    event.type !== "review.decided" &&
    event.type !== "verifier.verdict_submitted" &&
    event.type !== "final_verification.review_decided" &&
    event.type !== "final_verification.repairs_planned" &&
    event.type !== "final_verification.check_completed" &&
    event.type !== "final_verification.submitted"
  ) {
    return false;
  }
  if (event.type === "verifier.verdict_submitted") return true;
  if (event.type === "task.transitioned" && event.payload.status !== "submitted") {
    return false;
  }
  if (event.type === "final_verification.review_decided") {
    return Array.isArray(event.payload.categoryReviews);
  }
  if (event.type === "final_verification.repairs_planned") return true;
  if (event.type === "final_verification.check_completed") {
    const result = event.payload.result;
    return typeof result === "object" && result !== null &&
      (Array.isArray((result as Record<string, unknown>).evidenceIds) ||
        Array.isArray((result as Record<string, unknown>).facts));
  }
  if (event.type === "final_verification.submitted") return true;
  const taskId = event.payload.taskId;
  return (
    typeof taskId === "string" &&
    taskId.length > 0 &&
    projection.tasks[taskId]?.acceptanceCriteria !== undefined
  );
}

/** Every stored column of a row, exactly: any rewrite of a row changes its key. */
function rowKey(row: EventRow): string {
  return JSON.stringify([row.event_id, row.run_id, row.sequence, row.event_type, row.occurred_at, row.actor_json, row.idempotency_key, row.payload_json]);
}

function decode(row: EventRow): SchedulerEvent {
  try {
    return {
      eventId: row.event_id,
      runId: row.run_id,
      sequence: row.sequence,
      type: row.event_type,
      occurredAt: row.occurred_at,
      actor: JSON.parse(row.actor_json) as SchedulerActor,
      idempotencyKey: row.idempotency_key,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    };
  } catch (error) {
    throw new Error(`Scheduler event ${row.event_id} contains invalid JSON.`, {
      cause: error,
    });
  }
}
