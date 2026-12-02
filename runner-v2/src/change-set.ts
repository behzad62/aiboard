import { createHash } from "node:crypto";
import { captureEncodingSubmission, type EncodingSubmissionRecord } from "./encoding-safety.js";
import type { GitBinaryRunner } from "./git-command.js";
import { captureReviewSignals, type ReviewSignalsRecord } from "./review-integrity.js";

import type { ArtifactStore } from "./artifact-store.js";
import {
  assertAcceptanceCriteria,
  assertCriterionEvidenceCoverage,
  type AcceptanceCriterion,
  type CriterionEvidenceLink,
} from "./acceptance-contracts.js";
import type { EvidenceRecord } from "./evidence-store.js";
import { requireGitRunner } from "./git-command.js";
import type { GitRunner } from "./git-repository.js";
import type { TaskCommit } from "./workspace-manager.js";
import { inspectSubmissionTree } from "./submission-guard-git.js";
import { bindSubmissionScope, type SubmissionScopeIdentity, type SubmissionScopeRecord } from "./submission-scope-contracts.js";
import { cloneValidationScope, parseValidationScope, type ValidationScope } from "./validation-scope.js";
import { cloneValidationBudgetSubmission, parseValidationBudgetSubmission, type ValidationBudgetSubmission } from "./validation-budget.js";

export interface ExternalEffectReference {
  kind: string;
  idempotencyKey: string;
  artifactHash?: string;
}

export interface ChangeSet {
  encodingSubmission?: EncodingSubmissionRecord;
  reviewSignals?: ReviewSignalsRecord;
  submissionScope?: SubmissionScopeRecord;
  /** IV-1: the worker's validation-scope report (a claim, not evidence). Absent on legacy submissions. */
  validationScope?: ValidationScope;
  validationBudget?: ValidationBudgetSubmission;
  id: string;
  runId: string;
  taskId: string;
  baselineRevision: string;
  taskRevision: string;
  commits: string[];
  changedPaths: string[];
  diffArtifactHash: string;
  evidenceArtifactHashes: string[];
  /** Immutable criterion-to-evidence contract captured with this submission. */
  criterionEvidenceLinks?: CriterionEvidenceLink[];
  acceptanceCriteria?: AcceptanceCriterion[];
  acceptanceCriteriaVersion?: number;
  externalEffects: ExternalEffectReference[];
  guidanceIds: string[];
  memoryIds: string[];
  unresolvedConcerns: string[];
}

export interface CreateChangeSetOptions {
  encodingSafetyPolicyVersion?: 1;
  executeBytes?: GitBinaryRunner;
  reviewIntegrityPolicyVersion?: 1;
  submissionScopeIdentity?: SubmissionScopeIdentity;
  /** IV-1: validated with the canonical parser when present; absent on legacy submissions. */
  validationScope?: unknown;
  validationBudget?: unknown;
  execute?: GitRunner;
  workspacePath: string;
  taskCommit: TaskCommit;
  artifacts: ArtifactStore;
  evidenceArtifactHashes?: string[];
  acceptanceCriteria?: readonly AcceptanceCriterion[];
  acceptanceCriteriaVersion?: number;
  criterionEvidenceLinks?: readonly CriterionEvidenceLink[];
  evidenceRecords?: readonly EvidenceRecord[];
  taskId?: string;
  attempt?: number;
  /** Accountable worker whose evidence may support this submission. */
  assignedWorkerId?: string;
  /** Compatibility alias for callers that identify the submitting worker. */
  actorId?: string;
  externalEffects?: ExternalEffectReference[];
  guidanceIds?: string[];
  memoryIds?: string[];
  unresolvedConcerns?: string[];
}

export async function createChangeSet(
  options: CreateChangeSetOptions
): Promise<ChangeSet> {
  const commit = options.taskCommit;
  // IV-1: the worker's scope report rides the immutable submission when the
  // caller supplies one (the new-policy worker path always does). Legacy
  // callers omit it. Canonical validation here, never duplicated.
  const validationBudget = options.validationBudget !== undefined
    ? parseValidationBudgetSubmission(options.validationBudget)
    : undefined;
  const validationScope = options.validationScope !== undefined
    ? parseValidationScope(options.validationScope)
    : undefined;
  const hasCriteria = options.acceptanceCriteria !== undefined;
  let criterionEvidenceLinks: CriterionEvidenceLink[] | undefined;
  if (hasCriteria) {
    assertAcceptanceCriteria(options.acceptanceCriteria!);
    if (!Number.isSafeInteger(options.attempt) || options.attempt! < 1) {
      throw new Error(`Task ${commit.taskId} requires a current attempt for criterion evidence.`);
    }
    const taskId = options.taskId ?? commit.taskId;
    if (taskId !== commit.taskId) {
      throw new Error(`Change set task ${taskId} does not match commit task ${commit.taskId}.`);
    }
    criterionEvidenceLinks = (options.criterionEvidenceLinks ?? []).map((link) => ({
      ...link,
      taskId: link.taskId ?? taskId,
      attempt: link.attempt ?? options.attempt,
      artifactHashes: [...link.artifactHashes],
    }));
    assertCriterionEvidenceCoverage(options.acceptanceCriteria!, criterionEvidenceLinks, {
      evidenceRecords: options.evidenceRecords,
      runId: commit.runId,
      taskId,
      attempt: options.attempt,
      ...(options.assignedWorkerId ?? options.actorId
        ? { assignedWorkerId: options.assignedWorkerId ?? options.actorId }
        : {}),
    });
  }
  if (criterionEvidenceLinks) {
    let submittedTreeId: string | undefined;
    try {
      const result = await requireGitRunner(options.execute)({cwd: options.workspacePath, args: ["rev-parse", "--verify", `${commit.revision}^{tree}`]});
      if (result.exitCode === 0 && /^[a-f0-9]{40,64}$/.test(result.stdout.trim())) submittedTreeId = result.stdout.trim();
    } catch { /* Unknown identities never imply freshness. */ }
    criterionEvidenceLinks = criterionEvidenceLinks.map((link) => {
      const record = options.evidenceRecords?.find((entry) => entry.id === link.evidenceId);
      if (record?.fact.kind !== "command" || record.fact.workingTreeIdentity === undefined) {
        const {freshness: _untrusted, ...legacy} = link; void _untrusted; return legacy;
      }
      const identity = record.fact.workingTreeIdentity;
      const evidenceTreeId = identity.status === "known" ? identity.treeId : identity.capturedTreeId;
      const status = evidenceTreeId && submittedTreeId ? evidenceTreeId === submittedTreeId ? identity.status === "known" ? "current" : "unknown" : "stale" : "unknown";
      return {...link, freshness: {status, ...(submittedTreeId ? {submittedTreeId} : {}), ...(evidenceTreeId ? {evidenceTreeId} : {}),
        ...(status === "stale" ? {reason: "taken before later edits"} : status === "unknown" ? {reason: "working-tree identity unavailable"} : {})}};
    });
  }
  const evidence = hasCriteria
    ? unique(criterionEvidenceLinks!.flatMap((link) => link.artifactHashes))
    : unique(options.evidenceArtifactHashes ?? []);
  if (evidence.length === 0) {
    throw new Error(
      `Task ${commit.taskId} requires durable evidence before submission.`
    );
  }
  for (const hash of evidence) assertArtifactHash(hash);
  for (const effect of options.externalEffects ?? []) {
    if (!effect.kind || !effect.idempotencyKey) {
      throw new Error("External effects require kind and idempotencyKey.");
    }
    if (effect.artifactHash) assertArtifactHash(effect.artifactHash);
  }

  let submissionFileInventory: Array<{ path: string; added: boolean }> = [];
  const submissionScope = options.submissionScopeIdentity
    ? bindSubmissionScope(options.submissionScopeIdentity,
      `changeset_${createHash("sha256").update(`${commit.runId}\0${commit.taskId}\0${commit.revision}`).digest("hex")}`,
      commit.revision, await inspectSubmissionTree({ git: requireGitRunner(options.execute), workspacePath: options.workspacePath,
        baselineRevision: commit.baselineRevision, candidateRevision: commit.revision, claim: options.submissionScopeIdentity.claim,
        captureInventory: (files) => { submissionFileInventory = files; } }), submissionFileInventory)
    : undefined;
  const diff = await requireGitRunner(options.execute)({
    cwd: options.workspacePath,
    args: [
      "diff",
      "--binary",
      "--full-index",
      ...(submissionScope ? ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"] : []),
      commit.baselineRevision,
      commit.revision,
      "--",
    ],
    maxOutputBytes: 64 * 1024 * 1024,
  });
  if (submissionScope && diff.exitCode !== 0) throw new Error("Submission diff capture failed.");
  const artifact = await options.artifacts.put(
    Buffer.from(diff.stdout),
    "text/x-diff",
    `Change set ${commit.runId}/${commit.taskId}`
  );
  const id = `changeset_${createHash("sha256")
    .update(`${commit.runId}\0${commit.taskId}\0${commit.revision}`)
    .digest("hex")}`;
  return {
    ...(options.encodingSafetyPolicyVersion === 1 ? { encodingSubmission: await captureEncodingSubmission({ git: requireGitRunner(options.execute), gitBytes: requireGitRunner(options.executeBytes), workspacePath: options.workspacePath, runId: commit.runId, taskId: commit.taskId, baselineRevision: commit.baselineRevision, taskRevision: commit.revision }) } : {}),
    ...(options.reviewIntegrityPolicyVersion === 1 ? { reviewSignals: await captureReviewSignals({ git: requireGitRunner(options.execute), workspacePath: options.workspacePath, runId: commit.runId, taskId: commit.taskId, baselineRevision: commit.baselineRevision, taskRevision: commit.revision }) } : {}),
    ...(submissionScope ? { submissionScope } : {}),
    ...(validationScope ? { validationScope: cloneValidationScope(validationScope) } : {}),
    ...(validationBudget ? { validationBudget: cloneValidationBudgetSubmission(validationBudget) } : {}),
    id,
    runId: commit.runId,
    taskId: commit.taskId,
    baselineRevision: commit.baselineRevision,
    taskRevision: commit.revision,
    commits: [...commit.commits],
    changedPaths: [...commit.changedPaths],
    diffArtifactHash: artifact.hash,
    evidenceArtifactHashes: evidence,
    ...(criterionEvidenceLinks
      ? {
          criterionEvidenceLinks,
          acceptanceCriteria: options.acceptanceCriteria!.map((criterion) => ({ ...criterion })),
          ...(options.acceptanceCriteriaVersion !== undefined
            ? { acceptanceCriteriaVersion: options.acceptanceCriteriaVersion }
            : {}),
        }
      : {}),
    externalEffects: [...(options.externalEffects ?? [])],
    guidanceIds: unique(options.guidanceIds ?? []),
    memoryIds: unique(options.memoryIds ?? []),
    unresolvedConcerns: unique(options.unresolvedConcerns ?? []),
  };
}

export interface StaleCriterionEvidenceItem {
  readonly criterionId: string;
  readonly evidenceId: string;
  readonly status: "stale" | "tree_changed_during_command" | "unknown_tree_identity";
  readonly evidenceTreeId?: string;
  readonly submittedTreeId: string;
  readonly reason: string;
}

export interface StaleEvidenceExemptionScope {
  readonly criterionId: string;
  readonly evidenceId: string;
}

/**
 * Mechanically checks whether any criterion-mapped command evidence record fails
 * freshness relative to the exact candidate tree being submitted.
 *
 * Fail-closed rules:
 * - Invalid `submittedTreeId` throws (never silently passes).
 * - Legacy pre-V1 records with `workingTreeIdentity === undefined` are preserved unchanged.
 * - Any command record with `workingTreeIdentity !== undefined` MUST match `submittedTreeId`:
 *   mismatch -> `"stale"`, mid-command edit -> `"tree_changed_during_command"`,
 *   unproven capture (`capture_unavailable` / `capture_failed`) -> `"unknown_tree_identity"`.
 * - Exemptions are honored ONLY when explicitly authorized by the Architect for the exact
 *   `(criterionId, evidenceId)` pair on the current task attempt.
 */
export function findStaleCriterionEvidence(input: {
  readonly submittedTreeId: string;
  readonly criterionEvidenceLinks: readonly CriterionEvidenceLink[];
  readonly evidenceRecords: readonly EvidenceRecord[];
  readonly exemptions?: readonly StaleEvidenceExemptionScope[];
}): StaleCriterionEvidenceItem[] {
  if (!/^[a-f0-9]{40,64}$/.test(input.submittedTreeId)) {
    throw new Error(
      `Cannot verify criterion evidence freshness: invalid candidate tree identity "${input.submittedTreeId}".`,
    );
  }
  const exemptKeys = new Set(
    (input.exemptions ?? []).map((ex) => `${ex.criterionId}\0${ex.evidenceId}`),
  );
  const stale: StaleCriterionEvidenceItem[] = [];
  for (const link of input.criterionEvidenceLinks) {
    const record = input.evidenceRecords.find((entry) => entry.id === link.evidenceId);
    if (record?.fact.kind !== "command" || record.fact.workingTreeIdentity === undefined) {
      continue;
    }
    if (exemptKeys.has(`${link.criterionId}\0${link.evidenceId}`)) {
      continue;
    }
    const identity = record.fact.workingTreeIdentity;
    if (identity.status === "known") {
      if (identity.treeId !== input.submittedTreeId) {
        stale.push({
          criterionId: link.criterionId,
          evidenceId: link.evidenceId,
          status: "stale",
          evidenceTreeId: identity.treeId,
          submittedTreeId: input.submittedTreeId,
          reason: "taken before later edits",
        });
      }
      continue;
    }
    if (identity.reason === "tree_changed_during_command") {
      stale.push({
        criterionId: link.criterionId,
        evidenceId: link.evidenceId,
        status: "tree_changed_during_command",
        ...(identity.capturedTreeId ? { evidenceTreeId: identity.capturedTreeId } : {}),
        submittedTreeId: input.submittedTreeId,
        reason: "working tree changed while command ran",
      });
      continue;
    }
    stale.push({
      criterionId: link.criterionId,
      evidenceId: link.evidenceId,
      status: "unknown_tree_identity",
      ...(identity.capturedTreeId ? { evidenceTreeId: identity.capturedTreeId } : {}),
      submittedTreeId: input.submittedTreeId,
      reason: `working tree identity unproven (${identity.reason})`,
    });
  }
  return stale;
}

export function formatStaleCriterionEvidenceError(
  stale: readonly StaleCriterionEvidenceItem[],
): string {
  const details = stale
    .map((item) => {
      const evTree = item.evidenceTreeId ? item.evidenceTreeId.slice(0, 8) : "unknown";
      const subTree = item.submittedTreeId.slice(0, 8);
      return `${item.criterionId} (${item.evidenceId}: ${item.status} - ${item.reason}; evidence tree ${evTree} != candidate tree ${subTree})`;
    })
    .join("; ");
  return (
    `Submission refused before commit: ${stale.length} criterion evidence link(s) failed tree freshness verification: ${details}. ` +
    `Re-run run_evidence_command on the current workspace tree for those criteria and update criterionEvidenceLinks before calling submit_task, ` +
    `or call ask_architect to request an explicit Architect-authorized stale-evidence exemption if a non-criterion post-evidence edit makes re-running unnecessary.`
  );
}

function assertArtifactHash(hash: string): void {
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Invalid artifact hash ${hash}.`);
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
