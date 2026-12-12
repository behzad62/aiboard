import type { AgentActor } from "./agent-contracts.js";
import type { ProcessCleanupStatus } from "./execution-safety-contracts.js";
import type {
  EvidenceApplicabilityDecision,
  ValidationObservation,
} from "./planning-contracts.js";

export interface CommandEvidenceFact {
  kind: "command";
  /** V2: original native result and exact trusted launch tuple, absent historically. */
  executionSnapshot?: import("./command-evidence-reuse.js").CommandExecutionSnapshot;
  /** Original same-run observed evidence; this row represents no new execution. */
  reused_from?: string;
  workingTreeIdentity?: import("./command-evidence-identity.js").WorkingTreeIdentity;
  childEnvironmentAudit?: import("./child-environment.js").ChildEnvironmentAudit;
  childEnvironmentIdentity?: import("./command-evidence-identity.js").ChildEnvironmentIdentity;
  label: string;
  command: string;
  args: string[];
  cwd: string;
  startedAt: string;
  finishedAt: string;
  /** Elapsed command execution and verified cleanup, measured around the executor. */
  executionDurationMs?: number;
  /** Elapsed from the first tree capture through storage of the command's output artifacts. */
  evidenceDurationMs?: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  outputLossy?: boolean;
  errorCode?: string;
  cleanup?: ProcessCleanupStatus;
  enforcement?: "write_confinement_exact_grant" | "unconfined_explicit_full";
  disclosure?: "provider_specific_not_universal_boundary" | "unconfined_explicit_full";
  providerId?: string;
  stdoutArtifactHash: string;
  stderrArtifactHash: string;
  repositoryRevision?: string;
  /**
   * VF6: files the command was asked to keep (screenshots, reports, logs), stored as artifacts after
   * it exited, plus the requested paths that matched nothing. Absent on records from older Runners
   * and on commands that named no outputs.
   */
  outputs?: import("./command-output-files.js").CommandOutputCapture;
  /**
   * CW6: who asked for the run, when it was not the actor's own call. `runner_rerun_of_cli_claim`: the Runner re-ran
   * a check a CLI worker reported, as that worker (CLI workers plan §3.6). Absent on every other command.
   */
  source?: CommandEvidenceSource;
}

export const RUNNER_RERUN_OF_CLI_CLAIM = "runner_rerun_of_cli_claim";
export type CommandEvidenceSource = typeof RUNNER_RERUN_OF_CLI_CLAIM;

export interface BrowserSnapshotEvidenceFact {
  kind: "browser_snapshot";
  label: string;
  url: string;
  title: string;
  capturedAt: string;
  htmlArtifactHash: string;
  htmlBytes: number;
  truncated: boolean;
}

export interface BrowserScreenshotEvidenceFact {
  kind: "browser_screenshot";
  label: string;
  capturedAt: string;
  screenshotArtifactHash: string;
  mediaType: "image/png";
  byteLength: number;
}

export interface BrowserEventsEvidenceFact {
  kind: "browser_events";
  label: string;
  capturedAt: string;
  eventsArtifactHash: string;
  consoleEventCount: number;
  consoleErrorCount: number;
  networkEventCount: number;
  networkFailureCount: number;
}

export type EvidenceFact =
  | CommandEvidenceFact
  | BrowserSnapshotEvidenceFact
  | BrowserScreenshotEvidenceFact
  | BrowserEventsEvidenceFact;

export function evidenceFactArtifactHashes(fact: EvidenceFact): string[] {
  switch (fact.kind) {
    case "command":
      // Output files are artifacts of the same record, so criterion links and reviews may cite them.
      return [fact.stdoutArtifactHash, fact.stderrArtifactHash, ...commandOutputHashes(fact)];
    case "browser_snapshot":
      return [fact.htmlArtifactHash];
    case "browser_screenshot":
      return [fact.screenshotArtifactHash];
    case "browser_events":
      return [fact.eventsArtifactHash];
  }
}

export function commandEvidenceElapsedMs(fact: CommandEvidenceFact): number | undefined {
  if (fact.reused_from) return undefined;
  const duration = fact.evidenceDurationMs;
  if (duration !== undefined && Number.isSafeInteger(duration) && duration >= 0) return duration;
  const elapsed = Date.parse(fact.finishedAt) - Date.parse(fact.startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
}

export function commandEvidenceExecutionMs(fact: CommandEvidenceFact): number | undefined {
  const duration = fact.executionDurationMs;
  return !fact.reused_from && duration !== undefined && Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined;
}

export function evidenceFactSummary(fact: EvidenceFact): string {
  switch (fact.kind) {
    case "command": {
      // T10 (M7): name the check (label), the argv, and the true outcome so
      // the Architect can tell a test run from a lint run without
      // re-inspection. Timeouts and signals are not "exited null".
      const total = commandEvidenceElapsedMs(fact);
      const execution = commandEvidenceExecutionMs(fact);
      const elapsed = execution ?? total;
      let timing = "";
      if (elapsed !== undefined && (total ?? elapsed) >= 60_000) {
        timing = ` after ${Math.round(elapsed / 1_000)} s ${execution === undefined ? "total" : "of execution"}`;
        if (execution !== undefined && total !== undefined && total - execution >= 1_000) {
          timing += ` (${Math.round(total / 1_000)} s including evidence capture)`;
        }
      }
      return `${fact.label}: ${[fact.command, ...fact.args].join(" ").slice(0, 120)} → ${fact.timedOut ? "timed out" : fact.signal ? `signal ${fact.signal}` : `exit ${fact.exitCode}`}${timing}${commandOutputsSummary(fact)}${fact.source === RUNNER_RERUN_OF_CLI_CLAIM ? "; the Runner's re-run of a CLI worker's check" : ""}`;
    }
    case "browser_snapshot":
      return `browser snapshot "${fact.title}" at ${fact.url}`;
    case "browser_screenshot":
      return `browser screenshot (${fact.byteLength} bytes)`;
    case "browser_events":
      return `browser events: ${fact.consoleErrorCount} console errors, ${fact.networkFailureCount} network failures`;
  }
}

/** Output file hashes of a command fact; tolerant of records written before VF6. */
function commandOutputHashes(fact: { outputs?: { files?: ReadonlyArray<{ artifactHash: string }> } }): string[] {
  return Array.isArray(fact.outputs?.files) ? fact.outputs.files.map((file) => file.artifactHash) : [];
}

function commandOutputsSummary(fact: CommandEvidenceFact): string {
  const outputs = fact.outputs;
  if (!outputs || !Array.isArray(outputs.files)) return "";
  if (outputs.notCaptured) return "; outputs not captured";
  const images = outputs.files.filter((file) => ["image/png", "image/jpeg", "image/webp"].includes(file.mediaType)).length;
  const missing = Array.isArray(outputs.missing) ? outputs.missing.length : 0;
  return `; ${outputs.files.length} output file${outputs.files.length === 1 ? "" : "s"}${images ? ` (${images} image${images === 1 ? "" : "s"})` : ""}${missing ? `, ${missing} missing` : ""}`;
}

export interface EvidenceRecord {
  id: string;
  runId: string;
  taskId: string;
  actor: AgentActor;
  status: "observed";
  fact: EvidenceFact;
  createdAt: string;
  idempotencyKey: string;
  /** Attempt identity for new records; omitted on legacy evidence rows. */
  attempt?: number;
}

export interface RecordEvidenceInput {
  runId: string;
  taskId: string;
  actor: AgentActor;
  fact: EvidenceFact;
  createdAt: string;
  idempotencyKey: string;
  attempt?: number;
}

export interface ListEvidenceInput {
  runId: string;
  taskId?: string;
  /**
   * With `taskId`: only that attempt's records, and the newest `limit` of them (still oldest first), so a long task
   * never pushes its latest attempt's records past the limit.
   */
  attempt?: number;
  /** Return the newest page in chronological order. The cursor belongs to the requested run and task scope. */
  newest?: { beforeEvidenceId?: string };
  limit?: number;
}

export interface GetEvidenceByIdsInput {
  runId: string;
  ids: readonly string[];
  taskId?: string;
}

export interface EvidenceStore {
  record(input: RecordEvidenceInput): EvidenceRecord;
  list(input: ListEvidenceInput): EvidenceRecord[];
  /** Resolve only the requested immutable IDs; missing IDs are omitted. */
  getByIds(input: GetEvidenceByIdsInput): EvidenceRecord[];
  close(): void;
}

// ---------------------------------------------------------------------------
// T5 (P6.6): durable validation observations and applicability decisions.
// Additive only: the EvidenceStore interface above is unchanged so every
// existing fake/consumer keeps compiling and existing tests stay green.
// New code requiring observation/applicability storage depends on
// ExtendedEvidenceStore instead.
// ---------------------------------------------------------------------------

/**
 * T5 acceptance-identity envelope: the fields acceptance needs after a
 * restart that live alongside (not inside) T1's frozen ValidationObservation
 * (capability fingerprint, dirty-content digest, artifact hashes, skip
 * rationale). Config/dependency fingerprints and per-assertion lists already
 * live inside the frozen observation.
 */
export interface ValidationObservationEnvelope {
  capabilityFingerprint: string;
  uncommittedContentDigest?: string;
  artifactHashes: readonly string[];
  skipRationale?: string;
}

export interface StoredValidationObservation extends Partial<ValidationObservationEnvelope> {
  id: string;
  runId: string;
  observation: ValidationObservation;
  createdAt: string;
  idempotencyKey: string;
}

export interface RecordObservationInput extends Partial<ValidationObservationEnvelope> {
  runId: string;
  observation: ValidationObservation;
  /** Required: acceptance re-runs from durable state after a restart. */
  capabilityFingerprint: string;
  /** Required: substituted-artifact checks need them after a restart. */
  artifactHashes: readonly string[];
  createdAt: string;
  idempotencyKey: string;
}

export interface ListObservationsInput {
  runId: string;
  limit?: number;
}

export interface StoredApplicabilityDecision {
  id: string;
  runId: string;
  decision: EvidenceApplicabilityDecision;
  createdAt: string;
  idempotencyKey: string;
}

export interface RecordApplicabilityInput {
  runId: string;
  decision: EvidenceApplicabilityDecision;
  createdAt: string;
  idempotencyKey: string;
}

export interface ListApplicabilityInput {
  runId: string;
  limit?: number;
}

export interface ExtendedEvidenceStore extends EvidenceStore {
  recordObservation(input: RecordObservationInput): StoredValidationObservation;
  listObservations(input: ListObservationsInput): StoredValidationObservation[];
  recordApplicability(input: RecordApplicabilityInput): StoredApplicabilityDecision;
  listApplicability(input: ListApplicabilityInput): StoredApplicabilityDecision[];
}
