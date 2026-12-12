import type { ToolCallBlock, ToolEffect } from "./agent-contracts.js";
import type { ArtifactStore } from "./artifact-store.js";
import { resolveEvidenceContent } from "./evidence-content.js";
import type { ToolInvocationLedger, ToolLedgerEvent } from "./tool-ledger.js";
import type { EvidenceStore } from "./evidence-store.js";
import { evidenceFactArtifactHashes, evidenceFactSummary } from "./evidence-store.js";
import { redactSensitiveText } from "./sensitive-redaction.js";

export type ReviewCitation = { path: string; line: number } | { evidenceId: string };
export interface ReviewReadFact {
  invocationKey: string;
  completedSequence: number;
  toolName: "fs.read" | "fs.search" | "inspect_evidence" | "artifact.read";
  path?: string;
  startLine?: number;
  endLine?: number;
  evidenceId?: string;
  artifactHash?: string;
}
export interface ReviewReadCapture {
  runId: string; taskId: string; reviewId: string; changeSetId: string; submissionAttempt: number;
  reviewerRuntimeId: string; reviewerModelIdentity: string; sessionId: string;
  reads: ReviewReadFact[];
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Complete reads of an artifact from one session's artifact.read results, including a file read in
 * consecutive chunks: the Architect read a 146 KB diff in five 30 KB chunks, every byte of it, and
 * was still refused for not having read the complete diff, in a loop (tunnel run). A chunk counts
 * only when its returned text is exactly the bytes it reports. The proof binds the last chunk read.
 */
function artifactReadTracker() {
  const chunks = new Map<string, { byteLength: number; ranges: Array<[number, number]>; key: string; sequence: number }>();
  return {
    /** Returns the hash when this result alone is a complete read; otherwise records it as a chunk. */
    add(meta: Record<string, unknown>, text: readonly string[], key: string, sequence: number): string | undefined {
      const hash = meta.hash;
      if (typeof hash !== "string" || meta.encoding !== "utf8" || !positive(meta.returnedBytes) || !positive(meta.byteLength) ||
        !Number.isSafeInteger(meta.offset) || (meta.offset as number) < 0 || text.length !== 1 || Buffer.byteLength(text[0]!) !== meta.returnedBytes) return undefined;
      if (meta.offset === 0 && meta.truncated === false && meta.returnedBytes === meta.byteLength) return hash;
      const entry = chunks.get(hash) ?? { byteLength: meta.byteLength as number, ranges: [], key, sequence };
      if (entry.byteLength !== meta.byteLength) return undefined;
      entry.ranges.push([meta.offset as number, (meta.offset as number) + (meta.returnedBytes as number)]);
      if (sequence >= entry.sequence) { entry.key = key; entry.sequence = sequence; }
      chunks.set(hash, entry);
      return undefined;
    },
    /** Hashes whose recorded chunks cover every byte, with the invocation that completed them. */
    covered(): Array<{ hash: string; key: string; sequence: number }> {
      const out: Array<{ hash: string; key: string; sequence: number }> = [];
      for (const [hash, entry] of chunks) {
        let reached = 0;
        for (const [start, end] of [...entry.ranges].sort((a, b) => a[0] - b[0])) {
          if (start > reached) break;
          reached = Math.max(reached, end);
        }
        if (reached >= entry.byteLength) out.push({ hash, key: entry.key, sequence: entry.sequence });
      }
      return out;
    },
  };
}
/** A review's own commands and the runner's delivery checks are recorded under delivery:<task>;
 * counting only the task's scope made them uncitable, and the verdict looped (tunnel run). */
const reviewScopes = (taskId: string): string[] => taskId.startsWith("delivery:") ? [taskId] : [taskId, `delivery:${taskId}`];
const inReviewScope = (itemTaskId: unknown, taskId: string): boolean => typeof itemTaskId === "string" && reviewScopes(taskId).includes(itemTaskId);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

function* completedReviewerTools(ledger: ToolInvocationLedger, binding: { runId: string; sessionId: string; reviewerRuntimeId: string }, effect: ToolEffect) {
  const starts = new Map<string, ToolLedgerEvent>();
  for (const event of ledger.listSession?.(binding.runId, binding.sessionId) ?? ledger.listRun(binding.runId)) {
    if (event.runId !== binding.runId || event.sessionId !== binding.sessionId) continue;
    if (event.type === "tool.started" || event.type === "tool.retry_started") {
      starts.set(event.key, event);
      continue;
    }
    const started = starts.get(event.key);
    const result = event.result;
    if (!started || !result || result.isError || started.sequence >= event.sequence || started.fingerprint !== event.fingerprint ||
        started.toolName !== result.toolName || started.effect !== effect || started.extensionId || started.outsideWorkspace ||
        started.actor?.role !== "verifier" || started.actor.id !== binding.reviewerRuntimeId) continue;
    yield { completed: event, started, result };
  }
}

interface ReviewCommandReference {
  evidenceId: string;
  summary: string;
  requestedTestNamePattern?: string;
}

export const MAX_VERDICT_RECHECK_ITEM_BYTES = 16_000;

export function extractRequestedTestNamePattern(
  fact: { exitCode: number | null; timedOut: boolean; signal: string | null; args: readonly string[] },
): string | undefined {
  const nameFlag = "--test-name-pattern";
  const index = fact.exitCode === 0 && !fact.timedOut && !fact.signal && fact.args.includes("--test")
    ? fact.args.findIndex((arg) => arg === nameFlag || arg.startsWith(`${nameFlag}=`))
    : -1;
  const pattern = index < 0 ? undefined : fact.args[index] === nameFlag
    ? fact.args[index + 1] : fact.args[index]!.slice(nameFlag.length + 1);
  return pattern && pattern.length <= 256 && redactSensitiveText(pattern) === pattern ? pattern : undefined;
}

/** Inspection references from the same interrupted review. They never substitute for a fresh verdict read. */
export function reviewCommandsForRetry(
  ledger: ToolInvocationLedger,
  binding: Pick<ReviewReadCapture, "runId" | "sessionId" | "reviewerRuntimeId" | "taskId">,
  evidence: EvidenceStore,
  artifacts: Pick<ArtifactStore, "verifySync">,
  headTree: string,
): ReviewCommandReference[] {
  const commands: ReviewCommandReference[] = [];
  const taskId = `delivery:${binding.taskId}`;
  for (const { started, result } of [...completedReviewerTools(ledger, binding, "external")].reverse()) {
    if (commands.length >= 12) break;
    if (result.toolName !== "run_evidence_command" || !started.callId) continue;
    const value = result.content.find((block) => block.type === "json")?.value;
    if (!record(value) || typeof value.id !== "string" || value.runId !== binding.runId || value.taskId !== taskId) continue;
    const row = evidence.getByIds({ runId: binding.runId, taskId, ids: [value.id] })[0];
    if (!row || row.id !== value.id || row.runId !== binding.runId || row.taskId !== taskId ||
        row.idempotencyKey !== `evidence:${binding.sessionId}:${started.callId}` ||
        row.actor.role !== "verifier" || row.actor.id !== binding.reviewerRuntimeId) continue;
    const fact = row.fact;
    if (fact.kind !== "command" || fact.reused_from || fact.cancelled || fact.cleanup?.state !== "verified_empty" ||
        fact.workingTreeIdentity?.status !== "known" || fact.workingTreeIdentity.treeId !== headTree) continue;
    try {
      resolveEvidenceContent(evidence, artifacts, binding.runId, [row.id]);
    } catch {
      continue;
    }
    const pattern = extractRequestedTestNamePattern(fact);
    commands.push({
      evidenceId: row.id,
      summary: evidenceFactSummary(fact).slice(0, 280),
      ...(pattern ? { requestedTestNamePattern: pattern } : {}),
    });
  }
  return commands.reverse();
}

export const VERDICT_RECHECK_PREFIX = "runner-verdict-read-";
const RECHECK_TOOLS = new Set(["inspect_evidence", "artifact.read", "fs.read"]);

/**
 * Select Pass 2's own settled run_evidence_command records so Pass 3 can recheck them
 * via inspect_evidence through the fresh verdict broker without re-calling inspect_evidence
 * turn by turn. Never grants citation authority on its own; only the rechecked verdict
 * broker result included in visibleRechecks counts.
 */
export function reviewCommandEvidenceForVerdict(
  ledger: ToolInvocationLedger,
  binding: Pick<ReviewReadCapture, "runId" | "sessionId" | "reviewerRuntimeId" | "taskId">,
  evidence: EvidenceStore,
  artifacts: Pick<ArtifactStore, "verifySync">,
  headTree?: string,
): Array<{ evidenceId: string; taskId: string; call: ToolCallBlock }> {
  const out: Array<{ evidenceId: string; taskId: string; call: ToolCallBlock }> = [];
  const seen = new Set<string>();
  const taskId = `delivery:${binding.taskId}`;
  for (const { completed, started, result } of [...completedReviewerTools(ledger, binding, "external")].reverse()) {
    if (result.toolName !== "run_evidence_command" || !started.callId) continue;
    const value = result.content.find((block) => block.type === "json")?.value;
    if (!record(value) || typeof value.id !== "string" || value.runId !== binding.runId || value.taskId !== taskId) continue;
    if (seen.has(value.id)) continue;
    const row = evidence.getByIds({ runId: binding.runId, taskId, ids: [value.id] })[0];
    if (!row || row.id !== value.id || row.runId !== binding.runId || row.taskId !== taskId ||
        row.idempotencyKey !== `evidence:${binding.sessionId}:${started.callId}` ||
        row.actor.role !== "verifier" || row.actor.id !== binding.reviewerRuntimeId) continue;
    const fact = row.fact;
    if (fact.kind !== "command" || fact.reused_from || fact.cancelled || fact.cleanup?.state !== "verified_empty") continue;
    if (headTree && (fact.workingTreeIdentity?.status !== "known" || fact.workingTreeIdentity.treeId !== headTree)) continue;
    try {
      resolveEvidenceContent(evidence, artifacts, binding.runId, [row.id]);
    } catch {
      continue;
    }
    seen.add(row.id);
    out.push({
      evidenceId: row.id,
      taskId,
      call: {
        type: "tool_call",
        callId: `${VERDICT_RECHECK_PREFIX}${completed.sequence}`,
        name: "inspect_evidence",
        arguments: { taskId, evidenceId: row.id },
      },
    });
  }
  return out;
}

/** Select bounded reads from a review session. Each result must match a new read
 * through the current verdict broker before it is shown or grants citation authority. */
export function reviewReadsForVerdict(ledger: ToolInvocationLedger, binding: Pick<ReviewReadCapture, "runId" | "sessionId" | "reviewerRuntimeId" | "taskId">,
  allowedArtifactHashes: ReadonlySet<string>, changedFiles: ReadonlySet<string>) {
  const selected = new Map<string, { fingerprint: string; sequence: number; call: ToolCallBlock; content: NonNullable<ToolLedgerEvent["result"]>["content"]; byteLength: number }>();
  for (const { completed, started, result } of completedReviewerTools(ledger, binding, "none")) {
    if (started.callId?.startsWith(VERDICT_RECHECK_PREFIX)) continue;
    if (result.content.some((block) => block.type !== "json" && block.type !== "text")) continue;
    if (!RECHECK_TOOLS.has(result.toolName)) continue;
    let fingerprint: unknown;
    try { fingerprint = JSON.parse(completed.fingerprint); } catch { continue; }
    if (!Array.isArray(fingerprint) || fingerprint.length !== 2) continue;
    const [name, args] = fingerprint;
    if (name !== result.toolName || !record(args)) continue;
    const value = result.content.find((block) => block.type === "json")?.value;
    if (name === "inspect_evidence" && (typeof args.evidenceId !== "string" || !Array.isArray(value) || value.length !== 1 ||
        !record(value[0]) || typeof value[0].id !== "string" || value[0].runId !== binding.runId || !inReviewScope(value[0].taskId, binding.taskId))) continue;
    if (name === "artifact.read" && (typeof args.hash !== "string" || !allowedArtifactHashes.has(args.hash) || !record(value) ||
        value.hash !== args.hash || value.truncated !== false || value.offset !== 0 || value.encoding !== "utf8")) continue;
    if (name === "fs.read" && (!record(value) || typeof value.path !== "string" || !changedFiles.has(value.path))) continue;
    const byteLength = Buffer.byteLength(JSON.stringify(result.content));
    if (byteLength > MAX_VERDICT_RECHECK_ITEM_BYTES) continue;
    if (!selected.has(completed.fingerprint)) {
      selected.set(completed.fingerprint, {
        fingerprint: completed.fingerprint,
        sequence: completed.sequence,
        call: { type: "tool_call", callId: `${VERDICT_RECHECK_PREFIX}${completed.sequence}`, name, arguments: args },
        content: result.content,
        byteLength,
      });
    }
  }
  const rank = (name: string) => name === "inspect_evidence" ? 0 : name === "artifact.read" ? 1 : 2;
  return [...selected.values()]
    .sort((a, b) => rank(a.call.name) - rank(b.call.name) || b.sequence - a.sequence)
    .map(({ fingerprint, call, content, byteLength }) => ({ fingerprint, call, content, byteLength }));
}

/** Derive authority exclusively from successful completed native tool results.
 * The returned content, rather than requested ranges, bounds a location read.
 * Large/opaque outputs and partial artifacts conservatively grant no authority.
 */
export function captureReviewReads(ledger: ToolInvocationLedger, binding: Omit<ReviewReadCapture, "reads">, evidence?: EvidenceStore, visibleRechecks?: ReadonlySet<string>): ReviewReadCapture {
  const reads: ReviewReadFact[] = [];
  const artifactReads = artifactReadTracker();
  let scopeEvidence: ReturnType<EvidenceStore["list"]> | undefined;
  const pushArtifactRead = (hash: string, invocationKey: string, completedSequence: number) => {
    scopeEvidence ??= reviewScopes(binding.taskId).flatMap((taskId) =>
      evidence?.list({ runId: binding.runId, taskId, newest: {}, limit: 1_000 }) ?? []);
    for (const item of scopeEvidence) {
      if (evidenceFactArtifactHashes(item.fact).includes(hash)) reads.push({ invocationKey, completedSequence, toolName: "artifact.read", evidenceId: item.id, artifactHash: hash });
    }
  };
  for (const { completed, started, result } of completedReviewerTools(ledger, binding, "none")) {
    if (visibleRechecks && started.callId?.startsWith(VERDICT_RECHECK_PREFIX) && !visibleRechecks.has(started.callId)) continue;
    const values = result.content.filter((b) => b.type === "json").map((b) => b.value);
    const text = result.content.filter((b) => b.type === "text").map((b) => b.text);
    const base = { invocationKey: completed.key, completedSequence: completed.sequence };
    if (result.toolName === "fs.read") {
      const meta = values[0];
      if (!record(meta) || typeof meta.path !== "string" || text.length !== 1 || !text[0] || result.content.some((b) => b.type === "artifact")) continue;
      const content = text[0];
      const startLine = meta.startLine ?? 1;
      const endLine = meta.endLine ?? content.split("\n").length;
      if (!positive(startLine) || !positive(endLine) || endLine < startLine) continue;
      // Whole reads must be byte-complete; ranged reads must contain their actual returned range.
      // A CRLF file is returned as LF; textByteLength is the size of what was actually returned.
      const returnedBytes = meta.lineEndings === "crlf" && positive(meta.textByteLength) ? meta.textByteLength : meta.byteLength;
      if (meta.startLine === undefined ? Buffer.byteLength(content) !== returnedBytes : content.split("\n").length < endLine - startLine + 1) continue;
      reads.push({ ...base, toolName: "fs.read", path: meta.path, startLine, endLine });
    } else if (result.toolName === "fs.search") {
      // A search match shows the line's exact text: a reviewer that cited a line it had found by
      // search was refused and re-read it (tunnel run). Each returned match grants that one line.
      const value = values[0];
      if (!record(value) || !Array.isArray(value.matches) || result.content.some((b) => b.type === "artifact")) continue;
      for (const match of value.matches) {
        if (record(match) && typeof match.path === "string" && match.path && positive(match.line) && typeof match.text === "string") {
          reads.push({ ...base, toolName: "fs.search", path: match.path, startLine: match.line, endLine: match.line });
        }
      }
    } else if (result.toolName === "inspect_evidence") {
      if (!Array.isArray(values[0])) continue;
      for (const item of values[0]) {
        if (record(item) && typeof item.id === "string" && item.runId === binding.runId && inReviewScope(item.taskId, binding.taskId) && evidence?.getByIds({ runId: binding.runId, ids: [item.id] }).some((e) => e.id === item.id && e.taskId === item.taskId)) reads.push({ ...base, toolName: "inspect_evidence", evidenceId: item.id });
      }
    } else if (result.toolName === "artifact.read") {
      const meta = values[0];
      if (!record(meta)) continue;
      const hash = artifactReads.add(meta, text, base.invocationKey, base.completedSequence);
      if (hash) pushArtifactRead(hash, base.invocationKey, base.completedSequence);
    }
  }
  for (const chunked of artifactReads.covered()) pushArtifactRead(chunked.hash, chunked.key, chunked.sequence);
  return { ...binding, reads };
}

export function validateReadCapture(value: unknown, binding: Omit<ReviewReadCapture, "reads">): ReviewReadCapture {
  if (!record(value) || Object.entries(binding).some(([key, expected]) => value[key] !== expected) || !Array.isArray(value.reads)) throw new Error("Review read capture must bind the exact current review, submission, reviewer and session.");
  const reads: ReviewReadFact[] = value.reads.map((read) => {
    if (!record(read) || typeof read.invocationKey !== "string" || !read.invocationKey.startsWith(`${binding.runId}\0${binding.sessionId}\0`) || !positive(read.completedSequence)) throw new Error("Invalid completed review read identity.");
    if (read.toolName === "fs.read" || read.toolName === "fs.search") {
      if (typeof read.path !== "string" || !read.path || !positive(read.startLine) || !positive(read.endLine) || read.endLine < read.startLine) throw new Error("Invalid review read range.");
      return { invocationKey: read.invocationKey, completedSequence: read.completedSequence, toolName: read.toolName, path: read.path, startLine: read.startLine, endLine: read.endLine };
    }
    if ((read.toolName !== "inspect_evidence" && read.toolName !== "artifact.read") || typeof read.evidenceId !== "string" || !read.evidenceId || (read.toolName === "artifact.read" && (typeof read.artifactHash !== "string" || !/^[a-f0-9]{64}$/.test(read.artifactHash)))) throw new Error("Invalid evidence content read.");
    return { invocationKey: read.invocationKey, completedSequence: read.completedSequence, toolName: read.toolName, evidenceId: read.evidenceId, ...(read.toolName === "artifact.read" ? { artifactHash: read.artifactHash as string } : {}) };
  });
  return { ...binding, reads };
}

export function validateCitations(value: unknown, capture: ReviewReadCapture | undefined): ReviewCitation[] {
  if (!capture || !Array.isArray(value) || value.length === 0) throw new Error("A verified claim requires a citation actually read in this review session.");
  return value.map((citation) => {
    if (!record(citation)) throw new Error("Invalid review citation.");
    if (typeof citation.path === "string" && positive(citation.line) && Object.keys(citation).every((key) => key === "path" || key === "line")) {
      const line = citation.line;
      if (!capture.reads.some((read) => read.path === citation.path && read.startLine! <= line && read.endLine! >= line)) throw new Error(`Citation location was not read in this review session (${citation.path}:${line}); read that line in this session or cite one you read.`);
      return { path: citation.path, line: citation.line };
    }
    if (typeof citation.evidenceId === "string" && Object.keys(citation).length === 1 && capture.reads.some((read) => read.evidenceId === citation.evidenceId)) return { evidenceId: citation.evidenceId };
    // Name the citation: a reviewer re-submitted a 22 KB verdict without knowing which one (tunnel run).
    throw new Error(typeof citation.evidenceId === "string"
      ? `Citation evidence was not read in this review session (${citation.evidenceId}); inspect it with inspect_evidence in this session first.`
      : "Citation evidence was not read in this review session.");
  });
}

/**
 * W3 (AR-R29/AR-3): the canonical Architect turn session for a run. Every
 * Architect turn runs under this session id, so same-session read authority
 * binds to it; notes and other roles use different sessions.
 */
export function architectTurnSessionId(runId: string): string {
  return `architect:${runId}`;
}

/**
 * W3: one Architect-session evidence read, captured from actual successful
 * ledger facts (never model-provided). inspect_evidence proofs always bind an
 * evidence id; artifact.read proofs bind the exact bytes read, plus the
 * owning evidence id when the hash belongs to same-task evidence.
 */
export interface ArchitectReadProof {
  toolName: "inspect_evidence" | "artifact.read";
  invocationKey: string;
  completedSequence: number;
  evidenceId?: string;
  artifactHash?: string;
}

export interface ArchitectEvidenceReadBinding {
  runId: string;
  sessionId: string;
  actorId: string;
  taskId: string;
}

/**
 * W3: derive Architect-session evidence reads exclusively from successful
 * completed native tool results, mirroring captureReviewReads. Only
 * inspect_evidence and complete artifact.read facts count; failed, foreign
 * session/actor, partial/truncated, or non-architect reads grant nothing.
 * Complete artifact reads whose hash belongs to no same-task evidence are
 * still returned (artifactHash only): the kernel matches them against the
 * submitted diff for evidence-less claims.
 */
export function captureArchitectEvidenceReads(
  ledger: ToolInvocationLedger,
  binding: ArchitectEvidenceReadBinding,
  evidence?: EvidenceStore,
): ArchitectReadProof[] {
  const events = ledger.listSession?.(binding.runId, binding.sessionId) ?? ledger.listRun(binding.runId);
  const proofs: ArchitectReadProof[] = [];
  const artifactReads = artifactReadTracker();
  let taskEvidence: ReturnType<EvidenceStore["list"]> | undefined;
  const pushArtifactProof = (hash: string, invocationKey: string, completedSequence: number) => {
    taskEvidence ??= evidence?.list({ runId: binding.runId, taskId: binding.taskId, newest: {}, limit: 1_000 }) ?? [];
    const owners = taskEvidence.filter((item) => evidenceFactArtifactHashes(item.fact).includes(hash));
    if (owners.length === 0) proofs.push({ toolName: "artifact.read", invocationKey, completedSequence, artifactHash: hash });
    for (const item of owners) proofs.push({ toolName: "artifact.read", invocationKey, completedSequence, evidenceId: item.id, artifactHash: hash });
  };
  const startsByKeyFp = new Map<string, ToolLedgerEvent[]>();
  for (const event of events) {
    if (event.runId !== binding.runId || event.sessionId !== binding.sessionId) continue;
    if (event.type === "tool.started" || event.type === "tool.retry_started") {
      const k = `${event.key}\0${event.fingerprint}`;
      const list = startsByKeyFp.get(k);
      if (list) list.push(event);
      else startsByKeyFp.set(k, [event]);
    }
  }
  for (const completed of events) {
    if (completed.type !== "tool.completed" || completed.runId !== binding.runId || completed.sessionId !== binding.sessionId || !completed.result || completed.result.isError) continue;
    const candidates = startsByKeyFp.get(`${completed.key}\0${completed.fingerprint}`);
    let started: ToolLedgerEvent | undefined;
    if (candidates) {
      for (const candidate of candidates) {
        if (candidate.sequence < completed.sequence && (!started || candidate.sequence > started.sequence)) {
          started = candidate;
        }
      }
    }
    if (!started || started.runId !== binding.runId || started.sessionId !== binding.sessionId || started.toolName !== completed.result.toolName || started.effect !== "none" || started.extensionId || started.outsideWorkspace || started.actor?.role !== "architect" || started.actor.id !== binding.actorId) continue;
    const result = completed.result;
    const values = result.content.filter((b) => b.type === "json").map((b) => b.value);
    const text = result.content.filter((b) => b.type === "text").map((b) => b.text);
    if (result.toolName === "inspect_evidence") {
      if (!Array.isArray(values[0])) continue;
      for (const item of values[0]) {
        if (record(item) && typeof item.id === "string" && item.runId === binding.runId && item.taskId === binding.taskId && evidence?.getByIds({ runId: binding.runId, ids: [item.id] }).some((e) => e.id === item.id && e.taskId === binding.taskId)) {
          proofs.push({ toolName: "inspect_evidence", invocationKey: completed.key, completedSequence: completed.sequence, evidenceId: item.id });
        }
      }
    } else if (result.toolName === "artifact.read") {
      const meta = values[0];
      if (!record(meta)) continue;
      const hash = artifactReads.add(meta, text, completed.key, completed.sequence);
      if (hash) pushArtifactProof(hash, completed.key, completed.sequence);
    }
  }
  for (const chunked of artifactReads.covered()) pushArtifactProof(chunked.hash, chunked.key, chunked.sequence);
  return proofs;
}

/**
 * W3: structural validation of a runner-attested read proof (the kernel side;
 * the tool side derives proofs from the ledger, never from model input).
 */
export function validateArchitectReadProof(value: unknown, runId: string, sessionId: string): ArchitectReadProof {
  if (!record(value)) throw new Error("Architect read proof is invalid.");
  if (value.toolName !== "inspect_evidence" && value.toolName !== "artifact.read") throw new Error("Architect read proof names an unknown read primitive.");
  if (typeof value.invocationKey !== "string" || !value.invocationKey.startsWith(`${runId}\0${sessionId}\0`)) throw new Error("Architect read proof is not bound to this Architect session.");
  if (!positive(value.completedSequence)) throw new Error("Architect read proof has no completed sequence.");
  if (value.toolName === "inspect_evidence") {
    if (typeof value.evidenceId !== "string" || !value.evidenceId) throw new Error("Architect inspect_evidence proof requires its evidence id.");
    return { toolName: "inspect_evidence", invocationKey: value.invocationKey, completedSequence: value.completedSequence, evidenceId: value.evidenceId };
  }
  if (typeof value.artifactHash !== "string" || !/^[a-f0-9]{64}$/.test(value.artifactHash)) throw new Error("Architect artifact.read proof requires the exact bytes read.");
  if (value.evidenceId !== undefined && (typeof value.evidenceId !== "string" || !value.evidenceId)) throw new Error("Architect artifact.read proof carries an invalid evidence id.");
  return {
    toolName: "artifact.read",
    invocationKey: value.invocationKey,
    completedSequence: value.completedSequence,
    ...(value.evidenceId !== undefined ? { evidenceId: value.evidenceId as string } : {}),
    artifactHash: value.artifactHash,
  };
}

/** W3: cited evidence ids with no covering read proof. */
export function architectReadProofsCoverEvidence(
  proofs: readonly ArchitectReadProof[],
  evidenceIds: readonly string[],
): string[] {
  return evidenceIds.filter((id) => !proofs.some((proof) => proof.evidenceId === id));
}

/** A fix review carries open findings without changing their authority. */
export function isMutationSurvivorFindingId(id: string): boolean {
  return id.replace(/^(?:carried:)+/, "").startsWith("mutation-survivor:");
}
