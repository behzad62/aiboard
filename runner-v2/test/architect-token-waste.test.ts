import assert from "node:assert/strict";
import test from "node:test";

import {
  architectFullTaskGraphJson,
  buildArchitectContext,
  critiqueFindingsContent,
  renderRepairIssues,
  type ArchitectReviewSubmission,
} from "../src/agent-prompts.js";
import { planCritiqueMismatchMessage } from "../src/architect-tools.js";
import type { EvidenceRecord, EvidenceStore } from "../src/evidence-store.js";
import { lifecycleEventResult } from "../src/lifecycle-receipt.js";
import { selectArchitectPromptEvidence } from "../src/native-architect-runtime.js";
import type { SchedulerEvent, SchedulerProjection } from "../src/scheduler-store.js";
import { ToolRegistry } from "../src/tool-registry.js";

const event = (payload: Record<string, unknown>): SchedulerEvent => ({
  eventId: "sched_1", runId: "run_1", sequence: 28, type: "planning.plan_drafted",
  occurredAt: "2026-10-18T00:00:00.000Z", actor: { role: "architect", id: "architect_1" },
  idempotencyKey: "draft-1", payload,
} as SchedulerEvent);

// Tunnel run: an 86 KB plan echo rode every later Architect call (115k input for a 109-token decision).
test("a large lifecycle event comes back as a compact receipt that keeps its ids and digest", () => {
  const small = event({ decision: "build", addressedParts: ["a", "b"] });
  assert.equal(lifecycleEventResult(small), small, "small events are echoed whole");
  const tasks = Array.from({ length: 40 }, (_, index) => ({ id: `task-${index}`, outcome: "x".repeat(200) }));
  const receipt = lifecycleEventResult(event({ revision: { revisionId: "plan-1", digest: "d".repeat(64), tasks } })) as {
    recorded: string; sequence: number; payload: { revision: Record<string, unknown> };
  };
  assert.equal(receipt.recorded, "planning.plan_drafted");
  assert.equal(receipt.sequence, 28);
  assert.equal(receipt.payload.revision.revisionId, "plan-1");
  assert.equal(receipt.payload.revision.digest, "d".repeat(64));
  assert.equal(receipt.payload.revision.tasks, "[40 items]");
  assert.ok(JSON.stringify(receipt).length < 1_000);
});

test("the critique-resolution action carries the blocking findings, not just their ids", () => {
  const finding = (findingId: string) => ({ findingId, severity: "blocking", category: "coverage", taskIds: ["t1"], claim: `claim ${findingId}`, evidence: ["e"] });
  const planCritique = {
    history: [],
    current: {
      critiqueId: "crit-1", planRevision: 1, status: "submitted", requestedAt: "x",
      findings: [finding("F-01"), finding("F-02"), { ...finding("N-01"), severity: "advisory" }],
      blockingFindingIds: ["F-01", "F-02"],
    },
  } as never;
  const content = critiqueFindingsContent({ type: "plan_critique_resolution_required", critiqueId: "crit-1" }, planCritique)!;
  assert.match(content, /claim F-01/);
  assert.match(content, /claim F-02/);
  assert.doesNotMatch(content, /N-01/);
  assert.equal(critiqueFindingsContent({ type: "plan_critique_resolution_required", critiqueId: "other" }, planCritique), undefined);
  assert.equal(critiqueFindingsContent({ type: "review_required" }, planCritique), undefined);
});

test("a refused critique resolution names the missing, unknown and repeated finding ids", () => {
  const current = { status: "submitted", critiqueId: "crit-1", planRevision: 1, blockingFindingIds: ["F-01", "F-02"] };
  const message = planCritiqueMismatchMessage(current, "crit-1", 1, ["F-01", "F-99", "F-01"]);
  assert.match(message, /missing blocking finding\(s\) F-02/);
  assert.match(message, /not blocking findings of this critique: F-99/);
  assert.match(message, /repeated: F-01/);
  assert.match(planCritiqueMismatchMessage(current, "crit-0", 2, ["F-01", "F-02"]), /critiqueId must be crit-1; planRevision must be 1/);
});

test("invalid tool arguments tell the model which fields failed", async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: { name: "submit_verdict", description: "Submit", inputSchema: { type: "object" }, readOnly: false, effect: "none" },
    validate: () => ({ ok: false, issues: ["obligationVerdicts[2].severity must be blocking or advisory"] }),
    execute: async () => ({ content: [], isError: false }),
  });
  const result = await registry.invoke(
    { type: "tool_call", callId: "c1", name: "submit_verdict", arguments: {} },
    { runId: "run_1", sessionId: "s1", actor: { role: "verifier", id: "v1" } },
  );
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /obligationVerdicts\[2\]\.severity must be blocking or advisory/);
});

test("a plan revision made while a critique awaits resolution does not end the Architect action", async () => {
  const { revisedDuringCritiqueResolution } = await import("../src/planning-tools.js");
  const output = {
    content: [{ type: "json" as const, value: { recorded: "planning.plan_revised" } }],
    isError: false,
    lifecycle: { type: "architect_action" as const, action: "plan_reconciled", referenceId: "plan-2" },
  };
  const awaiting = { planCritique: { history: [], current: { critiqueId: "crit-1", status: "submitted", blockingFindingIds: ["F-01", "F-02"] } } } as never;
  const step = revisedDuringCritiqueResolution(output as never, awaiting, { revisionId: "plan-2", digest: "abc" });
  assert.equal(step.lifecycle, undefined, "the revision is a step, so the loop continues to resolve_plan_critique");
  assert.match(JSON.stringify(step.content), /resolve_plan_critique.*F-01, F-02.*plan-2.*abc/);
  const noCritique = { planCritique: { history: [] } } as never;
  assert.equal(revisedDuringCritiqueResolution(output as never, noCritique, { revisionId: "plan-2", digest: "abc" }), output,
    "outside critique resolution the revision still ends the action");
});

test("a critique finding may cite a revision made after the critique even once that revision is ready", async () => {
  const { assertCritiqueReconciledByPlanRevision } = await import("../src/scheduler-store.js");
  const reconciled = [{ findingId: "F-01", resolution: "plan_reconciled" as const, rationale: "r", planRevisionId: "plan-2", planDigest: "d2" }];
  const revised = { currentRevisionId: "plan-2", currentDigest: "d2" };
  assert.doesNotThrow(() => assertCritiqueReconciledByPlanRevision({
    reconciled, hasPlanReconciliation: false, plan: revised, readiness: "ready", critiquedRevisionId: "plan-1",
  }), "revised after the critique and already re-reviewed");
  assert.throws(() => assertCritiqueReconciledByPlanRevision({
    reconciled: [{ ...reconciled[0]!, planRevisionId: "plan-1", planDigest: "d1" }], hasPlanReconciliation: false,
    plan: { currentRevisionId: "plan-1", currentDigest: "d1" }, readiness: "not_ready", critiquedRevisionId: "plan-1",
  }), /need a newer plan revision/, "the critiqued revision itself is never a reconciliation");
  assert.throws(() => assertCritiqueReconciledByPlanRevision({
    reconciled, hasPlanReconciliation: false, plan: revised, readiness: "ready",
  }), /need a newer plan revision/, "legacy critiques keep the readiness proxy");
  assert.doesNotThrow(() => assertCritiqueReconciledByPlanRevision({
    reconciled: [{ ...reconciled[0]!, planRevisionId: "plan-1", planDigest: "d1" }], hasPlanReconciliation: false,
    plan: { currentRevisionId: "plan-1", currentDigest: "d1" }, readiness: "not_ready", critiquedRevisionId: "plan-1", replay: true,
  }), "replay accepts what the readiness proxy accepted");
});

test("settled whole-plan calls and their echoes leave the working set as stubs, so the prefix stays stable", async () => {
  const { compactAgentMessages } = await import("../src/agent-loop.js");
  const plan = { revisionId: "plan-1", tasks: Array.from({ length: 300 }, (_, index) => ({ id: `t${index}`, text: "x".repeat(200) })) };
  const echo = { eventId: "e1", runId: "r", sequence: 9, type: "planning.plan_drafted", occurredAt: "t", actor: { role: "architect", id: "a" }, idempotencyKey: "k", payload: { revision: plan } };
  const messages = [
    { id: "system", role: "system" as const, content: "policy" },
    { id: "a1", role: "assistant" as const, content: [{ type: "tool_call" as const, callId: "c1", name: "draft_planning_plan", arguments: { revision: plan } }] },
    { id: "t1", role: "tool" as const, content: { callId: "c1", toolName: "draft_planning_plan", isError: false, content: [{ type: "json" as const, value: echo }] } },
    { id: "a2", role: "assistant" as const, content: [{ type: "tool_call" as const, callId: "c2", name: "draft_planning_plan", arguments: { revision: plan } }] },
  ];
  const working = compactAgentMessages(messages as never);
  const text = JSON.stringify(working);
  assert.ok(JSON.stringify(working.slice(0, 3)).length < 2_000, "the settled call and its echo are stubbed");
  assert.match(text, /omittedArguments/);
  assert.match(text, /"recorded":"planning.plan_drafted"/);
  const pending = (working[3]!.content as Array<{ arguments: unknown }>)[0]!.arguments;
  assert.deepEqual(pending, { revision: plan }, "a call without a result yet keeps its arguments");
  assert.deepEqual(compactAgentMessages(messages as never), working, "deterministic: the stubbed prefix never changes");
  assert.equal(JSON.stringify(messages[1]).includes("omittedArguments"), false, "durable history is not mutated");
});

test("a rejected bulky call keeps its arguments until a later call replaces it; a resent stub is named", async () => {
  const { compactAgentMessages } = await import("../src/agent-loop.js");
  const verdict = { criterionVerdicts: Array.from({ length: 60 }, (_, index) => ({ criterionId: `c${index}`, rationale: "r".repeat(700) })) };
  const rejected = (callId: string) => ({ callId, toolName: "submit_verifier_verdict", isError: true, content: [{ type: "text" as const, text: "Verifier verdict cites failing command evidence e1." }], error: { code: "tool_execution_failed", message: "x" } });
  const call = (id: string, callId: string, name = "submit_verifier_verdict", args: unknown = verdict) =>
    ({ id, role: "assistant" as const, content: [{ type: "tool_call" as const, callId, name, arguments: args }] });
  const messages = [
    { id: "system", role: "system" as const, content: "policy" },
    call("a1", "v1"),
    { id: "t1", role: "tool" as const, content: rejected("v1") },
    call("a2", "i1", "inspect_evidence", { taskId: "t" }),
    { id: "t2", role: "tool" as const, content: { callId: "i1", toolName: "inspect_evidence", isError: false, content: [{ type: "text" as const, text: "ok" }] } },
  ];
  // Tunnel run: the stub said "sent and settled" for a rejected 39 KB verdict, and the verifier
  // resent the stub as its next verdict.
  const kept = compactAgentMessages(messages as never);
  assert.deepEqual((kept[1]!.content as Array<{ arguments: unknown }>)[0]!.arguments, verdict, "the latest rejected attempt stays correctable");
  const retried = compactAgentMessages([...messages, call("a3", "v2"), { id: "t3", role: "tool" as const, content: rejected("v2") }] as never);
  const replaced = (retried[1]!.content as Array<{ arguments: { omittedArguments?: string } }>)[0]!.arguments;
  assert.match(replaced.omittedArguments ?? "", /^Placeholder, not arguments: \d+ bytes of a call that was rejected \(see its result\) and later replaced\.$/);
  assert.deepEqual((retried[5]!.content as Array<{ arguments: unknown }>)[0]!.arguments, verdict, "only the newest attempt is kept whole");

  const { ToolRegistry } = await import("../src/tool-registry.js");
  const registry = new ToolRegistry();
  registry.register({
    definition: { name: "submit_verifier_verdict", description: "d", inputSchema: { type: "object", properties: {} } },
    validate: (value: unknown) => ({ ok: true as const, value }),
    execute: async () => ({ content: [{ type: "text" as const, text: "accepted" }] }),
  } as never);
  const echoed = await registry.invoke(
    { type: "tool_call", callId: "v3", name: "submit_verifier_verdict", arguments: { omittedArguments: replaced.omittedArguments } } as never,
    {} as never,
  );
  assert.equal(echoed.isError, true);
  assert.match(echoed.error?.message ?? "", /history placeholder of an earlier call, not arguments\. Send the complete arguments again\./);
});

test("Anthropic streaming requests get room for whole-plan tool calls", async () => {
  const { anthropicDefaultMaxTokens } = await import("../src/anthropic-model.js");
  assert.equal(anthropicDefaultMaxTokens("claude-opus-5-5", true), 128_000);
  assert.equal(anthropicDefaultMaxTokens("claude-opus-4-6", true), 128_000);
  assert.equal(anthropicDefaultMaxTokens("claude-sonnet-4-6", true), 64_000);
  assert.equal(anthropicDefaultMaxTokens("claude-haiku-4-5-20251001", true), 64_000);
  assert.equal(anthropicDefaultMaxTokens("claude-opus-4-1-20250805", true), 32_000, "Opus 4.0/4.1 allow 32k");
  assert.equal(anthropicDefaultMaxTokens("claude-opus-4-8", true), 128_000);
  assert.equal(anthropicDefaultMaxTokens("claude-3-5-haiku-latest", true), 16_384, "unknown/older models keep the old default");
  assert.equal(anthropicDefaultMaxTokens("claude-opus-5-5", false), 16_384, "non-streamed requests stay under HTTP timeouts");
});

test("a credit-limited provider refusal is a usage limit, so the provider cools down and selection moves on", async () => {
  const { classifyProviderFailure, ProviderHealthRegistry } = await import("../src/provider-health.js");
  const refusal = Object.assign(new Error("This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 45564."), { status: 402 });
  const failure = classifyProviderFailure(refusal);
  assert.equal(failure.kind, "usage_limit");
  assert.equal(failure.retryAfterMs, 24 * 60 * 60 * 1_000, "a monthly key limit cools down for a day, not an hour");
  const health = new ProviderHealthRegistry({ clock: () => 1_000 });
  health.recordFailure("openrouter", failure);
  assert.equal(health.isAvailable("openrouter"), false);
});

test("model/endpoint-unavailable 4xx errors cool down the provider and fail over instead of invalid_request", async () => {
  const { classifyProviderFailure, ProviderHealthRegistry } = await import("../src/provider-health.js");
  // Transient endpoint-availability blip uses progressive backoff (5m -> 15m -> 30m) instead of a flat 1h ban.
  const err = Object.assign(new Error("no model endpoints available given user constraints"), { status: 400 });
  const failure = classifyProviderFailure(err);
  assert.equal(failure.kind, "provider_unavailable");
  assert.equal(failure.retryAfterMs, undefined);
  const now = 1_000;
  const health = new ProviderHealthRegistry({ clock: () => now });
  const first = health.recordFailure("github-copilot", failure);
  assert.equal(first.status, "cooldown");
  assert.equal(first.cooldownUntil, now + 5 * 60 * 1_000);
  assert.equal(health.isAvailable("github-copilot"), false);

  const second = health.recordFailure("github-copilot", failure);
  assert.equal(second.cooldownUntil, now + 15 * 60 * 1_000);
  const third = health.recordFailure("github-copilot", failure);
  assert.equal(third.cooldownUntil, now + 30 * 60 * 1_000);
  const fourth = health.recordFailure("github-copilot", failure);
  assert.equal(fourth.cooldownUntil, now + 30 * 60 * 1_000);

  // Recovery resets the progressive backoff back to 5 minutes.
  health.recordSuccess("github-copilot");
  const afterRecovery = health.recordFailure("github-copilot", failure);
  assert.equal(afterRecovery.cooldownUntil, now + 5 * 60 * 1_000);

  // Permanent/config-level model refusals still keep the 1-hour cooldown.
  const missingModel = Object.assign(new Error("The model does not exist or you do not have access to it"), {
    status: 404,
    code: "model_not_found",
  });
  const missingFailure = classifyProviderFailure(missingModel);
  assert.equal(missingFailure.kind, "provider_unavailable");
  assert.equal(missingFailure.retryAfterMs, 60 * 60 * 1_000);

  // Genuine malformed request errors still classify as invalid_request.
  const badSchema = Object.assign(new Error("messages[0].content: required field missing"), { status: 400 });
  assert.equal(classifyProviderFailure(badSchema).kind, "invalid_request");
});

function makeEvidenceRecord(input: {
  id: string;
  taskId: string;
  actorId?: string;
  actorRole?: "worker" | "verifier" | "architect" | "subagent";
  createdAt: string;
  label?: string;
}): EvidenceRecord {
  const hash = "a".repeat(64);
  return {
    id: input.id,
    runId: "run_1",
    taskId: input.taskId,
    actor: { role: input.actorRole ?? "worker", id: input.actorId ?? `worker_${input.taskId}_1` },
    status: "observed",
    createdAt: input.createdAt,
    idempotencyKey: `key:${input.id}`,
    fact: {
      kind: "command",
      label: input.label ?? `check-${input.id}`,
      command: "npm",
      args: ["test"],
      cwd: "/repo",
      startedAt: input.createdAt,
      finishedAt: input.createdAt,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      stdoutArtifactHash: hash,
      stderrArtifactHash: hash,
    },
  };
}

function makeFakeEvidenceStore(records: EvidenceRecord[]): EvidenceStore {
  return {
    record() {
      throw new Error("not used");
    },
    list({ runId, taskId, limit = 1_000 }) {
      const filtered = records.filter(
        (record) => record.runId === runId && (taskId === undefined || record.taskId === taskId),
      );
      return filtered.slice(0, limit);
    },
    getByIds({ runId, ids, taskId }) {
      const idSet = new Set(ids);
      return records.filter(
        (record) =>
          record.runId === runId &&
          idSet.has(record.id) &&
          (taskId === undefined || record.taskId === taskId),
      );
    },
    close() {},
  };
}

test("Architect evidence selection scopes non-review turns to focusTaskId or non-settled tasks and caps counts", () => {
  const iso = (sec: number) => new Date(Date.UTC(2026, 10, 25, 0, 0, sec)).toISOString();
  const records: EvidenceRecord[] = [];
  // 120 settled task records + 40 settled delivery records
  for (let i = 1; i <= 120; i += 1) {
    records.push(makeEvidenceRecord({ id: `ev-sb1-${i}`, taskId: "T-SB1", createdAt: iso(i) }));
  }
  for (let i = 1; i <= 40; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-deliv-sb1-${i}`,
      taskId: "delivery:T-SB1",
      actorRole: "verifier",
      actorId: "delivery-check-runtime",
      createdAt: iso(200 + i),
    }));
  }
  // 25 cancelled task records
  for (let i = 1; i <= 25; i += 1) {
    records.push(makeEvidenceRecord({ id: `ev-cancel-${i}`, taskId: "T-OLD", createdAt: iso(300 + i) }));
  }
  // 75 active task records (70 from assigned worker + 5 from stale worker) + 15 delivery records
  for (let i = 1; i <= 70; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-sb4-${i}`,
      taskId: "T-SB4a",
      actorId: "worker_T-SB4a_2",
      createdAt: iso(400 + i),
    }));
  }
  for (let i = 1; i <= 5; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-sb4-stale-${i}`,
      taskId: "T-SB4a",
      actorId: "worker_T-SB4a_1",
      createdAt: iso(390 + i),
    }));
  }
  for (let i = 1; i <= 15; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-deliv-sb4-${i}`,
      taskId: "delivery:T-SB4a",
      actorRole: "verifier",
      actorId: "delivery-check-runtime",
      createdAt: iso(500 + i),
    }));
  }
  // 10 run-level architect records + 12 final verification records
  for (let i = 1; i <= 10; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-arch-${i}`,
      taskId: "architect",
      actorRole: "architect",
      actorId: "architect_1",
      createdAt: iso(600 + i),
    }));
  }
  for (let i = 1; i <= 12; i += 1) {
    records.push(makeEvidenceRecord({
      id: `ev-fv-${i}`,
      taskId: "final_verification:gen-1",
      actorRole: "verifier",
      actorId: "final-verification-runtime",
      createdAt: iso(700 + i),
    }));
  }

  const evidenceStore = makeFakeEvidenceStore(records);
  const projection = {
    status: "running",
    planRevision: 2,
    tasks: {
      "T-SB1": { id: "T-SB1", status: "integrated", assignedWorkerId: "worker_T-SB1_1" },
      "T-OLD": { id: "T-OLD", status: "cancelled", assignedWorkerId: "worker_T-OLD_1" },
      "T-SB4a": { id: "T-SB4a", status: "running", assignedWorkerId: "worker_T-SB4a_2" },
      "final_verification:gen-1": { id: "final_verification:gen-1", kind: "final_verification", status: "running" },
    },
    guidance: {},
    reviews: {},
  } as unknown as SchedulerProjection;

  // 1. Review turn: filters by taskId + focusedWorkerId, capped to 60 newest
  const reviewEvidence = selectArchitectPromptEvidence({
    evidenceStore,
    runId: "run_1",
    reason: { type: "review_required", taskId: "T-SB4a", changeSetId: "cs-1" },
    projection,
    reviewSubmission: { taskId: "T-SB4a" } as unknown as ArchitectReviewSubmission,
  });
  assert.equal(reviewEvidence.length, 60);
  assert.equal(reviewEvidence[0]!.id, "ev-sb4-11");
  assert.equal(reviewEvidence.at(-1)!.id, "ev-sb4-70");
  assert.ok(reviewEvidence.every((entry) => !entry.id.includes("stale") && !entry.id.includes("sb1")));

  // 2. Non-review task-focused turn (task_failure_resolution_required / delivery_boundary_failed):
  //    ONLY focusTaskId + delivery:focusTaskId, capped to 40 newest
  for (const reason of [
    { type: "task_failure_resolution_required" as const, taskId: "T-SB4a", attempt: 2, failureReason: "failed" },
    {
      type: "delivery_boundary_failed" as const,
      taskId: "T-SB4a",
      boundaryId: "b-1",
      integrationRevision: "a".repeat(40),
      resolutionGeneration: 1,
    },
  ]) {
    const focused = selectArchitectPromptEvidence({ evidenceStore, runId: "run_1", reason, projection });
    assert.equal(focused.length, 40);
    assert.ok(focused.every((entry) => entry.summary.startsWith("T-SB4a:") || entry.summary.startsWith("delivery:T-SB4a:")));
    assert.ok(focused.some((entry) => entry.id === "ev-deliv-sb4-15"), "newest delivery record is preserved");
    assert.ok(focused.some((entry) => entry.id === "ev-sb4-70"), "newest task record is preserved");
    assert.ok(focused.every((entry) => !entry.id.includes("sb1") && !entry.id.includes("cancel")));
  }

  // 3. Run-level turn (plan_required / user_guidance_required):
  //    excludes settled tasks & their delivery:* records, capped to 30 newest
  const runLevel = selectArchitectPromptEvidence({
    evidenceStore,
    runId: "run_1",
    reason: { type: "user_guidance_required", guidanceId: "g-1", version: 1 },
    projection,
  });
  assert.equal(runLevel.length, 30);
  assert.ok(runLevel.every((entry) => !entry.id.includes("sb1") && !entry.id.includes("cancel")));
  assert.equal(runLevel.at(-1)!.id, "ev-fv-12");

  // 4. Final-verification run-level turn: keeps final-verification & run-level records, excludes settled tasks, caps at 30
  const finalVerif = selectArchitectPromptEvidence({
    evidenceStore,
    runId: "run_1",
    reason: {
      type: "final_verification_repair_plan_required",
      finalVerificationTaskId: "final_verification:gen-1",
      generationId: "gen-1",
      targetRevision: "b".repeat(40),
      source: { type: "mechanical_failure", failureId: "f-1", issueIds: [], factIds: [] },
      failedCategories: [],
      failedCheckIds: ["tests"],
      evidenceIds: ["ev-fv-1"],
    },
    projection,
  });
  assert.equal(finalVerif.length, 22, "10 architect + 12 final_verification records");
  assert.ok(finalVerif.every((entry) => entry.summary.startsWith("architect:") || entry.summary.startsWith("final_verification:gen-1:")));
});

test("renderRepairIssues omits settled integrated/cancelled task issues while keeping active, open-boundary, focus, and run-level issues", () => {
  const makeIssue = (issueId: string, rootCause: string, extra?: Partial<NonNullable<SchedulerProjection["repairIssues"]>[string]>) => ({
    issueId,
    rootCause,
    used: 1,
    limit: 3,
    hypotheses: [`fix ${rootCause}`],
    outcomes: ["rework_dispatched"],
    approaches: [{
      approachId: `app-${issueId}`,
      repeat: false,
      failed: true,
      dispatched: true,
      hypothesis: `approach for ${rootCause} ${"detail ".repeat(40)}`,
      diagnosticSet: ["d1"],
      evidenceIds: ["ev1"],
      failureEvidenceIds: ["ev2"],
    }],
    ...extra,
  });

  const projection = {
    status: "running",
    planRevision: 2,
    planningPolicyVersion: 1,
    projectDocsPolicyVersion: 2,
    tasks: {
      "T-SB1": { id: "T-SB1", status: "integrated" },
      "T-SB2": { id: "T-SB2", status: "cancelled" },
      "T-SB3": { id: "T-SB3", status: "integrated" }, // has open unaccepted failed delivery boundary
      "T-SB4a": { id: "T-SB4a", status: "running" },
    },
    delivery: {
      reviews: {},
      boundaries: {
        "T-SB1": [{ boundaryId: "b-sb1", taskId: "T-SB1", passed: true, checks: [], integrationRevision: "a".repeat(40) }],
        "T-SB3": [{ boundaryId: "b-sb3", taskId: "T-SB3", passed: false, checks: [], integrationRevision: "b".repeat(40) }],
      },
      taskAcceptances: {
        "T-SB1": { taskId: "T-SB1" },
      },
    },
    guidance: {},
    reviews: {},
    repairCycles: { used: 3, limit: 6 },
    repairIssues: {
      "repair:sb1-rev": makeIssue("repair:sb1-rev", "delivery-review:T-SB1:C2"),
      "repair:sb1-bnd": makeIssue("repair:sb1-bnd", "delivery-boundary:T-SB1:tests"),
      "repair:sb2-rev": makeIssue("repair:sb2-rev", "delivery-review:T-SB2:C1"),
      "repair:sb3-bnd": makeIssue("repair:sb3-bnd", "delivery-boundary:T-SB3:build"),
      "repair:sb4-rev": makeIssue("repair:sb4-rev", "delivery-review:T-SB4a:C1", {
        externalBlocker: {
          acceptanceCondition: "Needs secret token",
          evidence: ["ev1"],
          attemptedResolutions: ["checked env"],
          requiredOwnerAction: "Set token",
        },
      }),
      "repair:fv-tests": makeIssue("repair:fv-tests", "final-verification:tests"),
      "repair:verif-c1": makeIssue("repair:verif-c1", "verifier:T-SB1:C1"),
    },
  } as unknown as SchedulerProjection;

  const rendered = renderRepairIssues(projection);
  assert.doesNotMatch(rendered, /repair:sb1-rev/);
  assert.doesNotMatch(rendered, /repair:sb1-bnd/);
  assert.doesNotMatch(rendered, /repair:sb2-rev/);
  assert.match(rendered, /repair:sb3-bnd/, "integrated task with open failed delivery boundary is kept");
  assert.match(rendered, /repair:sb4-rev/, "active task issue is kept");
  assert.match(rendered, /externalBlocker: Needs secret token/, "externalBlocker on active task is kept");
  assert.match(rendered, /repair:fv-tests/, "run-level final-verification issue is kept");
  assert.match(rendered, /repair:verif-c1/, "independent verifier issue is kept");
  assert.match(rendered, /Settled repair issues omitted: 3 \(for integrated\/cancelled tasks\)\./);

  // Focusing a settled task keeps its issues visible
  const focusedRendered = renderRepairIssues(projection, "T-SB1");
  assert.match(focusedRendered, /repair:sb1-rev/);
  assert.match(focusedRendered, /repair:sb1-bnd/);
  assert.match(focusedRendered, /Settled repair issues omitted: 1 \(for integrated\/cancelled tasks\)\./);

  // When all issues are settled, still renders the run budget line + omitted summary
  const allSettledProjection = {
    ...projection,
    repairIssues: {
      "repair:sb1-rev": makeIssue("repair:sb1-rev", "delivery-review:T-SB1:C2"),
      "repair:sb2-rev": makeIssue("repair:sb2-rev", "delivery-review:T-SB2:C1"),
    },
  } as unknown as SchedulerProjection;
  const allSettledPack = buildArchitectContext({
    limits: { maxBytes: 64 * 1024, maxEstimatedTokens: 16 * 1024 },
    objective: "Ship it.",
    reason: { type: "plan_required" },
    projection: allSettledProjection,
    instructions: [],
    skills: [],
    memories: [],
    evidence: [],
    recentHistory: [],
  });
  const repairSection = allSettledPack.text.split("\n\n").find((part) => part.startsWith("## REPAIR: repair-issues"));
  assert.ok(repairSection, "repair-issues section still renders run budget + omitted summary");
  assert.match(repairSection!, /Run repair-plan budget:/);
  assert.match(repairSection!, /No open repair issues\. Settled repair issues omitted: 2 \(for integrated\/cancelled tasks\)\./);
  assert.doesNotMatch(repairSection!, /repair:sb1-rev/);
});

test("condenseSettledTaskGraph omits settled task guidance and condenses validationBudget segments while preserving totals and justification", () => {
  const heavyGuidance = "detailed guidance ".repeat(300);
  const segments = Array.from({ length: 180 }, (_, index) => ({
    segmentId: `validation-${index % 10 === 0 ? "boundary" : "evidence"}:sess:${index}`,
    kind: index % 10 === 0 ? "boundary" : "evidence",
    startedAt: "2026-11-25T00:00:00.000Z",
    durationMs: 1_500,
  }));
  const projection = {
    status: "running",
    planRevision: 2,
    planningPolicyVersion: 1,
    projectDocsPolicyVersion: 2,
    tasks: {
      "T-SB1": {
        id: "T-SB1",
        objective: "Done task",
        status: "integrated",
        dependencies: [],
        requiredCapabilities: ["code"],
        attempt: 1,
        acceptanceCriteria: [{ id: "C1", text: "Works" }],
        validationBudget: {
          summary: { budgetMs: 600_000, usedMs: 120_000, overBudget: false, scopeId: "validation-budget:run_1:T-SB1", segments },
        },
      },
      "T-SB4a": {
        id: "T-SB4a",
        objective: "Active task",
        status: "running",
        dependencies: ["T-SB1"],
        requiredCapabilities: ["code"],
        attempt: 2,
        acceptanceCriteria: [{ id: "C1", text: "Passes" }],
        validationBudget: {
          summary: { budgetMs: 600_000, usedMs: 750_000, overBudget: true, scopeId: "validation-budget:run_1:T-SB4a", segments },
          justification: "Full integration suite ran twice after retry.",
        },
      },
    },
    guidance: {
      "req-sb1-1": {
        requestId: "req-sb1-1",
        taskId: "T-SB1",
        blocking: false,
        question: heavyGuidance,
        answer: heavyGuidance,
        evidenceSequence: 1,
        version: 1,
        status: "answered",
      },
      "req-sb4-1": {
        requestId: "req-sb4-1",
        taskId: "T-SB4a",
        blocking: false,
        question: "Keep active guidance",
        answer: "Active answer",
        evidenceSequence: 2,
        version: 1,
        status: "answered",
      },
    },
    userGuidance: {},
    userGuidanceVersion: 0,
    architectQuestions: {},
    architectQuestionVersion: 0,
    reviews: {},
  } as unknown as SchedulerProjection;

  const full = architectFullTaskGraphJson(projection, "Build it.");
  const hash = "e".repeat(64);
  const pack = buildArchitectContext({
    limits: { maxBytes: 1024 * 1024, maxEstimatedTokens: 256 * 1024 },
    objective: "Build it.",
    reason: { type: "task_failure_resolution_required", taskId: "T-SB4a", attempt: 2, failureReason: "failed" },
    projection,
    taskGraphArtifactHash: hash,
    instructions: [],
    skills: [],
    memories: [],
    evidence: [],
    recentHistory: [],
  });
  const section = pack.text.split("\n\n").find((part) => part.startsWith("## TASK-GRAPH: task-graph"))!;
  assert.ok(section.startsWith(`## TASK-GRAPH: task-graph [artifact=${hash}]\n`));
  const body = section.slice(section.indexOf("\n") + 1);
  const graph = JSON.parse(body);

  assert.equal(graph.guidance["req-sb1-1"], undefined, "settled task guidance is omitted");
  assert.ok(graph.guidance["req-sb4-1"], "active task guidance is preserved");
  assert.equal(graph.tasks["T-SB1"].validationBudget, undefined, "settled task drops validationBudget");

  const activeBudget = graph.tasks["T-SB4a"].validationBudget;
  assert.equal(activeBudget.justification, "Full integration suite ran twice after retry.");
  assert.equal(activeBudget.summary.budgetMs, 600_000);
  assert.equal(activeBudget.summary.usedMs, 750_000);
  assert.equal(activeBudget.summary.overBudget, true);
  assert.equal(activeBudget.summary.scopeId, "validation-budget:run_1:T-SB4a");
  assert.equal(activeBudget.summary.segments, undefined, "raw segment array is stripped from condensed graph");
  assert.equal(activeBudget.summary.segmentCount, 180);
  assert.equal(activeBudget.summary.boundarySegmentCount, 18);
  assert.equal(activeBudget.summary.evidenceSegmentCount, 162);

  assert.ok(full.includes("req-sb1-1") && full.includes("validation-evidence:sess:1"), "full artifact retains everything");
  assert.ok(
    Buffer.byteLength(body) < Buffer.byteLength(full) / 10,
    `expected >90% reduction on task-graph (condensed=${Buffer.byteLength(body)} vs full=${Buffer.byteLength(full)})`,
  );

  const guidanceProjection: SchedulerProjection = {
    ...projection,
    guidance: {
      ...projection.guidance,
      "req-sb4-1": { ...projection.guidance["req-sb4-1"]!, answer: heavyGuidance },
      "req-dx2-open": {
        requestId: "req-dx2-open", taskId: "T-DX2", blocking: true,
        question: "How should this exact failure be resolved?", evidenceSequence: 3, version: 1, status: "open",
      },
      "req-dx2-answered": {
        requestId: "req-dx2-answered", taskId: "T-DX2", blocking: false,
        question: "What approach is already ruled out?", answer: "Preserve the previous rejection.",
        evidenceSequence: 4, version: 1, status: "answered",
      },
      "req-sb4-open": {
        requestId: "req-sb4-open", taskId: "T-SB4a", blocking: false,
        question: "Another task also has an open question.", evidenceSequence: 5, version: 1, status: "open",
      },
    },
    reviews: {
      "T-SB1": { taskId: "T-SB1", attempt: 1, status: "approved", summary: heavyGuidance, evidenceArtifactHashes: [] },
    },
  };
  const focusedPack = buildArchitectContext({
    limits: { maxBytes: 1024 * 1024, maxEstimatedTokens: 256 * 1024 },
    objective: "Build it.",
    reason: { type: "guidance_required", taskId: "T-DX2", requestId: "req-dx2-open" },
    projection: guidanceProjection,
    taskGraphArtifactHash: hash,
    instructions: [], skills: [], memories: [], evidence: [], recentHistory: [],
  });
  const focusedSection = focusedPack.text.split("\n\n").find((part) => part.startsWith("## TASK-GRAPH: task-graph"))!;
  const focused = JSON.parse(focusedSection.slice(focusedSection.indexOf("\n") + 1));
  assert.deepEqual(focused.guidance["req-dx2-open"], guidanceProjection.guidance["req-dx2-open"]);
  assert.deepEqual(focused.guidance["req-dx2-answered"], guidanceProjection.guidance["req-dx2-answered"]);
  assert.deepEqual(focused.guidance["req-sb4-open"], guidanceProjection.guidance["req-sb4-open"]);
  assert.equal(focused.guidance["req-sb4-1"].evidenceSequence, 2);
  assert.equal(focused.guidance["req-sb4-1"].answer, undefined);
  assert.equal(focused.reviews["T-SB1"].status, "approved");
  assert.equal(focused.reviews["T-SB1"].summary, undefined);
  assert.ok(focused.condensed.includes(`artifact.read ${hash}`));
  assert.equal(JSON.parse(architectFullTaskGraphJson(guidanceProjection, "Build it.")).guidance["req-sb4-1"].answer, heavyGuidance);
});

test("task review and repair prompts retain focused proof and index unrelated history", () => {
  const longHistory = "Completed work details. ".repeat(2_000);
  const guidance = (taskId: string, status: "open" | "answered", answer?: string) => ({
    requestId: `${taskId}-${status}`,
    taskId,
    status,
    blocking: status === "open",
    question: `${taskId} question`,
    answer,
    evidenceSequence: 1,
    version: 1,
  });
  const settledCriterion = { id: "old-c1", text: longHistory };
  const focusedReview = { taskId: "focus", attempt: 4, status: "rejected", summary: "Missing Windows proof", criterionVerdicts: [{ criterionId: "focus-c1", evidenceIds: ["failed-check"] }] };
  const projection = {
    projectDocsPolicyVersion: 2,
    tasks: {
      focus: { id: "focus", status: "failed", dependencies: ["prerequisite"], acceptanceCriteria: [{ id: "focus-c1", text: "Keep the exact proof" }] },
      prerequisite: { id: "prerequisite", status: "integrated", dependencies: [], acceptanceCriteria: [{ id: "required-c1", text: "Preserve the accepted contract" }] },
      settled: { id: "settled", status: "integrated", dependencies: [], acceptanceCriteria: [settledCriterion] },
      another: { id: "another", status: "running", dependencies: [] },
    },
    guidance: {
      focus: guidance("focus", "answered", "Inspect the current submission"),
      another: guidance("another", "answered", longHistory),
      waiting: guidance("another", "open"),
    },
    reviews: {
      focus: focusedReview,
      prerequisite: { taskId: "prerequisite", attempt: 1, status: "approved", summary: "Prerequisite proved" },
      settled: { taskId: "settled", attempt: 1, status: "approved", summary: longHistory },
    },
  } as unknown as SchedulerProjection;
  const hash = "e".repeat(64);
  const reasons = [
    { type: "review_required", taskId: "focus", attempt: 4, changeSetId: "change-4" },
    { type: "task_failure_resolution_required", taskId: "focus", attempt: 4, failureReason: "rejected" },
  ] as const;
  for (const reason of reasons) {
    const pack = buildArchitectContext({
      limits: { maxBytes: 1024 * 1024, maxEstimatedTokens: 256 * 1024 },
      objective: "Finish the build.", reason, projection, taskGraphArtifactHash: hash,
      instructions: [], skills: [], memories: [], evidence: [], recentHistory: [],
    });
    const section = pack.text.split("\n\n").find((part) => part.startsWith("## TASK-GRAPH: task-graph"))!;
    const graph = JSON.parse(section.slice(section.indexOf("\n") + 1));
    assert.deepEqual(graph.tasks.focus.acceptanceCriteria, projection.tasks.focus!.acceptanceCriteria);
    assert.deepEqual(graph.tasks.prerequisite.acceptanceCriteria, projection.tasks.prerequisite!.acceptanceCriteria);
    assert.deepEqual(graph.reviews.focus, focusedReview);
    assert.equal(graph.reviews.prerequisite.summary, "Prerequisite proved");
    assert.equal(graph.guidance.focus.answer, "Inspect the current submission");
    assert.equal(graph.guidance.waiting.question, "another question");
    assert.equal(graph.guidance.another.answer, undefined);
    assert.equal(graph.guidance.another.evidenceSequence, 1);
    assert.deepEqual(graph.tasks.settled.acceptanceCriterionIds, [settledCriterion.id]);
    assert.equal(graph.reviews.settled.status, "approved");
    assert.ok(graph.condensed.includes(`artifact.read ${hash}`));
    assert.ok(!section.includes(longHistory));
  }
  const full = JSON.parse(architectFullTaskGraphJson(projection, "Finish the build."));
  assert.deepEqual(full.tasks.settled.acceptanceCriteria, [settledCriterion]);
  assert.equal(full.reviews.settled.summary, longHistory);
  assert.equal(full.guidance.another.answer, longHistory);
});

test("review_task inputSchema exposes planRevisionId and planDigest on findingDispositions items", async () => {
  const { createArchitectTools } = await import("../src/architect-tools.js");
  const tools = createArchitectTools({
    store: { append: () => { throw new Error("unused"); }, readRun: () => [], close: () => {} },
    artifacts: { get: async () => Buffer.alloc(0), put: async () => ({ hash: "a".repeat(64), mediaType: "text/plain", byteLength: 0 }), verify: async () => ({ hash: "a".repeat(64), mediaType: "text/plain", byteLength: 0 }), verifySync: () => ({ hash: "a".repeat(64), mediaType: "text/plain", byteLength: 0 }), list: () => [] } as never,
    evidenceStore: { record: () => { throw new Error("unused"); }, list: () => [], getByIds: () => [], close: () => {} },
  });
  const reviewTool = tools.find((tool) => tool.definition.name === "review_task");
  assert.ok(reviewTool, "review_task tool exists");
  const schema = reviewTool.definition.inputSchema as {
    properties: { findingDispositions: { items: { properties: Record<string, unknown> } } };
  };
  const itemProps = schema.properties.findingDispositions.items.properties;
  assert.ok(itemProps.planRevisionId, "findingDispositions schema must include planRevisionId");
  assert.ok(itemProps.planDigest, "findingDispositions schema must include planDigest");
  const valid = reviewTool.validate({
    taskId: "T-SB4a",
    decision: "approved",
    summary: "Approved",
    evidenceArtifactHashes: ["a".repeat(64)],
    findingDispositions: [{
      findingId: "submission-scope:1",
      resolution: "plan_reconciled",
      rationale: "Updated writableSurfaces in rev-10",
      planRevisionId: "rev-10",
      planDigest: "b".repeat(64),
    }],
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    const parsed = valid.value as { findingDispositions?: Array<{ planRevisionId?: string; planDigest?: string }> };
    assert.equal(parsed.findingDispositions?.[0]?.planRevisionId, "rev-10");
    assert.equal(parsed.findingDispositions?.[0]?.planDigest, "b".repeat(64));
  }
  const emptyPlanId = reviewTool.validate({
    taskId: "T-SB4a",
    decision: "approved",
    summary: "Approved",
    evidenceArtifactHashes: ["a".repeat(64)],
    findingDispositions: [{
      findingId: "submission-scope:1",
      resolution: "plan_reconciled",
      rationale: "Updated",
      planRevisionId: "   ",
    }],
  });
  assert.equal(emptyPlanId.ok, false, "blank planRevisionId must be rejected");
});

test("inspect_evidence resolves unique prefixes past 100 records, accepts bare hex prefixes, and caps miss hints", async () => {
  const { createEvidenceTools } = await import("../src/evidence-tools.js");
  const records: EvidenceRecord[] = [];
  for (let i = 0; i < 130; i += 1) {
    const hex = i.toString(16).padStart(8, "0") + "a".repeat(56);
    records.push(makeEvidenceRecord({
      id: `evidence_${hex}`,
      taskId: "T-SB4a",
      actorRole: "worker",
      actorId: "worker_1",
      createdAt: new Date(Date.UTC(2026, 10, 25, 0, 0, i)).toISOString(),
    }));
  }
  const store = makeFakeEvidenceStore(records);
  const tools = createEvidenceTools({
    store,
    artifacts: { get: async () => Buffer.alloc(0) } as never,
    taskId: "T-SB4a",
  });
  const inspect = tools.find((tool) => tool.definition.name === "inspect_evidence")!;
  const ctx = { runId: "run_1", sessionId: "s1", actor: { role: "architect" as const, id: "architect_1" } };

  // Record #125 is past the default 100-item list() limit and should still resolve by evidence_ prefix and bare hex prefix.
  const targetHex = (125).toString(16).padStart(8, "0");
  const byPrefixed = await inspect.execute({ taskId: "T-SB4a", evidenceId: `evidence_${targetHex}` }, ctx);
  assert.equal(byPrefixed.isError, false);
  assert.match(JSON.stringify(byPrefixed.content), new RegExp(`evidence_${targetHex}`));

  const byBareHex = await inspect.execute({ taskId: "T-SB4a", evidenceId: targetHex }, ctx);
  assert.equal(byBareHex.isError, false);
  assert.match(JSON.stringify(byBareHex.content), new RegExp(`evidence_${targetHex}`));

  // Models occasionally pass literal taskId: "current"; resolve it to the active task scope (and its paired delivery/worker scope).
  const byCurrentAlias = await inspect.execute({ taskId: "current", evidenceId: `evidence_${targetHex}` }, ctx);
  assert.equal(byCurrentAlias.isError, false);
  assert.match(JSON.stringify(byCurrentAlias.content), new RegExp(`evidence_${targetHex}`));

  const reviewTools = createEvidenceTools({
    store,
    artifacts: { get: async () => Buffer.alloc(0) } as never,
    taskId: "delivery:T-SB4a",
  });
  const reviewInspect = reviewTools.find((tool) => tool.definition.name === "inspect_evidence")!;
  const reviewCurrentAlias = await reviewInspect.execute({ taskId: "current", evidenceId: `evidence_${targetHex}` }, ctx);
  assert.equal(reviewCurrentAlias.isError, false, "delivery reviewer passing taskId: 'current' resolves paired worker evidence");
  assert.match(JSON.stringify(reviewCurrentAlias.content), new RegExp(`evidence_${targetHex}`));

  // A 64-hex artifact hash miss gives an artifact.read hint and lists only the latest 8 IDs (bounded error size).
  const artifactMiss = await inspect.execute({ taskId: "T-SB4a", evidenceId: "f".repeat(64) }, ctx);
  assert.equal(artifactMiss.isError, true);
  const missText = JSON.stringify(artifactMiss.content);
  assert.match(missText, /artifact\.read/);
  assert.match(missText, /122 earlier omitted/);
  assert.ok(Buffer.byteLength(missText) < 2_000, `error response should stay compact, got ${Buffer.byteLength(missText)}`);
});

test("git.diff schema exposes statOnly and paths filters", async () => {
  const { createGitTools } = await import("../src/git-tools.js");
  const diffTool = createGitTools().find((tool) => tool.definition.name === "git.diff");
  assert.ok(diffTool);
  const props = (diffTool.definition.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.ok(props.statOnly, "git.diff schema exposes statOnly");
  assert.ok(props.paths, "git.diff schema exposes paths");
});

test("BuildRuntime keeps Architect lifecycle tool list identical across execution-phase mode transitions", async () => {
  const { BuildRuntime } = await import("../src/build-runtime.js");
  const { SqliteSchedulerStore } = await import("../src/sqlite-scheduler-store.js");
  const store = new SqliteSchedulerStore(":memory:");
  const runId = "run-stable-tools";
  const observedToolLists: Array<{ reason: string; names: string[] }> = [];
  let stepCount = 0;
  try {
    store.append({
      runId,
      type: "run.initialized",
      occurredAt: "2026-11-26T00:00:00.000Z",
      actor: { role: "runner", id: "test" },
      idempotencyKey: "init",
      payload: { objective: "Test stable execution tools" },
    });
    store.append({
      runId,
      type: "plan.created",
      occurredAt: "2026-11-26T00:00:01.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan-1",
      payload: {
        revision: 1,
        tasks: [
          {
            id: "T1",
            objective: "Task 1",
            dependencies: [],
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "C1", text: "Done" }],
            acceptanceCriteriaVersion: 1,
            status: "planned",
            attempt: 0,
          },
        ],
      },
    });
    store.append({
      runId,
      type: "task.transitioned",
      occurredAt: "2026-11-26T00:00:01.100Z",
      actor: { role: "runner", id: "test" },
      idempotencyKey: "t1-assigned",
      payload: { taskId: "T1", status: "assigned", patch: { attempt: 1, assignedWorkerId: "worker_1" } },
    });
    store.append({
      runId,
      type: "task.transitioned",
      occurredAt: "2026-11-26T00:00:01.200Z",
      actor: { role: "runner", id: "test" },
      idempotencyKey: "t1-running",
      payload: { taskId: "T1", status: "running" },
    });
    store.append({
      runId,
      type: "guidance.requested",
      occurredAt: "2026-11-26T00:00:02.000Z",
      actor: { role: "worker", id: "worker_1" },
      idempotencyKey: "g-1",
      payload: { requestId: "req-1", taskId: "T1", question: "Need guidance", blocking: true, evidenceSequence: 0 },
    });
    const runtime = new BuildRuntime({
      runId,
      store,
      runPolicy: "finish",
      architectDriver: {
        run: async (request) => {
          stepCount += 1;
          observedToolLists.push({
            reason: request.reason.type,
            names: request.tools.definitions().map((tool) => tool.name),
          });
          if (request.reason.type === "guidance_required") {
            const ans = await request.tools.invoke({
              type: "tool_call",
              callId: "ans-1",
              name: "answer_guidance",
              arguments: { requestId: "req-1", expectedVersion: 1, answer: "Proceed" },
            }, request.context);
            assert.equal(ans.isError, false, JSON.stringify(ans.error));
          } else {
            const asked = await request.tools.invoke({
              type: "tool_call",
              callId: `ask-${stepCount}`,
              name: "ask_user",
              arguments: { questionId: `q-${stepCount}`, version: 1, decisionKind: "authority_decision", question: "Stop test" },
            }, request.context);
            assert.equal(asked.isError, false, JSON.stringify(asked.error));
          }
        },
      },
      workerDriver: {
        run: async () => ({ type: "paused", reason: "test" }),
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "a".repeat(40) }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-11-26T00:00:03.000Z",
    });

    await runtime.step();
    assert.equal(observedToolLists.length, 1);
    assert.equal(observedToolLists[0]!.reason, "guidance_required");

    // Transition to a second execution reason (user_guidance_required) and verify identical tool order & names.
    runtime.submitUserGuidance({
      guidanceId: "ug-1",
      version: 1,
      idempotencyKey: "ug-1",
      text: "Check edge case",
    });
    await runtime.step();
    assert.equal(observedToolLists.length, 2);
    assert.equal(observedToolLists[1]!.reason, "user_guidance_required");
    assert.deepEqual(
      observedToolLists[1]!.names,
      observedToolLists[0]!.names,
      "Architect tool list must remain byte-identical across execution-phase mode transitions for Anthropic prompt caching",
    );
  } finally {
    store.close();
  }
});
