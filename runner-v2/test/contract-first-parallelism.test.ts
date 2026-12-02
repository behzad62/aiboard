import assert from "node:assert/strict";
import test from "node:test";

import {
  analyzePlanParallelism,
  effectiveImplementationDependencies,
  effectiveIntegrationDependencies,
  validateTaskContractGraph,
  type ExecutionTaskContract,
} from "../src/planning-contracts.js";
import type { BuildTask } from "../src/task-contracts.js";
import {
  dependencyBlockReason,
  integrationDependencyBlockReason,
  readyTaskIds,
} from "../src/task-graph.js";

function makeContract(id: string, overrides: Partial<ExecutionTaskContract> = {}): ExecutionTaskContract {
  return {
    id,
    lineage: [],
    accountablePhaseId: "P1",
    requirementIds: ["REQ-1"],
    outcome: { user: `Deliver ${id}`, system: `${id} complete` },
    scope: { includes: [`src/${id}.ts`], excludes: ["docs/project/STATE.md"] },
    writableSurfaces: [`src/${id}.ts`],
    forbiddenSurfaces: ["docs/project/STATE.md"],
    dependencies: [],
    requiredBase: "rev-1",
    inputs: ["plan"],
    outputs: [`src/${id}.ts`],
    steps: ["implement"],
    acceptance: { criteria: [{ id: "c1", text: `${id} works` }], definitionOfDone: "tests pass" },
    validation: { targetedRationale: "unit", affectedScopeRationale: "module" },
    negativeProofApplicability: { applicable: false, rationale: "new" },
    reviewCriteria: ["review"],
    integrationChecks: ["tests"],
    cleanup: { cleanup: "none", recovery: "retry", rollback: "revert" },
    requirementCriteriaMap: [{ taskLocalCriterionId: "c1", requirementId: "REQ-1" }],
    ...overrides,
  };
}

test("P1-1: contract-first implementationDependencies vs integrationDependencies allow parallel implementation with ordered integration", () => {
  const c0 = makeContract("T-CONTRACT", { writableSurfaces: ["src/types.ts"] });
  const cA = makeContract("T-IMPL-A", {
    writableSurfaces: ["src/a.ts"],
    dependencies: ["T-CONTRACT"],
  });
  const cB = makeContract("T-IMPL-B", {
    writableSurfaces: ["src/b.ts"],
    dependencies: ["T-CONTRACT"],
    integrationDependencies: ["T-IMPL-A"],
  });

  assert.equal(validateTaskContractGraph([c0, cA, cB]).valid, true);
  assert.deepEqual(effectiveImplementationDependencies(cB), ["T-CONTRACT"]);
  assert.deepEqual(effectiveIntegrationDependencies(cB), ["T-CONTRACT", "T-IMPL-A"]);

  // Cycle introduced via integrationDependencies must still be rejected.
  const cyclicA = makeContract("T-IMPL-A", {
    dependencies: ["T-CONTRACT"],
    integrationDependencies: ["T-IMPL-B"],
  });
  assert.equal(validateTaskContractGraph([c0, cyclicA, cB]).valid, false);

  // Runtime task graph: once T-CONTRACT is integrated, BOTH T-IMPL-A and T-IMPL-B are ready concurrently!
  const tasks: BuildTask[] = [
    {
      id: "T-CONTRACT",
      objective: "types",
      dependencies: [],
      status: "integrated",
      requiredCapabilities: [],
      attempt: 1,
    },
    {
      id: "T-IMPL-A",
      objective: "impl a",
      dependencies: ["T-CONTRACT"],
      status: "planned",
      requiredCapabilities: [],
      attempt: 0,
    },
    {
      id: "T-IMPL-B",
      objective: "impl b",
      dependencies: ["T-CONTRACT"],
      implementationDependencies: ["T-CONTRACT"],
      integrationDependencies: ["T-IMPL-A"],
      status: "planned",
      requiredCapabilities: [],
      attempt: 0,
    },
  ];
  assert.deepEqual(readyTaskIds(tasks), ["T-IMPL-A", "T-IMPL-B"]);
  assert.equal(dependencyBlockReason(tasks, "T-IMPL-B"), undefined);

  // If T-IMPL-B finishes and is approved while T-IMPL-A is still running, T-IMPL-B MUST wait to integrate until T-IMPL-A is integrated.
  tasks[1]!.status = "running";
  tasks[2]!.status = "approved";
  assert.match(integrationDependencyBlockReason(tasks, "T-IMPL-B") ?? "", /T-IMPL-A/);

  // Once T-IMPL-A integrates, T-IMPL-B's integration gate clears!
  tasks[1]!.status = "integrated";
  assert.equal(integrationDependencyBlockReason(tasks, "T-IMPL-B"), undefined);
});

test("P1-1: analyzePlanParallelism flags serial chains and overly broad wildcard write surfaces", () => {
  const serial = [
    makeContract("T1", { writableSurfaces: ["."] }),
    makeContract("T2", { dependencies: ["T1"], writableSurfaces: ["runner-v2/**"] }),
    makeContract("T3", { dependencies: ["T2"], writableSurfaces: ["src/t3.ts"] }),
  ];
  const report = analyzePlanParallelism(serial);
  assert.equal(report.taskCount, 3);
  assert.equal(report.criticalPathLength, 3);
  assert.equal(report.maxWidth, 1);
  assert.ok(report.wildcardSurfaces.some((w) => w.taskId === "T1" && w.surface === "."));
  assert.ok(report.wildcardSurfaces.some((w) => w.taskId === "T2" && w.surface === "runner-v2/**"));
  assert.ok(report.hints.length >= 2);
});
