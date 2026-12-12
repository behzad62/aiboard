import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isAbsolute, dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import type { DeliveryDepthCheckpoint } from "../src/delivery-acceptance.js";
import {
  createDeliveryDepthRunner,
  createDeliveryWorkspaceSlot,
  extractPinnedJsTsTestFiles,
} from "../src/delivery-execution.js";
import { createExecutionHost } from "../src/execution-host.js";
import { requireGitRunner } from "../src/git-command.js";
import type { MutationFileSystem } from "../src/mutation-probe.js";
import { snapshotNativeBuildAmbientEnvironment } from "../src/native-build-factory.js";
import type { RunnerCapabilityContract } from "../src/runner-capability-contract.js";
import { emptyRunnerCapabilitiesConfig } from "../src/runner-capabilities-config.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import type { TaskValidationMandates } from "../src/task-validation-policy.js";
import { VerificationWorkspaceManager } from "../src/verification-workspace.js";
import type { DeliveryDepthRunner } from "../src/native-deliverable-review.js";
import { runGit } from "./support/git-fixture.js";

/**
 * IV-2 (CD-23/EP16) high-tier depth execution: the depth runner RUNS the
 * selected tests (not only records them) and the break-it probe uses that
 * same actual command, so probe scope cannot silently differ. An explicit
 * full-suite mandate forces the whole script at depth too.
 */

const RUN_ID = "run-iv2-depth";
const CALC_TEST = "packages/a/test/calc.test.mjs";
const CALC_SRC = "packages/a/src/calc.mjs";

const CALC_SRC_CONTENT = [
  "export function clamp(value) {",
  "  if (value > 9) return 9;",
  "  if (value < 0) return 0;",
  "  return value + 1 - 1;",
  "}",
  "",
].join("\n");

const DEPTH_FILES: Record<string, string> = {
  "packages/a/package.json": JSON.stringify({ name: "a", version: "1.0.0" }),
  [CALC_SRC]: CALC_SRC_CONTENT,
  [CALC_TEST]: [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { clamp } from "../src/calc.mjs";',
    'test("clamp clamps high", () => assert.equal(clamp(99), 9));',
    'test("clamp clamps low", () => assert.equal(clamp(-5), 0));',
    "",
  ].join("\n"),
  "packages/b/package.json": JSON.stringify({ name: "b", version: "1.0.0" }),
  "packages/b/src/b.mjs": "export const b = 2;\n",
  "packages/b/test/sentinel.test.mjs": [
    'import test from "node:test";',
    'test("full-only sentinel", () => { throw new Error("SENTINEL RAN: the full suite executed"); });',
    "",
  ].join("\n"),
};

const CALC_DIFF = [
  `diff --git a/${CALC_SRC} b/${CALC_SRC}`,
  `--- a/${CALC_SRC}`,
  `+++ b/${CALC_SRC}`,
  "@@ -0,0 +1,5 @@",
  "+export function clamp(value) {",
  "+  if (value > 9) return 9;",
  "+  if (value < 0) return 0;",
  "+  return value + 1 - 1;",
  "+}",
].join("\n");

interface DepthSetup {
  root: string;
  integrationRevision: string;
  artifacts: ArtifactStore;
  evidenceStore: SqliteEvidenceStore;
  close(): Promise<void>;
  runDepth(
    reviewId: string,
    mandates?: TaskValidationMandates,
    change?: { changedFiles: readonly string[]; diffText: string },
    resume?: { sessionId: string; checkpoint?: DeliveryDepthCheckpoint },
  ): Promise<Awaited<ReturnType<DeliveryDepthRunner["run"]>>>;
}

async function setupDepth(extraFiles: Record<string, string> = {}): Promise<DepthSetup> {
  const root = mkdtempSync(join(tmpdir(), "aiboard iv2 depth "));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      name: "iv2-depth-fixture",
      version: "1.0.0",
      type: "module",
      packageManager: "npm@11.0.0",
      scripts: { test: "node --test" },
      workspaces: ["packages/a", "packages/b"],
    }, null, 2),
  );
  for (const [path, text] of Object.entries({ ...DEPTH_FILES, ...extraFiles })) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const lock = spawnSync(process.execPath, [npmCli, "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, encoding: "utf8" });
  assert.equal(lock.status, 0, lock.stderr);
  await runGit({ cwd: project, args: ["init", "-b", "main"] });
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "integrated T1"] });
  const head = await runGit({ cwd: project, args: ["rev-parse", "HEAD"] });
  const integrationRevision = head.stdout.trim();
  const tree = (await runGit({ cwd: project, args: ["rev-parse", "HEAD^{tree}"] })).stdout.trim();
  assert.match(integrationRevision, /^[a-f0-9]{40}$/);

  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const executionHost = createExecutionHost({
    projectRoot: project,
    stateDirectory: state,
    artifacts,
    ambientEnvironment: snapshotNativeBuildAmbientEnvironment(),
  });
  const binding = await executionHost.bindRun({
    runId: RUN_ID,
    permissionProfile: "full",
    capabilityContract: { digest: "f".repeat(64) } as RunnerCapabilityContract,
    capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
  });
  const ambientNodeOptions = (): string | undefined => {
    const source = executionHost.filteredEnvironmentSource();
    const name = Object.keys(source).find((key) => key.toUpperCase() === "NODE_OPTIONS");
    return name ? source[name] : undefined;
  };
  const deliveryGit = requireGitRunner(binding.git).lifecycle("verification").run;
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const reviewWorkspace = createDeliveryWorkspaceSlot(
    (targetRevision?: string) =>
      new VerificationWorkspaceManager({
        execute: deliveryGit,
        repositoryRoot: project,
        stateDirectory: state,
        runId: RUN_ID,
        kind: "independent-verifier",
        workspaceSuffix: "delivery-review",
        ...(targetRevision ? { targetRevision } : {}),
      }),
  );
  const checkout = await reviewWorkspace.create(integrationRevision);
  // Same file-system semantics as the factory's deliveryProbeFileSystem.
  const probeFileSystem = (workspacePath: string): MutationFileSystem => ({
    readFile: (path) => readFileSync(isAbsolute(path) ? path : join(workspacePath, path), "utf8"),
    writeFile: (path, content) => writeFileSync(path, content, "utf8"),
    createDisposableCopy: () => workspacePath,
    cleanupDisposableCopy: () => undefined,
    join: (rootPath, path) => join(rootPath, path),
  });

  return {
    root,
    integrationRevision,
    artifacts,
    evidenceStore,
    close: async () => {
      await reviewWorkspace.cleanup().catch(() => undefined);
      evidenceStore.close();
      await binding.close();
      await executionHost.close();
      rmSync(root, { recursive: true, force: true });
    },
    runDepth: async (reviewId, mandates, change, resume) => {
      const workspace = resume ? await reviewWorkspace.create(integrationRevision) : checkout;
      const runner = createDeliveryDepthRunner({
        runId: RUN_ID,
        git: deliveryGit,
        artifacts,
        evidenceStore,
        execution: binding.commandExecution,
        reviewWorkspace,
        ambientNodeOptions,
        ...(resume ? { checkpointEnvironment: () => executionHost.filteredEnvironmentSource() } : {}),
        probeFileSystem,
        ...(mandates ? { validationMandates: mandates } : {}),
      });
      return runner.run({
        runId: RUN_ID,
        taskId: "T1",
        reviewId,
        sessionId: resume?.sessionId ?? "session:T1",
        reviewerRuntimeId: "reviewer-runtime",
        workspacePath: workspace.path,
        taskRevision: integrationRevision,
        baselineRevision: "b".repeat(40),
        changedFiles: change ? [...change.changedFiles] : [CALC_SRC],
        diffText: change ? change.diffText : CALC_DIFF,
        ...(resume ? { submittedTree: tree } : {}),
        ...(resume?.checkpoint ? { checkpoint: resume.checkpoint } : {}),
      });
    },
  };
}

test("IV-2 depth runs the selected tests and probes with the same actual command", async () => {
  const setup = await setupDepth();
  try {
    const { affectedTests, probe } = await setup.runDepth("review_T1_selected");
    assert.equal(affectedTests.executedScope, "selected");
    assert.equal(affectedTests.selectionRung, "module_graph");
    assert.deepEqual(affectedTests.selectedTests, [CALC_TEST]);
    assert.equal(affectedTests.widened, false);
    assert.deepEqual(affectedTests.args.slice(-2), ["--", CALC_TEST]);
    assert.equal(affectedTests.outcome, "passed", "the failing sentinel never ran");
    assert.deepEqual(affectedTests.report.counts, { selected: 2, passed: 2, failed: 0, skipped: 0 });
    assert.ok(affectedTests.evidenceIds.length > 0);
    assert.ok(probe.mutantsGenerated >= 1, `expected generated mutants, got ${probe.mutantsGenerated}`);
    assert.ok(probe.mutantsExecuted >= 1, `expected executed mutants, got ${probe.mutantsExecuted}`);
    // Every probe execution names the exact selected argv — probe scope cannot silently differ.
    assert.ok(probe.evidenceIds.length > 0);
    const probeFacts = setup.evidenceStore.getByIds({ runId: RUN_ID, ids: probe.evidenceIds });
    assert.equal(probeFacts.length, probe.evidenceIds.length);
    for (const record of probeFacts) {
      const fact = record.fact;
      assert.equal(fact.kind, "command");
      if (fact.kind !== "command") throw new Error("probe evidence must be command evidence");
      assert.equal(fact.command, affectedTests.command);
      assert.deepEqual(fact.args, affectedTests.args);
    }
  } finally {
    await setup.close();
  }
});

test("completed review checks survive checkout recreation; missing evidence requires fresh checks", async () => {
  const setup = await setupDepth({
    ".gitignore": "node_modules/\n",
    "package.json": JSON.stringify({
      name: "iv2-checkpoint-fixture", version: "1.0.0", type: "module", packageManager: "npm@11.0.0",
      scripts: { test: `node --test ${CALC_TEST}` },
    }),
  });
  try {
    const reviewId = "review_T1_checkpoint";
    const sessionId = "session:T1:original";
    const initial = await setup.runDepth(reviewId, undefined, undefined, { sessionId });
    const observed = setup.evidenceStore.list({ runId: RUN_ID, taskId: "delivery:T1" }).flatMap(({ fact }) =>
      fact.kind === "command" ? [{ label: fact.label, cleanup: fact.cleanup?.state, tree: fact.workingTreeIdentity?.status, exit: fact.exitCode }] : []);
    assert.ok(initial.checkpointDigest, `a fully recorded run can form a checkpoint (${JSON.stringify({ probe: initial.probe.notes, observed })})`);
    const checkpoint = { ...initial, sessionId, inputDigest: initial.checkpointDigest };
    const evidenceCount = () => setup.evidenceStore.list({ runId: RUN_ID, taskId: "delivery:T1" }).length;
    const before = evidenceCount();
    const resumed = await setup.runDepth(reviewId, undefined, undefined, { sessionId: "session:T1:retry1", checkpoint });
    assert.deepEqual(resumed, { affectedTests: initial.affectedTests, probe: initial.probe });
    assert.equal(evidenceCount(), before, "no checks were run in the recreated checkout");

    const [probeEvidence] = setup.evidenceStore.getByIds({ runId: RUN_ID, ids: initial.probe.evidenceIds.slice(0, 1) });
    assert.equal(probeEvidence?.fact.kind, "command");
    await setup.artifacts.remove(probeEvidence.fact.stdoutArtifactHash);
    const retried = await setup.runDepth(reviewId, undefined, undefined, { sessionId: "session:T1:retry2", checkpoint });
    assert.notDeepEqual(retried.affectedTests.evidenceIds, initial.affectedTests.evidenceIds);
    assert.ok(evidenceCount() > before, "a missing artifact cannot count as a retained result");
  } finally {
    await setup.close();
  }
});

test("IV-2 depth honors an explicit full-suite mandate", async () => {
  const setup = await setupDepth();
  try {
    const { affectedTests, probe } = await setup.runDepth("review_T1_forced", {
      sourceMandates: [{ id: "mandate_full", gate: "full_suite", scope: "affected", source: "source", description: "Release gate requires the full suite." }],
      projectMandates: [],
    });
    assert.equal(affectedTests.executedScope, "full_test_script");
    assert.deepEqual(affectedTests.args.slice(-2), ["run", "test"]);
    assert.equal(affectedTests.outcome, "failed", "the full run executes the failing sentinel");
    assert.equal(probe.rung, "builtin_mutator");
  } finally {
    await setup.close();
  }
});

const UNRELATED_SRC = "packages/b/src/unrelated.mjs";
const UNRELATED_SRC_CONTENT = [
  "export function score(x) {",
  "  if (x > 10) return 10;",
  "  if (x < 0) return 0;",
  "  return x + 1;",
  "}",
  "",
].join("\n");
const UNRELATED_DIFF = [
  `diff --git a/${UNRELATED_SRC} b/${UNRELATED_SRC}`,
  `--- a/${UNRELATED_SRC}`,
  `+++ b/${UNRELATED_SRC}`,
  "@@ -0,0 +1,5 @@",
  "+export function score(x) {",
  "+  if (x > 10) return 10;",
  "+  if (x < 0) return 0;",
  "+  return x + 1;",
  "+}",
].join("\n");

const PINNED_VALIDATION_CONFIG = JSON.stringify({
  version: 2,
  checks: [
    {
      id: "pinned-calc-tests",
      label: "Pinned calc contract tests",
      kind: "tests",
      mandatory: false,
      run: {
        executable: process.execPath,
        args: ["--test", "--test-concurrency=1", CALC_TEST],
        timeoutMs: 120000,
      },
    },
  ],
}, null, 2);

test("pinned declared tests skip vacuous break-it probe when changed source is unreachable", async () => {
  const setup = await setupDepth({
    "aiboard-validation.json": PINNED_VALIDATION_CONFIG,
    [UNRELATED_SRC]: UNRELATED_SRC_CONTENT,
  });
  try {
    const { affectedTests, probe } = await setup.runDepth("review_T1_pinned_unreachable", undefined, {
      changedFiles: [UNRELATED_SRC],
      diffText: UNRELATED_DIFF,
    });
    assert.equal(affectedTests.outcome, "passed");
    assert.deepEqual(affectedTests.args, ["--test", "--test-concurrency=1", CALC_TEST]);
    assert.equal(probe.rung, "not_available");
    assert.equal(probe.mutantsGenerated, 0);
    assert.equal(probe.mutantsExecuted, 0);
    assert.equal(probe.mutantsCaught, 0);
    assert.deepEqual(probe.survivors, []);
    assert.equal(probe.partial, false);
    assert.deepEqual(probe.evidenceIds, []);
    assert.match(probe.notes.join(" "), /pins explicit test files that do not import the changed source files/i);
  } finally {
    await setup.close();
  }
});

const PINNED_CALC_TEST_CONTENT = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { clamp } from "../src/calc.mjs";',
  'test("clamp clamps high", () => assert.equal(clamp(99), 9));',
  'test("clamp clamps low", () => assert.equal(clamp(-5), 0));',
  'test("clamp keeps in-range value", () => assert.equal(clamp(5), 5));',
  "",
].join("\n");

test("pinned declared tests still run full break-it probe on reachable source and exclude unreachable siblings", async () => {
  const setup = await setupDepth({
    "aiboard-validation.json": PINNED_VALIDATION_CONFIG,
    [CALC_TEST]: PINNED_CALC_TEST_CONTENT,
    [UNRELATED_SRC]: UNRELATED_SRC_CONTENT,
  });
  try {
    const { affectedTests, probe } = await setup.runDepth("review_T1_pinned_mixed", undefined, {
      changedFiles: [CALC_SRC, UNRELATED_SRC],
      diffText: `${CALC_DIFF}\n${UNRELATED_DIFF}`,
    });
    assert.equal(affectedTests.outcome, "passed");
    assert.deepEqual(affectedTests.args, ["--test", "--test-concurrency=1", CALC_TEST]);
    assert.equal(probe.rung, "builtin_mutator");
    assert.ok(probe.mutantsExecuted >= 1, `expected executed mutants, got ${probe.mutantsExecuted}`);
    assert.ok(probe.mutantsCaught >= 1, `expected caught mutants, got ${probe.mutantsCaught}`);
    assert.ok(probe.evidenceIds.length > 0);
    for (const record of setup.evidenceStore.getByIds({ runId: RUN_ID, ids: probe.evidenceIds })) {
      assert.equal(record.fact.kind, "command");
      if (record.fact.kind !== "command") throw new Error("expected command evidence");
      assert.equal(record.fact.command, affectedTests.command);
      assert.deepEqual(record.fact.args, affectedTests.args);
    }
    assert.equal(
      probe.survivors.some((entry) => entry.includes(UNRELATED_SRC)),
      false,
      `unreachable ${UNRELATED_SRC} must not produce vacuous survivors: ${probe.survivors.join("; ")}`,
    );
    assert.match(
      probe.notes.join(" "),
      /Excluded 1 changed file\(s\) not imported by the pinned test files \(packages\/b\/src\/unrelated\.mjs\)\./,
    );
  } finally {
    await setup.close();
  }
});

test("extractPinnedJsTsTestFiles extracts explicit JS/TS test files and fails closed on whole-suite or ambiguous shapes", () => {
  const inventory = {
    allFiles: [
      "package.json",
      "runner-v2/test/a.test.ts",
      "runner-v2/test/b.test.mts",
      "packages/a/test/calc.test.mjs",
    ],
    fileContents: new Map([
      ["package.json", JSON.stringify({ scripts: { test: "node --test" } })],
    ]),
  };
  assert.deepEqual(
    extractPinnedJsTsTestFiles(
      { command: "npx", args: ["--no", "--", "tsx", "--test", "--test-concurrency=1", "runner-v2/test/a.test.ts", "runner-v2/test/b.test.mts"] },
      inventory,
    ),
    ["runner-v2/test/a.test.ts", "runner-v2/test/b.test.mts"],
  );
  assert.deepEqual(
    extractPinnedJsTsTestFiles(
      { command: "node", args: ["--test", "packages/a/test/calc.test.mjs"] },
      inventory,
    ),
    ["packages/a/test/calc.test.mjs"],
  );
  assert.deepEqual(
    extractPinnedJsTsTestFiles(
      { command: "npm", args: ["run", "test", "--", "packages/a/test/calc.test.mjs"] },
      inventory,
    ),
    ["packages/a/test/calc.test.mjs"],
  );
  // Fail-closed cases: bare runners, globs, directories, preload flags, unknown files, unknown runners.
  for (const command of [
    { command: "npm", args: ["run", "test"] },
    { command: "node", args: ["--test"] },
    { command: "npx", args: ["--no", "--", "tsx", "--test"] },
    { command: "npx", args: ["--no", "--", "tsx", "--test", "runner-v2/test/*.test.ts"] },
    { command: "npx", args: ["--no", "--", "tsx", "--test", "runner-v2/test"] },
    { command: "node", args: ["--import", "./preload.mjs", "--test", "packages/a/test/calc.test.mjs"] },
    { command: "npx", args: ["--no", "--", "tsx", "--test", "runner-v2/test/missing.test.ts"] },
    { command: "pytest", args: ["tests/test_calc.py"] },
  ]) {
    assert.equal(extractPinnedJsTsTestFiles(command, inventory), undefined, JSON.stringify(command));
  }
});
