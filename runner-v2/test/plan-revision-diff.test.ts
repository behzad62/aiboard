import assert from "node:assert/strict";
import test from "node:test";
import { planRevisionDiff } from "../src/plan-revision-diff.js";
import type { ExecutionPlanRevision } from "../src/planning-contracts.js";

function makeRevision(
  revisionId: string,
  tasks: Array<{ id: string; outcome: string; dependencies?: string[]; dod?: string }>,
): ExecutionPlanRevision {
  return {
    revisionId,
    runId: "run_diff",
    sourceManifestId: "manifest_1",
    sourceManifestDigest: "a".repeat(64),
    workflowPolicyVersion: 1,
    createdAt: "2026-11-25T00:00:00.000Z",
    digest: "b".repeat(64),
    requirements: [],
    phases: [],
    planningDecisions: [],
    validationObligations: [],
    tasks: tasks.map((task) => ({
      id: task.id,
      phaseId: "phase-1",
      requirementIds: ["R1"],
      requiredBase: `accepted plan revision ${revisionId}`,
      outcome: { user: task.outcome, system: task.outcome },
      dependencies: task.dependencies ?? [],
      writableSurfaces: [`src/${task.id}.ts`],
      forbiddenSurfaces: [],
      acceptance: {
        definitionOfDone: task.dod ?? `Done for ${task.id}`,
        verificationCommands: [],
        acceptanceCriteria: [{ id: "C1", text: `Criterion for ${task.id}` }],
      },
      cleanup: { cleanup: "none", recovery: "none", rollback: "none" },
    })) as unknown as ExecutionPlanRevision["tasks"],
  };
}

test("planRevisionDiff expands coupled unchanged tasks and includes priorChangedTasks while keeping unrelated tasks compact", () => {
  const longOutcome = "A".repeat(200);
  const prior = makeRevision("rev-8", [
    { id: "T-UNRELATED", outcome: longOutcome },
    { id: "T-SB4a", outcome: "Original SB4a outcome", dod: "Old DoD" },
    { id: "T-PROCOBS", outcome: longOutcome, dependencies: ["T-SB4a"], dod: "Fix >90s late observation hang" },
  ]);
  const current = makeRevision("rev-9", [
    { id: "T-UNRELATED", outcome: longOutcome },
    { id: "T-SB4a", outcome: "Updated SB4a outcome; >90s check relocated to T-PROCOBS", dod: "New DoD citing T-PROCOBS" },
    { id: "T-PROCOBS", outcome: longOutcome, dependencies: ["T-SB4a"], dod: "Fix >90s late observation hang" },
  ]);

  const diff = planRevisionDiff(prior, current);
  assert.deepEqual(
    diff.tasks.changed.map((t) => (t as { id: string }).id),
    ["T-SB4a"],
  );
  assert.equal(diff.priorChangedTasks?.length, 1);
  assert.equal((diff.priorChangedTasks?.[0] as { acceptance: { definitionOfDone: string } }).acceptance.definitionOfDone, "Old DoD");

  // Unchanged list keeps exact length (2), with T-PROCOBS expanded in full and T-UNRELATED truncated!
  assert.equal(diff.tasks.unchanged.length, 2);
  const unrelated = diff.tasks.unchanged.find((t) => (t as { id: string }).id === "T-UNRELATED") as Record<string, unknown>;
  const procobs = diff.tasks.unchanged.find((t) => (t as { id: string }).id === "T-PROCOBS") as Record<string, unknown>;
  assert.equal("acceptance" in unrelated, false, "unrelated unchanged task stays compact");
  assert.ok(String(unrelated.outcome).endsWith("…"), "unrelated unchanged outcome stays truncated");
  assert.ok("acceptance" in procobs, "coupled unchanged task T-PROCOBS rides in full");
  assert.equal((procobs.acceptance as { definitionOfDone: string }).definitionOfDone, "Fix >90s late observation hang");
});

test("planRevisionDiff matches named tasks without expanding shorter ids contained in them", () => {
  const tasks = [
    { id: "T-SNAPSHOT", outcome: "Original snapshot" },
    { id: "T-NAMED", outcome: "Referenced by name" },
    { id: "T.PRIVATE", outcome: "Referenced by an id with punctuation" },
    { id: "T-FIXTURE", outcome: "Referenced in a fixture path" },
    { id: "T-DEPENDENCY", outcome: "Needed by the changed task" },
  ];
  const prior = makeRevision("rev-8", [
    ...tasks,
    { id: "T-SNAPSHOT-SMOKE", outcome: "Original smoke test" },
  ]);
  const current = makeRevision("rev-9", [
    ...tasks,
    {
      id: "T-SNAPSHOT-SMOKE",
      outcome: "Check T-SNAPSHOT-SMOKE with T-NAMED, T.PRIVATE, and tests/T-FIXTURE-case.ts",
      dependencies: ["T-DEPENDENCY"],
    },
  ]);

  const diff = planRevisionDiff(prior, current);
  const unchanged = diff.tasks.unchanged as { id: string; acceptance?: unknown }[];
  assert.deepEqual(
    unchanged.filter((task) => task.acceptance !== undefined).map((task) => task.id),
    ["T-NAMED", "T.PRIVATE", "T-FIXTURE", "T-DEPENDENCY"],
  );
  assert.deepEqual(unchanged.find((task) => task.id === "T-SNAPSHOT"), {
    id: "T-SNAPSHOT",
    outcome: "Original snapshot",
  });
});
