import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabaseLocation } from "./windows-path-limits.mjs";

import type { AgentActor, AgentMessage, AssistantBlock } from "./agent-contracts.js";
import type { AgentLoopCheckpoint } from "./agent-loop.js";
import type {
  AgentSessionEvent,
  AgentSessionEventType,
  AgentSessionProjection,
  AgentTranscriptPage,
  CreateAgentSession,
} from "./agent-session-store.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { ChangeSet } from "./change-set.js";
import type { HistoricalReadProvenance } from "./historical-read-provenance.js";
import { verdictTranscriptText } from "./transcript-verdicts.js";

interface EventRow {
  sequence: number;
  session_id: string;
  event_type: AgentSessionEventType;
  occurred_at: string;
  idempotency_key: string;
  payload_json: string;
  artifact_hash: string | null;
}

interface CheckpointRow {
  sequence: number;
  occurred_at: string;
  idempotency_key: string;
  payload_json: string;
  artifact_hash: string | null;
}

interface CompactedCheckpointRow {
  occurred_at: string;
  payload_json: string;
  artifact_hash: string;
}

interface TranscriptRow {
  id: string;
  session_id: string;
  actor_json: string;
  sequence: number;
  ordinal: number;
  occurred_at: string;
  text: string;
}

interface RetainedCheckpoint {
  sessionId: string;
  sequence: number;
  artifactHash: string;
}

interface HistoricalTranscriptAnalysis {
  turns: AgentTranscriptPage["turns"];
  cursor: number;
  provenance: HistoricalReadProvenance;
}

export interface SqliteAgentSessionStoreOptions {
  /** Opens an existing durable store without schema or transcript-projection writes. */
  readOnly?: boolean;
  /** Return true only after global proof and idempotent physical deletion complete. */
  deleteArtifactIfGloballyUnreachable?: (hash: string) => Promise<boolean>;
}

export class SqliteAgentSessionStore {
  private readonly database: DatabaseSync;
  private readonly readOnly: boolean;
  private readonly historicalTranscriptAnalyses = new Map<
    string,
    Promise<HistoricalTranscriptAnalysis>
  >();

  constructor(
    databasePath: string,
    private readonly artifacts: ArtifactStore,
    private readonly options: SqliteAgentSessionStoreOptions = {}
  ) {
    this.readOnly = options.readOnly ?? false;
    if (!this.readOnly) mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new DatabaseSync(sqliteDatabaseLocation(databasePath), { readOnly: this.readOnly });
    if (this.readOnly) return;
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS agent_session_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        artifact_hash TEXT,
        UNIQUE(session_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_session_events
      ON agent_session_events(session_id, sequence);
      CREATE TABLE IF NOT EXISTS agent_transcript_checkpoints (
        sequence INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_transcript_checkpoints_run
      ON agent_transcript_checkpoints(run_id, sequence);
      CREATE TABLE IF NOT EXISTS agent_transcript_turns (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_transcript_turns_run
      ON agent_transcript_turns(run_id, sequence, ordinal);
      CREATE TABLE IF NOT EXISTS agent_artifact_cleanup (
        hash TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS agent_compacted_checkpoint_idempotency (
        session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        PRIMARY KEY(session_id, idempotency_key)
      );
    `);
  }

  async create(input: CreateAgentSession): Promise<void> {
    this.append(
      input.sessionId,
      "session.created",
      input.occurredAt,
      `create:${input.sessionId}`,
      { runId: input.runId, actor: input.actor }
    );
  }

  async checkpoint(
    sessionId: string,
    checkpoint: AgentLoopCheckpoint,
    occurredAt: string
  ): Promise<void> {
    if (!this.hasSession(sessionId)) {
      throw new Error(`Unknown agent session ${sessionId}.`);
    }
    const bytes = Buffer.from(JSON.stringify(checkpoint));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const idempotencyKey = `checkpoint:${hash}`;
    const payload = { turns: checkpoint.turns };
    if (
      this.isCompactedCheckpointReplay(
        sessionId,
        idempotencyKey,
        JSON.stringify(payload),
        hash
      )
    ) {
      return;
    }
    const artifact = await this.artifacts.put(
      bytes,
      "application/json",
      `Agent checkpoint ${sessionId}`
    );
    this.append(
      sessionId,
      "session.checkpointed",
      occurredAt,
      idempotencyKey,
      payload,
      artifact.hash,
      checkpoint.messages
    );
  }

  suspend(
    sessionId: string,
    reason: string,
    error: string | undefined,
    occurredAt: string
  ): void {
    this.append(
      sessionId,
      "session.suspended",
      occurredAt,
      `suspend:${reason}:${error ?? ""}`,
      { reason, ...(error ? { error } : {}) }
    );
  }

  async submit(
    sessionId: string,
    changeSet: ChangeSet,
    occurredAt: string
  ): Promise<void> {
    const artifact = await this.artifacts.put(
      Buffer.from(JSON.stringify(changeSet)),
      "application/json",
      `Change set ${changeSet.id}`
    );
    this.append(
      sessionId,
      "session.submitted",
      occurredAt,
      `submit:${changeSet.id}`,
      { changeSetId: changeSet.id },
      artifact.hash
    );
  }

  complete(sessionId: string, occurredAt: string): void {
    this.append(
      sessionId,
      "session.completed",
      occurredAt,
      "complete",
      {}
    );
  }

  async load(sessionId: string): Promise<AgentSessionProjection> {
    const events = this.events(sessionId);
    if (events.length === 0) throw new Error(`Unknown agent session ${sessionId}.`);
    const created = events[0];
    if (created.type !== "session.created") {
      throw new Error(`Agent session ${sessionId} does not begin with session.created.`);
    }
    const actor = created.payload.actor as AgentActor;
    const projection: AgentSessionProjection = {
      sessionId,
      runId: requiredString(created.payload, "runId"),
      actor,
      status: "active",
      lastSequence: created.sequence,
    };
    for (const event of events.slice(1)) {
      projection.lastSequence = event.sequence;
      if (event.type === "session.checkpointed") {
        if (!event.artifactHash) throw new Error(`Checkpoint event ${event.sequence} has no artifact.`);
        await this.artifacts.verify(event.artifactHash);
        projection.checkpoint = JSON.parse(
          (await this.artifacts.get(event.artifactHash)).toString("utf8")
        ) as AgentLoopCheckpoint;
        projection.status = "active";
        delete projection.suspensionReason;
        delete projection.error;
      } else if (event.type === "session.suspended") {
        projection.status = "suspended";
        projection.suspensionReason = requiredString(event.payload, "reason");
        projection.error =
          typeof event.payload.error === "string" ? event.payload.error : undefined;
      } else if (event.type === "session.submitted") {
        projection.status = "submitted";
        delete projection.suspensionReason;
        delete projection.error;
        projection.changeSetId = requiredString(event.payload, "changeSetId");
        if (!event.artifactHash) {
          throw new Error(`Submitted session event ${event.sequence} has no change set.`);
        }
        await this.artifacts.verify(event.artifactHash);
        projection.changeSet = JSON.parse(
          (await this.artifacts.get(event.artifactHash)).toString("utf8")
        ) as ChangeSet;
      } else if (event.type === "session.completed") {
        projection.status = "completed";
        delete projection.suspensionReason;
        delete projection.error;
      }
    }
    return projection;
  }

  events(sessionId: string): AgentSessionEvent[] {
    return (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE session_id = ? ORDER BY sequence ASC`
        )
        .all(sessionId) as unknown as EventRow[]
    ).map(decodeEvent);
  }

  async listRun(runId: string): Promise<AgentSessionProjection[]> {
    const created = (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE event_type = 'session.created' ORDER BY session_id ASC`
        )
        .all() as unknown as EventRow[]
    )
      .map(decodeEvent)
      .filter((event) => event.payload.runId === runId);
    return await Promise.all(created.map((event) => this.load(event.sessionId)));
  }

  /**
   * Lightweight SQLite-only summary of every session in `runId` for observability.
   * Avoids reading, SHA-256 verifying, and JSON-parsing hundreds of megabytes of checkpoint
   * artifacts on every UI poll while preserving exact field parity with `listRun()`.
   */
  listRunSummaries(runId: string): Array<{
    sessionId: string;
    runId: string;
    actor: AgentActor;
    status: AgentSessionProjection["status"];
    turns: number;
    suspensionReason?: string;
    error?: string;
    changeSetId?: string;
    lastSequence: number;
  }> {
    const rows = (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           ORDER BY sequence ASC`
        )
        .all() as unknown as EventRow[]
    ).map(decodeEvent);
    const summaries = new Map<
      string,
      {
        sessionId: string;
        runId: string;
        actor: AgentActor;
        status: AgentSessionProjection["status"];
        turns: number;
        suspensionReason?: string;
        error?: string;
        changeSetId?: string;
        lastSequence: number;
      }
    >();
    for (const event of rows) {
      if (event.type === "session.created") {
        if (event.payload.runId !== runId) continue;
        summaries.set(event.sessionId, {
          sessionId: event.sessionId,
          runId,
          actor: { ...(event.payload.actor as AgentActor) },
          status: "active",
          turns: 0,
          lastSequence: event.sequence,
        });
        continue;
      }
      const summary = summaries.get(event.sessionId);
      if (!summary) continue;
      summary.lastSequence = event.sequence;
      if (event.type === "session.checkpointed") {
        if (typeof event.payload.turns === "number" && Number.isFinite(event.payload.turns)) {
          summary.turns = event.payload.turns;
        }
        summary.status = "active";
        delete summary.suspensionReason;
        delete summary.error;
      } else if (event.type === "session.suspended") {
        summary.status = "suspended";
        summary.suspensionReason = requiredString(event.payload, "reason");
        if (typeof event.payload.error === "string") {
          summary.error = event.payload.error;
        } else {
          delete summary.error;
        }
      } else if (event.type === "session.submitted") {
        summary.status = "submitted";
        delete summary.suspensionReason;
        delete summary.error;
        summary.changeSetId = requiredString(event.payload, "changeSetId");
      } else if (event.type === "session.completed") {
        summary.status = "completed";
        delete summary.suspensionReason;
        delete summary.error;
      }
    }
    return [...summaries.values()].sort((left, right) =>
      left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0
    );
  }

  async transcript(runId: string, afterSequence = 0): Promise<AgentTranscriptPage> {
    if (this.readOnly) {
      const analysis = await this.historicalTranscriptAnalysis(runId);
      return {
        turns: analysis.turns.filter((turn) => turn.sequence > afterSequence),
        cursor: Math.max(afterSequence, analysis.cursor),
      };
    }
    await this.ensureTranscriptProjection(runId);
    const rows = this.database
      .prepare(
        `SELECT id, session_id, actor_json, sequence, ordinal, occurred_at, text
         FROM agent_transcript_turns
         WHERE run_id = ? AND sequence > ?
         ORDER BY sequence ASC, ordinal ASC, id ASC`
      )
      .all(runId, afterSequence) as unknown as TranscriptRow[];
    const latest = this.database
      .prepare(
        `SELECT MAX(sequence) AS sequence
         FROM agent_transcript_checkpoints WHERE run_id = ?`
      )
      .get(runId) as { sequence: number | null };
    return {
      turns: rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        actor: JSON.parse(row.actor_json) as AgentActor,
        sequence: row.sequence,
        ordinal: row.ordinal,
        occurredAt: row.occurred_at,
        text: row.text,
      })),
      cursor: Math.max(afterSequence, latest.sequence ?? 0),
    };
  }

  async compactRun(runId: string): Promise<void> {
    if (this.readOnly) throw new Error("A read-only agent session store cannot compact transcripts.");
    await this.ensureTranscriptProjection(runId);
    const sessionIds = this.createdEvents(runId).map((event) => event.sessionId);
    const retained: RetainedCheckpoint[] = [];
    const candidates = new Set<string>();
    const cleanupCandidates = new Set<string>();
    const checkpointsForSession = this.database.prepare(
      `SELECT sequence, occurred_at, idempotency_key, payload_json, artifact_hash
       FROM agent_session_events
       WHERE session_id = ? AND event_type = 'session.checkpointed'
       ORDER BY sequence DESC`
    );

    for (const sessionId of sessionIds) {
      const latest = (
        checkpointsForSession.all(sessionId) as unknown as CheckpointRow[]
      )[0];
      if (!latest) continue;
      if (!latest.artifact_hash) {
        throw new Error(`Checkpoint event ${latest.sequence} has no artifact.`);
      }
      await this.artifacts.verify(latest.artifact_hash);
      parseCheckpoint(await this.artifacts.get(latest.artifact_hash), latest.sequence);
      retained.push({
        sessionId,
        sequence: latest.sequence,
        artifactHash: latest.artifact_hash,
      });
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const expected of retained) {
        const current = (
          checkpointsForSession.all(expected.sessionId) as unknown as CheckpointRow[]
        )[0];
        if (
          !current ||
          current.sequence !== expected.sequence ||
          current.artifact_hash !== expected.artifactHash
        ) {
          throw new Error(
            `Agent session ${expected.sessionId} changed during compaction.`
          );
        }
      }
      const deleteCheckpoint = this.database.prepare(
        `DELETE FROM agent_session_events
         WHERE sequence = ? AND event_type = 'session.checkpointed'`
      );
      const preserveIdempotency = this.database.prepare(
        `INSERT INTO agent_compacted_checkpoint_idempotency (
          session_id, idempotency_key, occurred_at, payload_json, artifact_hash
        ) VALUES (?, ?, ?, ?, ?)`
      );
      for (const sessionId of sessionIds) {
        const checkpoints = checkpointsForSession.all(
          sessionId
        ) as unknown as CheckpointRow[];
        for (const checkpoint of checkpoints.slice(1)) {
          const compacted = this.compactedCheckpoint(
            sessionId,
            checkpoint.idempotency_key
          );
          if (compacted) {
            this.assertCompactedCheckpointMatches(
              sessionId,
              checkpoint.idempotency_key,
              compacted,
              checkpoint.payload_json,
              checkpoint.artifact_hash
            );
          } else {
            if (!checkpoint.artifact_hash) {
              throw new Error(
                `Checkpoint event ${checkpoint.sequence} has no artifact.`
              );
            }
            preserveIdempotency.run(
              sessionId,
              checkpoint.idempotency_key,
              checkpoint.occurred_at,
              checkpoint.payload_json,
              checkpoint.artifact_hash
            );
          }
          deleteCheckpoint.run(checkpoint.sequence);
          if (checkpoint.artifact_hash) candidates.add(checkpoint.artifact_hash);
        }
      }
      const artifactReference = this.database.prepare(
        `SELECT 1 FROM agent_session_events WHERE artifact_hash = ? LIMIT 1`
      );
      for (const hash of candidates) {
        if (!artifactReference.get(hash)) cleanupCandidates.add(hash);
      }
      const enqueueCleanup = this.database.prepare(
        `INSERT OR IGNORE INTO agent_artifact_cleanup (hash) VALUES (?)`
      );
      for (const hash of cleanupCandidates) enqueueCleanup.run(hash);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }

    await this.drainArtifactCleanup();
  }

  close(): void {
    this.database.close();
  }

  private append(
    sessionId: string,
    type: AgentSessionEventType,
    occurredAt: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
    artifactHash?: string,
    transcriptMessages?: readonly AgentMessage[]
  ): void {
    const payloadJson = JSON.stringify(payload);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE session_id = ? AND idempotency_key = ?`
        )
        .get(sessionId, idempotencyKey) as EventRow | undefined;
      if (!existing && type === "session.checkpointed" && artifactHash) {
        const compacted = this.compactedCheckpoint(sessionId, idempotencyKey);
        if (compacted) {
          this.assertCompactedCheckpointMatches(
            sessionId,
            idempotencyKey,
            compacted,
            payloadJson,
            artifactHash
          );
          this.database.exec("COMMIT");
          return;
        }
      }
      let eventSequence: number;
      if (existing) {
        if (
          existing.event_type !== type ||
          existing.payload_json !== payloadJson ||
          existing.artifact_hash !== (artifactHash ?? null)
        ) {
          throw new Error(
            `Agent session ${sessionId} idempotency conflict for ${idempotencyKey}.`
          );
        }
        eventSequence = existing.sequence;
      } else {
        const result = this.database
          .prepare(
            `INSERT INTO agent_session_events (
              session_id, event_type, occurred_at, idempotency_key,
              payload_json, artifact_hash
            ) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            sessionId,
            type,
            occurredAt,
            idempotencyKey,
            payloadJson,
            artifactHash ?? null
          );
        eventSequence = Number(result.lastInsertRowid);
      }
      if (transcriptMessages) {
        const created = this.database
          .prepare(
            `SELECT payload_json FROM agent_session_events
             WHERE session_id = ? AND event_type = 'session.created'
             ORDER BY sequence ASC LIMIT 1`
          )
          .get(sessionId) as { payload_json: string } | undefined;
        if (!created) throw new Error(`Unknown agent session ${sessionId}.`);
        const createdPayload = JSON.parse(created.payload_json) as Record<string, unknown>;
        this.insertTranscriptCheckpoint(
          eventSequence,
          requiredString(createdPayload, "runId"),
          sessionId,
          createdPayload.actor as AgentActor,
          existing?.occurred_at ?? occurredAt,
          transcriptMessages
        );
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private async ensureTranscriptProjection(runId: string): Promise<void> {
    const sessions = new Map(
      this.createdEvents(runId).map((event) => [
        event.sessionId,
        event.payload.actor as AgentActor,
      ])
    );
    const processed = new Set(
      (
        this.database
          .prepare(
            `SELECT sequence FROM agent_transcript_checkpoints WHERE run_id = ?`
          )
          .all(runId) as Array<{ sequence: number }>
      ).map((row) => row.sequence)
    );
    const pending: Array<{
      event: AgentSessionEvent;
      checkpoint: AgentLoopCheckpoint;
      actor: AgentActor;
    }> = [];
    const checkpoints = (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE event_type = 'session.checkpointed' ORDER BY sequence ASC`
        )
        .all() as unknown as EventRow[]
    )
      .map(decodeEvent)
      .filter(
        (event) => sessions.has(event.sessionId) && !processed.has(event.sequence)
      );
    for (const event of checkpoints) {
      if (!event.artifactHash) {
        throw new Error(`Checkpoint event ${event.sequence} has no artifact.`);
      }
      await this.artifacts.verify(event.artifactHash);
      pending.push({
        event,
        checkpoint: parseCheckpoint(
          await this.artifacts.get(event.artifactHash),
          event.sequence
        ),
        actor: sessions.get(event.sessionId)!,
      });
    }
    if (pending.length === 0) return;

    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const { event, checkpoint, actor } of pending) {
        this.insertTranscriptCheckpoint(
          event.sequence,
          runId,
          event.sessionId,
          actor,
          event.occurredAt,
          checkpoint.messages
        );
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async historicalTranscriptProvenance(runId: string): Promise<HistoricalReadProvenance> {
    if (!this.readOnly) return "durable";
    return (await this.historicalTranscriptAnalysis(runId)).provenance;
  }

  /**
   * Historical snapshots are immutable, so one complete analysis can serve
   * transcript pages and provenance without mutating the durable projection.
   */
  private historicalTranscriptAnalysis(runId: string): Promise<HistoricalTranscriptAnalysis> {
    const existing = this.historicalTranscriptAnalyses.get(runId);
    if (existing) return existing;
    const analysis = this.analyzeHistoricalTranscript(runId);
    this.historicalTranscriptAnalyses.set(runId, analysis);
    return analysis;
  }

  /**
   * Transcript tables are a replayable projection. Compaction can leave valid
   * projected checkpoints that no longer have source events, so completeness
   * requires every remaining authoritative checkpoint to be represented; it
   * does not require the two sequence sets to be identical. Missing current
   * turns are merged from checkpoint artifacts in memory.
   */
  private async analyzeHistoricalTranscript(runId: string): Promise<HistoricalTranscriptAnalysis> {
    if (!this.hasTable("agent_session_events")) {
      return { turns: [], cursor: 0, provenance: "unavailable" };
    }
    const sessions = new Map(
      this.createdEvents(runId).map((event) => [
        event.sessionId,
        event.payload.actor as AgentActor,
      ]),
    );
    if (sessions.size === 0) {
      return {
        turns: [],
        cursor: 0,
        provenance: this.hasTable("agent_transcript_checkpoints") &&
          this.hasTable("agent_transcript_turns")
          ? "durable"
          : "legacy_replay",
      };
    }
    const hasCheckpointProjection = this.hasTable("agent_transcript_checkpoints");
    const hasTurnProjection = this.hasTable("agent_transcript_turns");
    const projectedCheckpointSequences = new Set(
      hasCheckpointProjection
        ? (
            this.database
              .prepare(
                `SELECT sequence FROM agent_transcript_checkpoints
                 WHERE run_id = ? ORDER BY sequence ASC`,
              )
              .all(runId) as Array<{ sequence: number }>
          ).map((row) => row.sequence)
        : [],
    );
    const projectedTurns = hasTurnProjection
      ? (
          this.database
            .prepare(
              `SELECT id, session_id, actor_json, sequence, ordinal, occurred_at, text
               FROM agent_transcript_turns
               WHERE run_id = ? ORDER BY sequence ASC, ordinal ASC, id ASC`,
            )
            .all(runId) as unknown as TranscriptRow[]
        ).map(decodeTranscriptRow)
      : [];
    const merged = new Map(projectedTurns.map((turn) => [turn.id, turn]));
    const authoritative = (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE event_type = 'session.checkpointed' ORDER BY sequence ASC`,
        )
        .all() as unknown as EventRow[]
    )
      .map(decodeEvent)
      .filter((event) => sessions.has(event.sessionId));
    let complete = hasCheckpointProjection && hasTurnProjection;
    let cursor = projectedCheckpointSequences.size > 0
      ? Math.max(...projectedCheckpointSequences)
      : 0;
    for (const event of authoritative) {
      cursor = Math.max(cursor, event.sequence);
      if (!projectedCheckpointSequences.has(event.sequence)) complete = false;
      if (!event.artifactHash) {
        throw new Error(`Checkpoint event ${event.sequence} has no artifact.`);
      }
      await this.artifacts.verify(event.artifactHash);
      const checkpoint = parseCheckpoint(
        await this.artifacts.get(event.artifactHash),
        event.sequence,
      );
      checkpoint.messages.forEach((message, ordinal) => {
        const text = assistantText(message);
        if (text === undefined) return;
        const id = `${event.sessionId}:${message.id}`;
        const expected: AgentTranscriptPage["turns"][number] = {
          id,
          sessionId: event.sessionId,
          actor: sessions.get(event.sessionId)!,
          sequence: event.sequence,
          ordinal,
          occurredAt: event.occurredAt,
          text,
        };
        const projected = merged.get(id);
        const projectedMatches = projected !== undefined &&
          projected.sessionId === expected.sessionId &&
          projected.actor.role === expected.actor.role &&
          projected.actor.id === expected.actor.id &&
          projected.text === expected.text &&
          projected.sequence <= expected.sequence &&
          (projected.sequence !== expected.sequence ||
            (projected.ordinal === expected.ordinal &&
              projected.occurredAt === expected.occurredAt));
        if (!projectedMatches) {
          complete = false;
          merged.set(id, expected);
        }
      });
    }
    return {
      turns: [...merged.values()].sort((left, right) =>
        left.sequence - right.sequence ||
        left.ordinal - right.ordinal ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
      cursor,
      provenance: complete ? "durable" : "legacy_replay",
    };
  }

  private insertTranscriptCheckpoint(
    sequence: number,
    runId: string,
    sessionId: string,
    actor: AgentActor,
    occurredAt: string,
    messages: readonly AgentMessage[]
  ): void {
    this.database
      .prepare(
        `INSERT OR IGNORE INTO agent_transcript_checkpoints (sequence, run_id)
         VALUES (?, ?)`
      )
      .run(sequence, runId);
    const insertTurn = this.database.prepare(
      `INSERT OR IGNORE INTO agent_transcript_turns (
        id, run_id, session_id, actor_json, sequence, ordinal, occurred_at, text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const actorJson = JSON.stringify(actor);
    messages.forEach((message, ordinal) => {
      const text = assistantText(message);
      if (text === undefined) return;
      insertTurn.run(
        `${sessionId}:${message.id}`,
        runId,
        sessionId,
        actorJson,
        sequence,
        ordinal,
        occurredAt,
        text
      );
    });
  }

  /** True while compaction left an unreferenced artifact waiting on a global reachability proof. */
  hasPendingArtifactCleanup(): boolean {
    return Boolean(
      this.database
        .prepare(
          `SELECT 1 FROM agent_artifact_cleanup c
           WHERE NOT EXISTS (SELECT 1 FROM agent_session_events e WHERE e.artifact_hash = c.hash) LIMIT 1`
        )
        .get()
    );
  }

  private async drainArtifactCleanup(): Promise<void> {
    const deleteArtifact = this.options.deleteArtifactIfGloballyUnreachable;
    if (!deleteArtifact) return;
    const pending = this.database
      .prepare(`SELECT hash FROM agent_artifact_cleanup ORDER BY hash ASC`)
      .all() as Array<{ hash: string }>;
    const referenced = this.database.prepare(
      `SELECT 1 FROM agent_session_events WHERE artifact_hash = ? LIMIT 1`
    );
    const complete = this.database.prepare(
      `DELETE FROM agent_artifact_cleanup WHERE hash = ?`
    );
    for (const { hash } of pending) {
      if (referenced.get(hash)) continue;
      if (await deleteArtifact(hash)) complete.run(hash);
    }
  }

  private hasSession(sessionId: string): boolean {
    return Boolean(
      this.database
        .prepare(
          `SELECT 1 FROM agent_session_events
           WHERE session_id = ? AND event_type = 'session.created' LIMIT 1`
        )
        .get(sessionId)
    );
  }

  private isCompactedCheckpointReplay(
    sessionId: string,
    idempotencyKey: string,
    payloadJson: string,
    artifactHash: string
  ): boolean {
    const compacted = this.compactedCheckpoint(sessionId, idempotencyKey);
    if (!compacted) return false;
    this.assertCompactedCheckpointMatches(
      sessionId,
      idempotencyKey,
      compacted,
      payloadJson,
      artifactHash
    );
    return true;
  }

  private compactedCheckpoint(
    sessionId: string,
    idempotencyKey: string
  ): CompactedCheckpointRow | undefined {
    return this.database
      .prepare(
        `SELECT occurred_at, payload_json, artifact_hash
         FROM agent_compacted_checkpoint_idempotency
         WHERE session_id = ? AND idempotency_key = ?`
      )
      .get(sessionId, idempotencyKey) as CompactedCheckpointRow | undefined;
  }

  private assertCompactedCheckpointMatches(
    sessionId: string,
    idempotencyKey: string,
    compacted: CompactedCheckpointRow,
    payloadJson: string,
    artifactHash: string | null
  ): void {
    if (
      compacted.payload_json !== payloadJson ||
      compacted.artifact_hash !== artifactHash
    ) {
      throw new Error(
        `Agent session ${sessionId} idempotency conflict for ${idempotencyKey}.`
      );
    }
  }

  private createdEvents(runId: string): AgentSessionEvent[] {
    return (
      this.database
        .prepare(
          `SELECT sequence, session_id, event_type, occurred_at,
                  idempotency_key, payload_json, artifact_hash
           FROM agent_session_events
           WHERE event_type = 'session.created' ORDER BY session_id ASC`
        )
        .all() as unknown as EventRow[]
    )
      .map(decodeEvent)
      .filter((event) => event.payload.runId === runId);
  }

  private hasTable(tableName: string): boolean {
    return Boolean(
      this.database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        )
        .get(tableName),
    );
  }
}

function decodeEvent(row: EventRow): AgentSessionEvent {
  return {
    sequence: row.sequence,
    sessionId: row.session_id,
    type: row.event_type,
    occurredAt: row.occurred_at,
    idempotencyKey: row.idempotency_key,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    ...(row.artifact_hash ? { artifactHash: row.artifact_hash } : {}),
  };
}

function decodeTranscriptRow(row: TranscriptRow): AgentTranscriptPage["turns"][number] {
  return {
    id: row.id,
    sessionId: row.session_id,
    actor: JSON.parse(row.actor_json) as AgentActor,
    sequence: row.sequence,
    ordinal: row.ordinal,
    occurredAt: row.occurred_at,
    text: row.text,
  };
}

function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value) throw new Error(`Missing ${key}.`);
  return value;
}

function assistantText(message: AgentMessage): string | undefined {
  if (message.role !== "assistant") return undefined;
  if (typeof message.content === "string") {
    return message.content.length > 0 ? message.content : undefined;
  }
  if (!Array.isArray(message.content)) return undefined;
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const verdict = verdictTranscriptText(message.content as AssistantBlock[]);
  const combined = [text, verdict].filter((part) => part && part.length > 0).join("\n\n");
  return combined.length > 0 ? combined : undefined;
}

function parseCheckpoint(bytes: Uint8Array, sequence: number): AgentLoopCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    throw new Error(`Checkpoint event ${sequence} is invalid JSON.`, { cause: error });
  }
  if (!value || typeof value !== "object") {
    throw new Error(`Checkpoint event ${sequence} is malformed.`);
  }
  const checkpoint = value as Record<string, unknown>;
  if (
    !Array.isArray(checkpoint.messages) ||
    !checkpoint.messages.every(isAgentMessage) ||
    !Number.isSafeInteger(checkpoint.turns) ||
    (checkpoint.turns as number) < 0 ||
    !Array.isArray(checkpoint.seenCallIds) ||
    !checkpoint.seenCallIds.every((callId) => typeof callId === "string")
  ) {
    throw new Error(`Checkpoint event ${sequence} is malformed.`);
  }
  return value as AgentLoopCheckpoint;
}

function isAgentMessage(value: unknown): value is AgentMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return (
    typeof message.id === "string" &&
    ["system", "user", "assistant", "tool"].includes(String(message.role)) &&
    Object.hasOwn(message, "content")
  );
}
