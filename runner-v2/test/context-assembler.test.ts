import assert from "node:assert/strict";
import test from "node:test";

import {
  ContextAssembler,
  ProtectedContextOverflowError,
  splitStaticInstructionSections,
} from "../src/context-assembler.js";
import {
  buildArchitectContext,
  buildWorkerContext,
  RUNNER_KERNEL_INVARIANTS,
} from "../src/agent-prompts.js";
import type { SchedulerProjection } from "../src/scheduler-store.js";

test("context assembler protects intent and guidance before optional history", () => {
  const assembler = new ContextAssembler({ maxBytes: 420, maxEstimatedTokens: 200 });
  const pack = assembler.assemble([
    { id: "invariants", kind: "system", required: true, priority: 1000, content: "Never infer completion from prose." },
    { id: "task", kind: "task", required: true, priority: 1000, content: "Implement task A exactly." },
    { id: "guidance", kind: "guidance", required: true, priority: 1000, content: "Architect: use API B." },
    { id: "instructions", kind: "instructions", required: false, priority: 90, content: "Project instruction." },
    { id: "history-old", kind: "history", required: false, priority: 1, content: "old ".repeat(100) },
  ]);
  assert.match(pack.text, /Never infer completion/);
  assert.match(pack.text, /Implement task A/);
  assert.match(pack.text, /use API B/);
  assert.match(pack.text, /Project instruction/);
  assert.doesNotMatch(pack.text, /old old/);
  assert.deepEqual(pack.omissions.map((item) => item.id), ["history-old"]);
  assert.equal(pack.byteLength <= 420, true);
  assert.equal(pack.estimatedTokens <= 200, true);
  assert.equal(/\.\.\.$/.test(pack.text), false, "sections are omitted, never silently truncated");
});

test("protected context overflow fails mechanically instead of dropping task intent", () => {
  const assembler = new ContextAssembler({ maxBytes: 20, maxEstimatedTokens: 100 });
  assert.throws(
    () => assembler.assemble([
      { id: "task", kind: "task", required: true, priority: 1000, content: "This protected task is longer than the budget." },
    ]),
    (error: unknown) =>
      error instanceof ProtectedContextOverflowError &&
      error.requiredSectionIds.includes("task")
  );
});

test("worker context carries provenance for instructions, skills, memory, and evidence", () => {
  const workspaceBaseline = "a".repeat(40);
  const currentIntegration = "b".repeat(40);
  const input = {
    limits: { maxBytes: 8_000, maxEstimatedTokens: 4_000 },
    task: {
      id: "task_a",
      objective: "Implement durable retries",
      dependencies: [],
      status: "running",
      requiredCapabilities: ["code"],
      attempt: 1,
      workspaceBaselineRevision: workspaceBaseline,
    },
    guidance: [
      { requestId: "g1", answer: "Preserve the existing API.", version: 2 },
    ],
    instructions: [
      {
        relativePath: "AGENTS.md",
        scopeDirectory: "",
        digest: "a".repeat(64),
        byteLength: 20,
        content: "Run focused tests first.",
      },
    ],
    skills: [
      {
        id: ".agents/skills/testing",
        name: "testing",
        description: "Test safely",
        relativePath: ".agents/skills/testing/SKILL.md",
        digest: "b".repeat(64),
        byteLength: 18,
        source: "project",
        content: "Inspect before editing.",
      },
    ],
    memories: [
      {
        id: "memory_1",
        projectId: "project_a",
        runId: "old_run",
        content: "Use WAL for SQLite stores.",
        concepts: ["sqlite"],
        status: "promoted",
        proposedBy: { role: "worker", id: "worker_old" },
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
    ],
    repositorySnapshot: "HEAD abc123; clean",
    evidence: [
      { id: "evidence_1", summary: "npm test exited 0", artifactHashes: ["c".repeat(64)] },
    ],
    recentHistory: ["Earlier worker message"],
  } satisfies Parameters<typeof buildWorkerContext>[0];
  const pack = buildWorkerContext(input);
  assert.match(pack.text, new RegExp(RUNNER_KERNEL_INVARIANTS.split("\\n")[0]));
  assert.match(pack.text, /AGENTS\.md/);
  assert.match(pack.text, /\.agents\/skills\/testing\/SKILL\.md/);
  assert.match(pack.text, /memory_1/);
  assert.match(pack.text, /evidence_1/);
  assert.match(pack.text, /Preserve the existing API/);
  assert.equal(pack.digest.length, 64);

  const stale = buildWorkerContext({ ...input, integrationState: { integrationRevision: currentIntegration } });
  const notice = stale.sections.find((section) => section.id === "task-baseline");
  assert.equal(notice?.required, true);
  assert.ok(stale.text.includes(`The current integration revision is ${currentIntegration}`));
  assert.match(stale.text, /before running long validation/);

  const current = { integrationRevision: workspaceBaseline };
  assert.equal(buildWorkerContext({ ...input, integrationState: current }).digest, pack.digest);
  const docsOnly = {
    integrationRevision: currentIntegration,
    projectDocsPolicyVersion: 2,
    projectDocs: { snapshots: [{ revision: currentIntegration, commit: workspaceBaseline, parent: currentIntegration }] },
  };
  assert.equal(buildWorkerContext({ ...input, integrationState: docsOnly }).digest, pack.digest);

  const budgetTotals = { budgetMs: 1_000, usedMs: 1_200, overBudget: true, scopeId: "validation-budget:run:task_a" };
  const segments = [
    { segmentId: "previous-test", kind: "evidence" as const, startedAt: "2026-07-01T00:00:00.000Z", durationMs: 800 },
    { segmentId: "previous-boundary", kind: "boundary" as const, startedAt: "2026-07-01T00:00:01.000Z", durationMs: 400 },
  ];
  const validationBudget = { summary: { ...budgetTotals, segments }, justification: "The test covered recovery." };
  const retryPack = buildWorkerContext({ ...input, task: { ...input.task, attempt: 2, validationBudget } });
  const taskSection = retryPack.text.split("\n\n").find((part) => part.startsWith("## TASK: current-task"));
  assert.ok(taskSection);
  const retryTask = JSON.parse(taskSection.slice(taskSection.indexOf("\n") + 1));
  assert.deepEqual(retryTask.validationBudget, {
    justification: validationBudget.justification,
    summary: { ...budgetTotals, segmentCount: 2, evidenceSegmentCount: 1, boundarySegmentCount: 1 },
  });
  assert.equal(validationBudget.summary.segments.length, 2);
});

test("Architect review context protects the immutable current submission descriptor", () => {
  const pack = buildArchitectContext({
    limits: { maxBytes: 8_000, maxEstimatedTokens: 4_000 },
    objective: "Add camera controls without removing visual effects.",
    reason: { type: "review_required", taskId: "task_camera", changeSetId: "change_8" },
    projection: {
      status: "running",
      planRevision: 8,
      tasks: {},
      guidance: {},
      reviews: {},
    } as unknown as SchedulerProjection,
    reviewSubmission: {
      taskId: "task_camera",
      attempt: 8,
      changeSetId: "change_8",
      baselineRevision: "a".repeat(40),
      taskRevision: "b".repeat(40),
      changedPaths: ["src/renderer.js"],
      diffArtifactHash: "c".repeat(64),
      evidenceArtifactHashes: ["d".repeat(64)],
    },
    instructions: [],
    skills: [],
    memories: [],
    evidence: [],
    recentHistory: [],
  });

  assert.match(pack.text, /CURRENT-SUBMISSION/);
  assert.match(pack.text, new RegExp("c".repeat(64)));
  assert.match(pack.text, /src\/renderer\.js/);
  assert.equal(
    pack.sections.find((section) => section.id === "current-submission")?.required,
    true
  );
});

test("Architect context protects durable steering questions and their exact resume checkpoint", () => {
  const pack = buildArchitectContext({
    limits: { maxBytes: 8_000, maxEstimatedTokens: 4_000 },
    objective: "Build the immutable original application.",
    reason: { type: "plan_required" },
    projection: {
      runId: "run-question",
      status: "running",
      initialObjective: "Build the immutable original application.",
      planRevision: 0,
      tasks: {},
      guidance: {},
      userGuidance: {},
      userGuidanceVersion: 0,
      architectQuestions: {
        "question-deploy": {
          questionId: "question-deploy",
          version: 1,
          decisionKind: "authority_decision",
          question: "Choose the authoritative deployment target.",
          checkpoint: { reason: { type: "plan_required" }, sequence: 4 },
          status: "answered",
          answer: "Use the existing staging target.",
          resumeStatus: "started",
          resumeStartedSequence: 6,
        },
      },
      architectQuestionVersion: 1,
      reviews: {},
      runtime: { providerHealth: {}, workerAssignments: {}, architect: {} },
      lastSequence: 6,
    },
    instructions: [],
    skills: [],
    memories: [],
    evidence: [],
    recentHistory: [],
  });

  assert.match(pack.text, /architectQuestions/);
  assert.match(pack.text, /question-deploy/);
  assert.match(pack.text, /resumeStartedSequence/);
  assert.match(pack.text, /Build the immutable original application/);
});

test("included sections surface sourceDigest and artifactHash provenance", () => {
  const assembler = new ContextAssembler({ maxBytes: 4_096, maxEstimatedTokens: 1_024 });
  const pack = assembler.assemble([
    { id: "kernel-invariants", kind: "system", required: true, priority: 1000, content: "Use native tools." },
    {
      id: "instruction:AGENTS.md",
      kind: "instructions",
      required: false,
      priority: 900,
      content: "Keep it small.",
      sourceDigest: "d".repeat(64),
    },
    {
      id: "evidence:e1",
      kind: "evidence",
      required: false,
      priority: 500,
      content: "npm test exited 0",
      artifactHash: "e".repeat(64),
    },
    {
      id: "skill:testing",
      kind: "skill",
      required: false,
      priority: 800,
      content: "Inspect before editing.",
      sourceDigest: "f".repeat(64),
      artifactHash: "a".repeat(64),
    },
  ]);
  assert.equal(pack.sections[1]?.sourceDigest, "d".repeat(64));
  assert.equal(pack.sections[1]?.artifactHash, undefined);
  assert.equal(pack.sections[2]?.artifactHash, "a".repeat(64));
  assert.equal(pack.sections[2]?.sourceDigest, "f".repeat(64));
  assert.equal(pack.sections[3]?.artifactHash, "e".repeat(64));
  assert.equal(pack.sections[3]?.sourceDigest, undefined);
});

test("splitStaticInstructionSections extracts INSTRUCTIONS blocks while keeping dynamic sections intact", () => {
  const assembler = new ContextAssembler({ maxBytes: 8_192, maxEstimatedTokens: 2_048 });
  const pack = assembler.assemble([
    { id: "kernel-invariants", kind: "system", required: true, priority: 1000, content: "Use native tools." },
    { id: "task-graph", kind: "task-graph", required: true, priority: 950, content: "{\"tasks\":[]}" },
    { id: "instruction:AGENTS.md", kind: "instructions", required: false, priority: 900, content: "Repo rules\n## Subheading inside AGENTS" },
    { id: "instruction:CLAUDE.md", kind: "instructions", required: false, priority: 900, content: "Claude rules" },
    { id: "skill:playwright-cli", kind: "skill", required: false, priority: 800, content: "Browse with playwright-cli" },
  ]);
  const split = splitStaticInstructionSections(pack.text);
  assert.match(split.staticInstructions, /## INSTRUCTIONS: instruction:AGENTS\.md/);
  assert.match(split.staticInstructions, /## INSTRUCTIONS: instruction:CLAUDE\.md/);
  assert.match(split.staticInstructions, /Subheading inside AGENTS/);
  assert.doesNotMatch(split.dynamicText, /## INSTRUCTIONS:/);
  assert.match(split.dynamicText, /## SYSTEM: kernel-invariants/);
  assert.match(split.dynamicText, /## TASK-GRAPH: task-graph/);
  assert.match(split.dynamicText, /## SKILL: skill:playwright-cli/);
});

test("Architect repair context shows each approach's failure-evidence ids", () => {
  const pack = buildArchitectContext({
    limits: { maxBytes: 8_000, maxEstimatedTokens: 4_000 },
    objective: "Fix the failing tests.",
    reason: { type: "final_verification_repair_plan_required" },
    projection: {
      status: "running",
      planRevision: 1,
      planningPolicyVersion: 1,
      tasks: {},
      guidance: {},
      reviews: {},
      repairIssues: {
        "repair:tests": {
          issueId: "repair:tests",
          rootCause: "final-verification:tests",
          used: 1,
          limit: 3,
          hypotheses: ["first remedy"],
          outcomes: ["failed"],
          approaches: [{
            approachId: "a1",
            repeat: false,
            failed: true,
            hypothesis: "first remedy",
            diagnosticSet: ["d1"],
            evidenceIds: ["d1"],
            failureEvidenceIds: ["check-ev-1"],
          }],
        },
      },
    } as unknown as SchedulerProjection,
    instructions: [],
    skills: [],
    memories: [],
    evidence: [],
    recentHistory: [],
  });
  const sectionIds = pack.sections.map((entry) => entry.id);
  assert.ok(sectionIds.includes("repair-issues"), "the repair-issues section rides the Architect turn");
  assert.match(pack.text, /failureEvidence=\[check-ev-1\]/);
});

test("same context inputs produce byte-identical packs", () => {
  const assembler = new ContextAssembler({ maxBytes: 1_000, maxEstimatedTokens: 1_000 });
  const sections = [
    { id: "b", kind: "memory", required: false, priority: 1, content: "B" },
    { id: "a", kind: "task", required: true, priority: 100, content: "A" },
  ];
  assert.deepEqual(assembler.assemble(sections), assembler.assemble(sections));
});
