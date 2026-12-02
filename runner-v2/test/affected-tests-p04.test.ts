import assert from "node:assert/strict";
import test from "node:test";

import {
  computeAffectedTests,
  isRunnableTestFile,
} from "../src/affected-tests.js";

test("P0-4: isRunnableTestFile excludes non-executable docs/json specs and metadata directories", () => {
  assert.equal(
    isRunnableTestFile(".superpowers/sdd/2026-09-11-p6-completion/task10/acceptance-main.spec.json"),
    false,
  );
  assert.equal(
    isRunnableTestFile(".superpowers/sdd/2026-09-06/evidence/test-time-profile.md"),
    false,
  );
  assert.equal(isRunnableTestFile("docs/test-plan.md"), false);
  assert.equal(isRunnableTestFile("fixtures/sample.spec.json"), false);
  assert.equal(isRunnableTestFile("types/foo.test.d.ts"), false);
  // Real runnable tests stay runnable.
  assert.equal(isRunnableTestFile("runner-v2/test/affected-tests.test.ts"), true);
  assert.equal(isRunnableTestFile("scripts/test-parse-action.mts"), true);
  // Explicit fullSuiteTests membership still wins.
  assert.equal(
    isRunnableTestFile("custom/custom-runner.json", {
      fullSuiteTests: new Set(["custom/custom-runner.json"]),
    }),
    true,
  );
});

test("P0-4: single-package JS/TS repo narrows via reverse static import graph and fails closed on widening, non-JS changes, or dynamic imports", () => {
  const allFiles = [
    "package.json",
    "tsconfig.json",
    "src/math.ts",
    "src/service.ts",
    "src/unrelated.ts",
    "src/dynamic-loader.ts",
    "test/math.test.ts",
    "test/service.test.ts",
    "test/unrelated.test.ts",
    "test/dynamic.test.ts",
    "scripts/helper.ps1",
  ];
  const fileContents = new Map<string, string>([
    ["package.json", JSON.stringify({ name: "single-pkg", version: "1.0.0" })],
    ["tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } } })],
  ]);
  const sourceContents = new Map<string, string>([
    ["src/math.ts", "export const add = (a: number, b: number) => a + b;\n"],
    ["src/service.ts", 'import { add } from "./math.js";\nexport const sum = () => add(1, 2);\n'],
    ["src/unrelated.ts", "export const noop = () => 0;\n"],
    ["src/dynamic-loader.ts", "export const load = (p: string) => import(p);\n"],
    ["test/math.test.ts", 'import { add } from "@/src/math.js";\nconsole.log(add(1, 2));\n'],
    ["test/service.test.ts", 'import { sum } from "../src/service.js";\nconsole.log(sum());\n'],
    ["test/unrelated.test.ts", 'import { noop } from "../src/unrelated.js";\nconsole.log(noop());\n'],
    ["test/dynamic.test.ts", 'import { load } from "../src/dynamic-loader.js";\nconsole.log(load);\n'],
  ]);
  const fullSuiteTests = [
    "test/dynamic.test.ts",
    "test/math.test.ts",
    "test/service.test.ts",
    "test/unrelated.test.ts",
  ];

  // 1. Editing src/math.ts selects direct + transitive importers + conservatively includes dynamic-import test, excluding unrelated.test.ts.
  const narrowed = computeAffectedTests({
    changedFiles: ["src/math.ts"],
    moduleGraph: { allFiles, fileContents, sourceContents },
    fullSuiteTests,
  });
  assert.equal(narrowed.rung, "module_graph");
  assert.equal(narrowed.widened, false);
  assert.deepEqual(narrowed.tests, [
    "test/dynamic.test.ts",
    "test/math.test.ts",
    "test/service.test.ts",
  ]);

  // 2. Widening trigger (package.json) must NEVER narrow via JS/TS static import graph.
  const widened = computeAffectedTests({
    changedFiles: ["package.json", "src/math.ts"],
    moduleGraph: { allFiles, fileContents, sourceContents },
    fullSuiteTests,
  });
  assert.equal(widened.widened, true);
  assert.equal(widened.rung, "full_suite");
  assert.deepEqual(widened.tests, fullSuiteTests);

  // 3. Non-JS/TS executable change (scripts/helper.ps1) fails closed to full_suite.
  const nonJs = computeAffectedTests({
    changedFiles: ["scripts/helper.ps1"],
    moduleGraph: { allFiles, fileContents, sourceContents },
    fullSuiteTests,
  });
  assert.equal(nonJs.rung, "full_suite");
  assert.deepEqual(nonJs.tests, fullSuiteTests);

  // 4. Test-only edit selects only that test file (plus any importers of it).
  const testOnly = computeAffectedTests({
    changedFiles: ["test/unrelated.test.ts"],
    moduleGraph: { allFiles, fileContents, sourceContents },
    fullSuiteTests,
  });
  assert.equal(testOnly.rung, "module_graph");
  assert.deepEqual(testOnly.tests, ["test/unrelated.test.ts"]);

  // 5. Gap 5 fail-closed checks: incomplete sourceContents (missing a JS/TS file) MUST step down to full_suite!
  const incompleteSources = new Map(sourceContents);
  incompleteSources.delete("src/unrelated.ts");
  const incomplete = computeAffectedTests({
    changedFiles: ["src/math.ts"],
    moduleGraph: { allFiles, fileContents, sourceContents: incompleteSources },
    fullSuiteTests,
  });
  assert.equal(incomplete.rung, "full_suite", "incomplete source graph must fail closed to full_suite");
  assert.deepEqual(incomplete.tests, fullSuiteTests);

  // 6. Unmapped source file (no test imports it) MUST fail closed to full_suite!
  const orphanSources = new Map(sourceContents);
  orphanSources.set("src/orphan.ts", "export const x = 1;\n");
  const orphan = computeAffectedTests({
    changedFiles: ["src/orphan.ts"],
    moduleGraph: { allFiles: [...allFiles, "src/orphan.ts"], fileContents, sourceContents: orphanSources },
    fullSuiteTests,
  });
  assert.equal(orphan.rung, "full_suite", "source file with zero importing tests must fail closed to full_suite");
  assert.deepEqual(orphan.tests, fullSuiteTests);

  // 7. Test with unresolved relative import is treated as opaque and conservatively included when non-test code changes!
  const unresolvedSources = new Map(sourceContents);
  unresolvedSources.set("test/unresolved.test.ts", 'import { gen } from "../dist/generated.js";\nconsole.log(gen);\n');
  const unresolvedRes = computeAffectedTests({
    changedFiles: ["src/math.ts"],
    moduleGraph: { allFiles: [...allFiles, "test/unresolved.test.ts"], fileContents, sourceContents: unresolvedSources },
    fullSuiteTests: [...fullSuiteTests, "test/unresolved.test.ts"],
  });
  assert.equal(unresolvedRes.rung, "module_graph");
  assert.ok(unresolvedRes.tests.includes("test/unresolved.test.ts"), "test with unresolved import must be conservatively included");
});
