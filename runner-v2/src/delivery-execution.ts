import type { RunActivityTracker } from "./run-activity.js";
import { workingTreeForRunner, unknownChildEnvironment, settleWorkingTreeIdentity } from "./command-evidence-identity.js";
import { captureInstalledWorkspaceStateDigest } from "./command-evidence-reuse.js";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  collectJsTsStaticImportClosure,
  computeAffectedTests,
  isRunnableTestFile,
  JS_TS_SOURCE_EXTENSIONS,
} from "./affected-tests.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { ChangeSet } from "./change-set.js";
import { cloneValidationScope, validationScopesEqual } from "./validation-scope.js";
import {
  completedDeliveryProbe,
  DELIVERY_MUTATION_LIMIT,
  deliveryClaimsFromSubmission,
  testsOutcome,
  type DeliveryAffectedTestsScope,
  type DeliveryDepthCheckpoint,
  type DeliveryExecutedScope,
  type DeliveryBoundaryCheck,
  type DeliveryProbeRecord,
  type DeliveryTestReport,
} from "./delivery-acceptance.js";
import { evidenceFactArtifactHashes, type EvidenceStore, type CommandEvidenceFact } from "./evidence-store.js";
import type { FinalVerificationCategory, FinalVerificationPlan, VerificationNotRun } from "./final-verification-contracts.js";
import type { CheckToolLookup } from "./check-tool-lookup.js";
import {
  deriveSelectedTestsCommand,
  inspectFinalVerificationExecutionProfile,
  projectTierCommandsToRuntimeCommands,
  type FinalVerificationExecutionProfile,
} from "./final-verification-profile.js";
import { FinalVerificationRuntime, type FinalVerificationCommand } from "./final-verification-runtime.js";
import { VALIDATION_TIERS, type ValidationTier } from "./final-verification-contracts.js";
import type { GitRunner } from "./git-repository.js";
import {
  runBreakItProbe,
  type MutableFile,
  type MutationFileSystem,
} from "./mutation-probe.js";
import type { DeliverableReviewInputs, DeliveryDepthRunner } from "./native-deliverable-review.js";
import { outputFor, type OneShotCommandExecutor } from "./one-shot-command-executor.js";
import { decideTestExecutionScope, resolveExecutionMandates, type TaskValidationMandates } from "./task-validation-policy.js";
import { selectValidationTier, tierCommandsForTier, type ProjectValidationTierCommand } from "./project-validation-config.js";
import type { BudgetLedger } from "./budget-ledger.js";
import { recordValidationBoundarySegment } from "./validation-budget.js";
import { planLanguageTestReport } from "./language-execution-profile.js";
import { isDirectNodeTestCommand } from "./flaky-rerun.js";
import {
  CLI_ATTEMPT_RECORDED_EVENT_TYPE,
  parseCliAttemptRecord,
} from "./cli-worker-attempt-record.js";
import { effectiveTestIntegrityException, readyPlanIdentity, type SchedulerEvent, type SchedulerProjection } from "./scheduler-store.js";
import { inspectTestIntegrityPin } from "./test-integrity-profile.js";
import { testIntegrityBaselineFindings, assertNoConfiguredTestSuite, executedTestCount, testIntegrityPinDigest, testIntegrityExceptionMatches, unresolvedTestIntegrityFindings } from "./test-integrity.js";
import type { TestIntegrityBaselineInput, TestIntegrityBoundary } from "./test-integrity-contracts.js";
import type { BuildTask, TaskContractRef } from "./task-contracts.js";
import type { ExecutionTaskContract } from "./planning-contracts.js";
import {
  aggregateJUnitReportSet,
  outcomeFromReportReading,
  readBoundedReportBytes,
  readJUnitReport,
  readTrxReport,
} from "./test-report-readers.js";
import type { VerificationWorkspaceManager } from "./verification-workspace.js";

/**
 * T6a (B1/B2/B3): the real inputs and audited executions behind the
 * deliverable review and the post-integration boundary. Every command runs
 * through the shared one-shot executor (FinalVerificationRuntime for the
 * project test/build commands, runner-internal grants for probe commands)
 * and is recorded as command evidence. Nothing here spawns a process itself.
 */

export interface DeliveryWorkspaceSlot {
  /** Creates (after cleaning any stale one) the checkout pinned at `targetRevision`. */
  create(targetRevision: string): Promise<{ path: string; manager: VerificationWorkspaceManager }>;
  current(): VerificationWorkspaceManager | undefined;
  cleanup(): Promise<void>;
}

export function createDeliveryWorkspaceSlot(
  managerFor: (targetRevision?: string) => VerificationWorkspaceManager,
): DeliveryWorkspaceSlot {
  let manager: VerificationWorkspaceManager | undefined;
  const cleanup = async () => {
    await (manager ?? managerFor()).cleanup();
    manager = undefined;
  };
  return {
    create: async (targetRevision) => {
      await cleanup();
      manager = managerFor(targetRevision);
      const workspace = await manager.create();
      return { path: workspace.path, manager };
    },
    current: () => manager,
    cleanup,
  };
}

/** The worker's durable submission, read back from its session. */
export interface DurableSubmission {
  changeSet: ChangeSet;
  summary: string;
  authorRuntimeId: string;
}

/**
 * Builds the reviewer inputs from durable state only: the task's contract
 * criteria, the session's change set, the diff bytes by artifact hash, the
 * worker's own submit_task summary, and the authoritative accepted contract
 * when supplied (C5). Missing inputs throw (the review is then recorded as
 * not performed and the run pauses), never placeholders.
 */
export async function loadDeliverableReviewInputs(input: {
  task: BuildTask;
  submission: DurableSubmission;
  artifacts: Pick<ArtifactStore, "get" | "verify">;
  /** C5: the authoritative accepted contract resolved from durable state. */
  contract?: ExecutionTaskContract;
  /** C5: the exact accepted revision/digest/task identity the contract was resolved at. */
  contractRef?: TaskContractRef;
  /** W3: when present, delivery claims carry mechanical labels; absent keeps legacy unlabeled claims. */
  evidenceStore?: Pick<EvidenceStore, "getByIds">;
}): Promise<DeliverableReviewInputs> {
  const { task, submission } = input;
  const changeSet = submission.changeSet;
  if (changeSet.id !== task.changeSetId) {
    throw new Error(`Submitted change set ${task.changeSetId} is unavailable.`);
  }
  if (task.submissionScope && JSON.stringify(task.submissionScope) !== JSON.stringify(changeSet.submissionScope)) throw new Error("Submitted scope record differs from its durable kernel binding.");
  if (task.reviewSignals && JSON.stringify(task.reviewSignals) !== JSON.stringify(changeSet.reviewSignals)) throw new Error("Submitted review signals differ from their durable kernel binding.");
  if (task.encodingSubmission && JSON.stringify(task.encodingSubmission) !== JSON.stringify(changeSet.encodingSubmission)) throw new Error("Submitted encoding record differs from its durable kernel binding.");
  if ((task.validationScope === undefined) !== (changeSet.validationScope === undefined)) throw new Error("Submitted validation scope differs from its durable kernel binding.");
  if (task.validationScope !== undefined && changeSet.validationScope !== undefined && !validationScopesEqual(task.validationScope, changeSet.validationScope)) throw new Error("Submitted validation scope differs from its durable kernel binding.");
  const validationScope = task.validationScope;
  if ((task.validationBudget === undefined) !== (changeSet.validationBudget === undefined)) throw new Error("Submitted validation budget differs from its durable kernel binding.");
  if (task.validationBudget !== undefined && changeSet.validationBudget !== undefined && JSON.stringify(task.validationBudget) !== JSON.stringify(changeSet.validationBudget)) throw new Error("Submitted validation budget differs from its durable kernel binding.");
  const validationBudget = task.validationBudget;
  // W1 (F6): the submitted immutable diff bytes are hash-verified
  // against their addressed artifact BEFORE the text is trusted. A
  // missing artifact or bytes that no longer hash to the submitted
  // address throw (the review then fails closed as unavailable) —
  // tampered bytes at the same address can never become review inputs.
  const diffRecord = await input.artifacts.verify(changeSet.diffArtifactHash);
  const diffBytes = await input.artifacts.get(changeSet.diffArtifactHash);
  if (createHash("sha256").update(diffBytes).digest("hex") !== changeSet.diffArtifactHash ||
      diffBytes.byteLength !== diffRecord.byteLength) {
    throw new Error(`Submitted diff artifact ${changeSet.diffArtifactHash} hash mismatch.`);
  }
  const diffText = diffBytes.toString("utf8");
  const criteria = (task.acceptanceCriteria ?? []).map((criterion) => ({ id: criterion.id, text: criterion.text }));
  const claimRecordsById = input.evidenceStore
    ? new Map(input.evidenceStore.getByIds({
        runId: changeSet.runId,
        taskId: task.id,
        ids: [...new Set((changeSet.criterionEvidenceLinks ?? []).map((link) => link.evidenceId))],
      }).map((record) => [record.id, record] as const))
    : undefined;
  return {
    taskId: task.id,
    attempt: task.attempt,
    changeSetId: changeSet.id,
    baselineRevision: changeSet.baselineRevision,
    taskRevision: changeSet.taskRevision,
    diffArtifactHash: changeSet.diffArtifactHash,
    diffText,
    changedPaths: [...changeSet.changedPaths],
    objective: task.objective,
    criteria,
    workerSummary: submission.summary,
    unresolvedConcerns: [...changeSet.unresolvedConcerns],
    claims: deliveryClaimsFromSubmission({
      summary: submission.summary,
      criteria,
      links: changeSet.criterionEvidenceLinks ?? [],
      ...(claimRecordsById ? { evidenceById: claimRecordsById } : {}),
    }),
    authorRuntimeId: submission.authorRuntimeId,
    ...(validationScope ? { validationScope: cloneValidationScope(validationScope) } : {}),
    ...(validationBudget ? { validationBudget: structuredClone(validationBudget) } : {}),
    ...(input.contract ? { contract: input.contract } : {}),
    ...(input.contractRef ? { contractRef: input.contractRef } : {}),
  };
}

/** The last submit_task summary in a worker session checkpoint. */
export function submitTaskSummary(messages: readonly { role: string; content: unknown }[]): string | undefined {
  let summary: string | undefined;
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; name?: string; arguments?: unknown }[]) {
      if (block.type !== "tool_call" || block.name !== "submit_task") continue;
      const args = block.arguments as { summary?: unknown } | undefined;
      if (typeof args?.summary === "string" && args.summary.trim()) summary = args.summary.trim();
    }
  }
  return summary;
}

/**
 * The last durable `worker.cli_attempt_recorded` summary for a CLI worker's completed submission.
 * CLI workers submit through `cli-worker-runtime.ts` (`sessions.submit`) rather than an agent-loop
 * `submit_task` tool checkpoint, so their durable worker claim lives on `worker.cli_attempt_recorded`.
 */
export function cliAttemptSubmissionSummary(
  events: readonly SchedulerEvent[],
  target: { readonly taskId: string; readonly attempt: number; readonly sessionId: string },
): string | undefined {
  let summary: string | undefined;
  for (const event of events) {
    if (event.type !== CLI_ATTEMPT_RECORDED_EVENT_TYPE) continue;
    let record: ReturnType<typeof parseCliAttemptRecord>;
    try {
      record = parseCliAttemptRecord(event.payload);
    } catch {
      continue;
    }
    if (
      record.taskId !== target.taskId ||
      record.attempt !== target.attempt ||
      record.sessionId !== target.sessionId ||
      record.outcome !== "done"
    ) {
      continue;
    }
    const trimmed = record.summary?.trim();
    if (trimmed) {
      summary = `${record.providerId} worker reports: ${trimmed}`;
    }
  }
  return summary;
}

export function currentWorkerAuthor(projection: SchedulerProjection, task: BuildTask): string | undefined {
  return projection.runtime.workerAssignments[`${task.id}:${task.attempt}`]?.runtimeId;
}

/** Changed (new-side) line numbers per file from a unified diff. */
export function changedLinesFromDiff(diffText: string): Map<string, number[]> {
  const lines = new Map<string, number[]>();
  let file: string | undefined;
  let next = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim();
      file = path === "/dev/null" ? undefined : path.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!file || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) {
      lines.set(file, [...(lines.get(file) ?? []), next]);
      next += 1;
    } else if (!line.startsWith("-") && !line.startsWith("\\")) {
      next += 1;
    }
  }
  return lines;
}

const MAX_MODULE_GRAPH_SOURCE_BYTES = 2 * 1024 * 1024;
const EXCLUDED_SOURCE_SEGMENTS = new Set([".superpowers", ".git", ".next", "node_modules", ".aiboard", "coverage"]);

function isModuleGraphJsTsSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (lower.split("/").some((segment) => EXCLUDED_SOURCE_SEGMENTS.has(segment))) return false;
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) return false;
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && JS_TS_SOURCE_EXTENSIONS.has(lower.slice(dot));
}

/** Project file inventory, build files, and JS/TS sources for the module-graph rung. */
export async function projectInventory(git: GitRunner, workspacePath: string): Promise<{
  allFiles: string[];
  fileContents: Map<string, string>;
  sourceContents: Map<string, string>;
  fullSuiteTests: string[];
}> {
  const listed = await git({ cwd: workspacePath, args: ["ls-files", "-z"] } as Parameters<GitRunner>[0]);
  if (listed.exitCode !== 0) throw new Error(`Could not list project files: ${listed.stderr}`);
  const allFiles = listed.stdout.split("\0").filter(Boolean).sort();
  const fileContents = new Map<string, string>();
  const sourceContents = new Map<string, string>();
  for (const path of allFiles) {
    if (isModuleGraphBuildFile(path)) {
      fileContents.set(path, readFileSync(join(workspacePath, path), "utf8"));
    }
    if (isModuleGraphJsTsSource(path)) {
      try {
        const raw = readFileSync(join(workspacePath, path));
        if (raw.byteLength <= MAX_MODULE_GRAPH_SOURCE_BYTES) {
          sourceContents.set(path, raw.toString("utf8"));
        }
      } catch {
        // Leave missing so computeAffectedTests fails closed to full_suite.
      }
    }
  }
  return {
    allFiles,
    fileContents,
    sourceContents,
    fullSuiteTests: allFiles.filter((path) => isRunnableTestFile(path)),
  };
}

const BUILD_FILE_NAMES = new Set([
  "package.json", "tsconfig.json", "pom.xml", "build.gradle", "build.gradle.kts",
  "settings.gradle", "settings.gradle.kts", "cargo.toml", "go.mod", "cmakelists.txt",
  "directory.build.props", "directory.packages.props",
]);

function isModuleGraphBuildFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (BUILD_FILE_NAMES.has(name) || name.endsWith(".csproj") || name.endsWith(".sln")) return true;
  // Gradle convention plugins live in build-logic/ or buildSrc/.
  return /(^|\/)(build-logic|buildSrc)\//.test(path) && (name.endsWith(".gradle") || name.endsWith(".gradle.kts") || name.endsWith(".kts"));
}

export interface DeliveryCommandRun {
  command: string;
  args: string[];
  evidenceIds: string[];
  exitCode: number | null;
  ran: boolean;
  /** IV-2: what actually ran — the whole script, or exactly the selection. */
  executedScope: DeliveryExecutedScope;
  validationTier?: ValidationTier;
  reason?: string;
  /** `tests` only: this run's own machine-readable report reading. */
  report?: DeliveryTestReport;
  /** VF2: the Runner did not run the command because its tool is missing. */
  notRun?: VerificationNotRun;
}

/**
 * Owner decision "real counts": how the runner makes a detected test runner
 * write a machine-readable report to a fresh, runner-owned path. Only flags
 * the tool really supports are used; otherwise the plan says why not.
 */
export interface TestReportPlan {
  runner: string;
  command?: FinalVerificationCommand;
  /** Relative to the checkout root; unique per run, never a committed file. */
  reportPath?: string;
  format?: "junit" | "trx";
  /**
   * Maven Surefire fresh report-set collection (no flag to append), or one node --test JUnit report per
   * npm workspace (relative destination; npm runs each workspace's script in its own directory).
   */
  reportSet?: { kind: "maven-surefire-reports" } | { kind: "node-workspace-reports"; reportPaths: readonly string[] };
  unsupported?: string;
  /**
   * R6-B1: the run filters tests by name or `.only`; at least one real
   * (non-file-level) test case must appear in the report.
   */
  filtered?: boolean;
}

export function planTestReport(input: {
  checkoutPath: string;
  command: FinalVerificationCommand;
  reportName: string;
  /** The NODE_OPTIONS the child would otherwise inherit (kept, never replaced). */
  ambientNodeOptions?: string;
  /** Script-shell rules differ (cmd.exe does not treat `'` as a quote). */
  platform?: NodeJS.Platform;
}): TestReportPlan {
  // V3 (AR-R26): detected non-package.json family commands plan their
  // own wired report flags without a package.json. Shape-matched only;
  // package script flows below are unchanged.
  const language = planLanguageTestReport({
    checkoutPath: input.checkoutPath,
    command: { label: input.command.label, executable: input.command.executable, args: [...input.command.args] },
    reportName: input.reportName,
  });
  if (language) {
    if (!language.command) {
      if (language.format && language.reportPath) {
        return { runner: language.runner, format: language.format, reportPath: language.reportPath };
      }
      if (language.format && language.reportSet) {
        return { runner: language.runner, format: language.format, reportSet: { kind: language.reportSet.kind } };
      }
      return { runner: language.runner, unsupported: language.unsupported ?? "the language test runner has no wired machine-readable report." };
    }
    return {
      runner: language.runner,
      format: language.format,
      reportPath: language.reportPath,
      command: { ...input.command, executable: language.command.executable, args: [...language.command.args] },
    };
  }
  // IV-3 / VF4: configured tiers and aiboard-validation.json v2 checks may name an exact
  // `node --test` or `tsx --test` / `npx [--no --] tsx --test` command. Both run Node's
  // built-in test runner and forward NODE_OPTIONS to write the same JUnit XML report.
  if (isDirectNodeTestCommand(input.command) || isDirectTsxTestCommand(input.command)) {
    const runnerLabel = isDirectTsxTestCommand(input.command) ? "tsx --test" : "node --test";
    const junit = ".aiboard-report-" + input.reportName + ".xml";
    if (input.command.args.some((token) => token.startsWith("--test-reporter"))) {
      return { runner: runnerLabel, unsupported: "the test command sets its own --test-reporter, which would replace the runner JUnit reporter." };
    }
    const explicitNodeOptions = input.command.environment?.NODE_OPTIONS;
    const ambient = (explicitNodeOptions ?? input.ambientNodeOptions ?? "").trim();
    if (/(^|\s)--test-reporter/.test(ambient)) {
      return { runner: runnerLabel, unsupported: "the command environment NODE_OPTIONS sets its own --test-reporter, which would replace the runner JUnit reporter." };
    }
    const destination = resolve(input.checkoutPath, junit).replaceAll("\\", "/");
    const reporterFlags = "--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=\"" + destination + "\"";
    const filterPattern = /(^|\s)--test-(name-pattern|skip-pattern|only)\b/;
    return {
      runner: runnerLabel,
      format: "junit",
      reportPath: junit,
      filtered: input.command.args.some((token) => filterPattern.test(token)) || filterPattern.test(ambient),
      command: {
        ...input.command,
        environment: {
          ...(input.command.environment ?? {}),
          NODE_OPTIONS: ambient ? ambient + " " + reporterFlags : reporterFlags,
          NODE_TEST_CONTEXT: undefined,
        },
      },
    };
  }
  let manifest: { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> } = {};
  try {
    manifest = JSON.parse(readFileSync(join(input.checkoutPath, "package.json"), "utf8"));
  } catch {
    return { runner: "unknown", unsupported: "The project has no readable package.json test script." };
  }
  const script = typeof manifest.scripts?.test === "string" ? manifest.scripts.test : "";
  const dependencies = { ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) };
  // R5-B2: only `&&` chains are judged. With `&&` the script exits 0 only
  // if every command exited 0, so the earlier commands succeeded and the
  // LAST command (which must be the test runner) produced the report.
  // `||`, `;`, `|`, `&` or a newline can mask a failing command.
  // N-R6-1: the splitter models only plain words, double quotes and `&&`.
  // Any other shell syntax (substitution, escapes, comments, negation,
  // grouping, redirection, cmd.exe carets/variables, and `'` on Windows,
  // where cmd.exe does not treat it as a quote) could hide a failing
  // command, so such a script is not judged.
  const platform = input.platform ?? process.platform;
  const unmodeled = /[$`\\#!()<>^%]/.exec(script) ?? (platform === "win32" ? /'/.exec(script) : null);
  if (unmodeled) {
    return {
      runner: `script "${script}"`,
      unsupported: `the test script uses the shell character "${unmodeled[0]}", which the runner cannot model safely; use plain commands joined only by "&&".`,
    };
  }
  const split = splitAndChain(script);
  if ("separator" in split) {
    return {
      runner: `script "${script}"`,
      unsupported: `the test script joins commands with "${split.separator}", which can hide a failing command; only "&&" chains are judged.`,
    };
  }
  const segments = split.segments;
  const last = segments.at(-1) ?? "";
  const tokens = last.split(/\s+/).filter(Boolean);
  const runArgs = input.command.args;
  const runIndex = runArgs.lastIndexOf("run");
  if (runIndex < 0 || runArgs[runIndex + 1] !== "test") {
    return { runner: `script "${script}"`, unsupported: "The test command is not the package test script." };
  }
  // npm needs `--` to forward arguments to the script; pnpm and yarn forward directly.
  const managerText = [input.command.executable, ...runArgs].join(" ").toLowerCase();
  const separator = /pnpm|yarn/.test(managerText) ? [] : ["--"];
  const withArgs = (extra: string[]): FinalVerificationCommand => ({
    ...input.command,
    args: [...runArgs, ...separator, ...extra],
  });
  const head = tokens[0] === "npx" ? tokens.slice(1) : tokens;
  const junit = `.aiboard-report-${input.reportName}.xml`;
  // R7-B1: `tsx --test` starts node's own test runner and forwards
  // NODE_OPTIONS to it, so it writes the same report as `node --test`.
  if (/^(node(\.exe)?|tsx(\.exe|\.cmd)?)$/i.test(head[0] ?? "") && head.includes("--test")) {
    // R5-B3: node treats every argument after the first file/glob as another
    // test pattern, so appended reporter flags would be ignored. NODE_OPTIONS
    // reaches the node process whatever its positional arguments are, and it
    // survives npm (which forwards the environment to the script).
    if (head.some((token) => token.startsWith("--test-reporter"))) {
      return { runner: "node --test", unsupported: "the test script sets its own --test-reporter, which would replace the runner's JUnit reporter." };
    }
    const ambient = input.ambientNodeOptions?.trim() ?? "";
    if (/(^|\s)--test-reporter/.test(ambient)) {
      return { runner: "node --test", unsupported: "the environment's NODE_OPTIONS sets its own --test-reporter, which would replace the runner's JUnit reporter." };
    }
    // N-R6-2: an absolute, double-quoted destination (forward slashes, which
    // node accepts on Windows and which need no escaping inside NODE_OPTIONS)
    // so `cd <dir> && node --test` still writes to the runner-owned path.
    const destination = resolve(input.checkoutPath, junit).replaceAll("\\", "/");
    // The project's own NODE_OPTIONS is kept; the reporter flags are appended.
    const reporterFlags = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="${destination}"`;
    const filterPattern = /(^|\s)--test-(name-pattern|skip-pattern|only)\b/;
    return {
      runner: "node --test",
      format: "junit",
      reportPath: junit,
      filtered: head.some((token) => filterPattern.test(token)) || filterPattern.test(ambient),
      command: {
        ...input.command,
        environment: {
          NODE_OPTIONS: ambient ? `${ambient} ${reporterFlags}` : reporterFlags,
          NODE_TEST_CONTEXT: undefined,
        },
      },
    };
  }
  if (head[0] === "vitest") {
    return {
      runner: "vitest",
      format: "junit",
      reportPath: junit,
      command: withArgs(["--reporter=default", "--reporter=junit", `--outputFile.junit=${junit}`]),
    };
  }
  if (head[0] === "pytest" || (head[0]?.startsWith("python") && head[1] === "-m" && head[2] === "pytest")) {
    return { runner: "pytest", format: "junit", reportPath: junit, command: withArgs([`--junitxml=${junit}`]) };
  }
  if (head[0] === "dotnet" && head[1] === "test") {
    const trx = `.aiboard-report-${input.reportName}.trx`;
    return {
      runner: "dotnet test",
      format: "trx",
      reportPath: trx,
      command: withArgs(["--logger", `trx;LogFileName=${join(input.checkoutPath, trx)}`]),
    };
  }
  if (head[0] === "mocha" && "mocha-junit-reporter" in dependencies) {
    return {
      runner: "mocha",
      format: "junit",
      reportPath: junit,
      command: withArgs(["--reporter", "mocha-junit-reporter", "--reporter-options", `mochaFile=${junit}`]),
    };
  }
  if (head[0] === "jest") {
    return { runner: "jest", unsupported: "jest writes JUnit only through the jest-junit reporter configured by environment (JEST_JUNIT_OUTPUT_FILE), which the runner cannot set for this command." };
  }
  if (head[0] === "mocha") {
    return { runner: "mocha", unsupported: "mocha has no built-in JUnit reporter and mocha-junit-reporter is not a project dependency." };
  }
  if (head[0] === "go" && head[1] === "test") {
    return { runner: "go test", unsupported: "the runner has no reader for go test -json output." };
  }
  const workspaces = planNodeWorkspaceReports({ ...input, tokens: head, workspaces: (manifest as { workspaces?: unknown }).workspaces, junit });
  if (workspaces) return workspaces;
  return {
    runner: last ? `"${last}"` : "unknown",
    unsupported: `the test command "${last || script}" is not a test runner the runner can make write a machine-readable report.`,
  };
}

/**
 * `npm run test --workspaces` over workspaces whose test scripts are all plain `node --test` (or
 * `tsx --test`). One JUnit file per workspace, written relative to that workspace: a single
 * destination would be overwritten by each workspace in turn. Before this an npm-workspaces monorepo
 * whose tests passed could not prove a run, which blocked a correct task (tunnel run).
 */
function planNodeWorkspaceReports(input: {
  checkoutPath: string;
  command: FinalVerificationCommand;
  ambientNodeOptions?: string;
  platform?: NodeJS.Platform;
  tokens: readonly string[];
  workspaces: unknown;
  junit: string;
}): TestReportPlan | undefined {
  const [manager, ...rest] = input.tokens;
  if (manager !== "npm") return undefined;
  const args = rest[0] === "run" ? rest.slice(1) : rest;
  if (args[0] !== "test" || !args.slice(1).some((flag) => flag === "--workspaces" || flag === "-ws")) return undefined;
  if (args.slice(1).some((flag) => !["--workspaces", "-ws", "--if-present"].includes(flag))) return undefined;
  const runner = "npm workspaces: node --test";
  const patterns = Array.isArray(input.workspaces) ? input.workspaces
    : input.workspaces && typeof input.workspaces === "object" && Array.isArray((input.workspaces as { packages?: unknown }).packages)
      ? (input.workspaces as { packages: unknown[] }).packages : undefined;
  if (!patterns || patterns.some((pattern) => typeof pattern !== "string")) {
    return { runner, unsupported: "the package.json workspaces field is missing or not a list of paths." };
  }
  const directories: string[] = [];
  for (const pattern of patterns as string[]) {
    const normalized = pattern.replaceAll("\\", "/").replace(/\/+$/, "");
    if (normalized.includes("..") || isAbsolute(normalized)) return { runner, unsupported: `workspace path ${pattern} leaves the project.` };
    if (/[*?[\]{}]/.test(normalized.replace(/\/\*$/, ""))) return { runner, unsupported: `workspace pattern ${pattern} is not a directory or a directory/* pattern.` };
    if (normalized.endsWith("/*")) {
      const parent = normalized.slice(0, -2);
      let entries: string[];
      try { entries = readdirSync(join(input.checkoutPath, parent), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); }
      catch { continue; }
      for (const entry of entries) directories.push(`${parent}/${entry}`);
    } else directories.push(normalized);
  }
  const reportPaths: string[] = [];
  let filtered = false;
  for (const directory of directories) {
    let workspaceManifest: { scripts?: Record<string, unknown> };
    try { workspaceManifest = JSON.parse(readFileSync(join(input.checkoutPath, directory, "package.json"), "utf8")); }
    catch { continue; }
    const script = workspaceManifest.scripts?.test;
    if (script === undefined) continue;
    if (typeof script !== "string") return { runner, unsupported: `workspace ${directory} has a non-string test script.` };
    const unmodeled = /[$`\\#!()<>^%]/.exec(script) ?? ((input.platform ?? process.platform) === "win32" ? /'/.exec(script) : null);
    const split = unmodeled ? undefined : splitAndChain(script);
    if (!split || "separator" in split) {
      return { runner, unsupported: `workspace ${directory} test script is not a plain "&&" chain the runner can judge.` };
    }
    const tokens = (split.segments.at(-1) ?? "").split(/\s+/).filter(Boolean);
    const head = tokens[0] === "npx" ? tokens.slice(1) : tokens;
    if (!/^(node(\.exe)?|tsx(\.exe|\.cmd)?)$/i.test(head[0] ?? "") || !head.includes("--test")) {
      return { runner, unsupported: `workspace ${directory} tests do not end with node --test, so the runner cannot make it write a JUnit report.` };
    }
    if (head.some((token) => token.startsWith("--test-reporter"))) {
      return { runner, unsupported: `workspace ${directory} sets its own --test-reporter, which would replace the runner's JUnit reporter.` };
    }
    if (head.some((token) => /^--test-(name-pattern|skip-pattern|only)\b/.test(token))) filtered = true;
    reportPaths.push(`${directory}/${input.junit}`);
  }
  if (reportPaths.length === 0) return { runner, unsupported: "no workspace defines a test script." };
  const ambient = input.ambientNodeOptions?.trim() ?? "";
  if (/(^|\s)--test-reporter/.test(ambient)) {
    return { runner, unsupported: "the environment's NODE_OPTIONS sets its own --test-reporter, which would replace the runner's JUnit reporter." };
  }
  const reporterFlags = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${input.junit}`;
  return {
    runner,
    format: "junit",
    reportSet: { kind: "node-workspace-reports", reportPaths },
    filtered: filtered || /(^|\s)--test-(name-pattern|skip-pattern|only)\b/.test(ambient),
    command: {
      ...input.command,
      environment: {
        ...(input.command.environment ?? {}),
        NODE_OPTIONS: ambient ? `${ambient} ${reporterFlags}` : reporterFlags,
        NODE_TEST_CONTEXT: undefined,
      },
    },
  };
}

/** One JUnit report per workspace, summed; any missing or unusable member makes the whole set unknown. */
export async function readNodeWorkspaceReportSet(
  plan: TestReportPlan & { reportSet: { kind: "node-workspace-reports"; reportPaths: readonly string[] } },
  checkoutPath: string,
  artifacts: ArtifactStore,
): Promise<DeliveryTestReport> {
  const counts = { selected: 0, passed: 0, failed: 0, skipped: 0 };
  const failingTestIds: string[] = [];
  const parts: Buffer[] = [];
  for (const reportPath of plan.reportSet.reportPaths) {
    let bytes: Buffer;
    try {
      bytes = readBoundedReportBytes({ checkoutPath, reportPath });
    } catch (error) {
      return { status: "unknown", runner: plan.runner, format: "junit", path: reportPath, reason: `${reportPath}: ${/^Test report is missing|ENOENT/.test((error as Error).message) ? "this workspace wrote no junit report (its tests did not run, or a wrapper replaced NODE_OPTIONS)" : (error as Error).message}` };
    }
    parts.push(bytes);
    const outcome = nodeJunitOutcome(bytes.toString("utf8"), checkoutPath, plan.filtered === true);
    if (!outcome.counts) return { status: "unknown", runner: plan.runner, format: "junit", path: reportPath, reason: `${reportPath}: ${outcome.reason}` };
    counts.selected += outcome.counts.selected;
    counts.passed += outcome.counts.passed;
    counts.failed += outcome.counts.failed;
    counts.skipped += outcome.counts.skipped;
    failingTestIds.push(...(outcome.failingTestIds ?? []));
  }
  const artifact = await artifacts.put(Buffer.concat(parts.flatMap((part, index) => index === 0 ? [part] : [Buffer.from("\n"), part])), "application/xml", "delivery npm workspace test reports");
  const status = counts.failed > 0 ? "failed" : counts.selected >= 1 && counts.passed >= 1 ? "passed" : "unknown";
  return {
    status,
    runner: plan.runner,
    format: "junit",
    path: plan.reportSet.reportPaths.join(", "),
    artifactHash: artifact.hash,
    counts,
    ...(failingTestIds.length ? { failingTestIds: failingTestIds.sort() } : {}),
    ...(status === "unknown" ? { reason: `The workspace reports show ${counts.selected} executed and ${counts.passed} passed tests; at least one executed test is required.` } : {}),
  };
}

/** Splits a shell script on `&&` only; any other separator outside quotes is reported. Twin of final-verification-profile.ts (that module cannot import back without a cycle); iv2-selected-scope.test.ts asserts parity. */
export function splitAndChain(script: string): { segments: string[] } | { separator: string } {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      current += char;
      continue;
    }
    const pair = script.slice(index, index + 2);
    if (pair === "&&") {
      segments.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    if (pair === "||") return { separator: "||" };
    if (char === "|" || char === "&" || char === ";" || char === "\n") {
      return { separator: char === "\n" ? "newline" : char };
    }
    current += char;
  }
  segments.push(current.trim());
  return { segments: segments.filter(Boolean) };
}

/**
 * R5-B1: node's JUnit reporter writes its own run totals as comments. A
 * childless `describe` appears as a `<testcase>` element but is not a test,
 * so for `node --test` the counts come from node's summary.
 */
export function nodeJunitSummary(xml: string): { tests: number; pass: number; fail: number; skipped: number; todo: number; cancelled: number } | undefined {
  const value = (name: string): number | undefined => {
    const match = new RegExp(`<!--\\s*${name}\\s+(\\d+)\\s*-->`).exec(xml);
    return match ? Number(match[1]) : undefined;
  };
  const tests = value("tests");
  const pass = value("pass");
  const fail = value("fail");
  if (tests === undefined || pass === undefined || fail === undefined) return undefined;
  return { tests, pass, fail, skipped: value("skipped") ?? 0, todo: value("todo") ?? 0, cancelled: value("cancelled") ?? 0 };
}

/**
 * R6-B1: the `<testcase>` elements of a node JUnit report. A file-level
 * entry is one whose name is the path of its own file (node's synthetic
 * wrapper for a file that reported no subtests).
 */
export function nodeJunitTestCases(xml: string, checkoutPath: string): Array<{ name: string; fileLevel: boolean; failed: boolean; skipped: boolean }> {
  const decode = (value: string) => value
    .replaceAll("&quot;", "\"").replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const attribute = (attributes: string, name: string): string | undefined => {
    const match = new RegExp(`\\s${name}="([^"]*)"`).exec(attributes);
    return match ? decode(match[1]!) : undefined;
  };
  const normalize = (path: string) => {
    const slashed = path.replaceAll("\\", "/");
    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
  };
  const tail = (path: string) => normalize(path).replace(/^(\.\.?\/)+/, "");
  const entries: Array<{ name: string; fileLevel: boolean; failed: boolean; skipped: boolean }> = [];
  const pattern = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let match = pattern.exec(xml); match; match = pattern.exec(xml)) {
    const attributes = match[1] ?? "";
    const body = match[3] ?? "";
    const name = attribute(attributes, "name") ?? "";
    const file = attribute(attributes, "file");
    const fileLevel = file !== undefined && (
      normalize(resolve(checkoutPath, name)) === normalize(file) ||
      normalize(name) === normalize(relative(checkoutPath, file)) ||
      normalize(name) === normalize(file) ||
      // node names the entry relative to its own cwd (for example after
      // `cd test && node --test`, or `../test/x.test.mjs` after `cd src`);
      // leading `./` and `../` segments are dropped before the suffix match.
      // A real test named exactly like its own file path is also treated as
      // file-level, which only undercounts.
      (tail(name) !== "" && normalize(file).endsWith(`/${tail(name)}`))
    );
    entries.push({ name, fileLevel, failed: /<failure\b/.test(body), skipped: /<skipped\b/.test(body) });
  }
  return entries;
}

/** The real counts of one `node --test` junit report (pure; no file access). */
export function nodeJunitOutcome(xml: string, checkoutPath: string, filtered: boolean): {
  status: "passed" | "failed" | "unknown";
  counts?: { selected: number; passed: number; failed: number; skipped: number };
  failingTestIds?: string[];
  reason?: string;
} {
  const summary = nodeJunitSummary(xml);
  if (!summary) {
    return { status: "unknown", reason: "The node --test JUnit report has no tests/pass/fail summary, so the executed tests cannot be counted." };
  }
  // R6-B1: node reports a file with no subtests (for example every test
  // filtered out by --test-name-pattern, or no test() call) as one passing
  // file-level test. Those synthetic entries are not executed tests.
  const cases = nodeJunitTestCases(xml, checkoutPath);
  const synthetic = cases.filter((entry) => entry.fileLevel && !entry.failed);
  const realCases = cases.filter((entry) => !entry.fileLevel && !entry.skipped);
  const failingTestIds = realCases.filter((entry) => entry.failed).map((entry) => entry.name).sort();
  const failed = summary.fail + summary.cancelled;
  const executed = Math.max(0, summary.tests - synthetic.length);
  const passed = Math.max(0, summary.pass - synthetic.length);
  const enough = executed >= 1 && passed >= 1 && (!filtered || realCases.length >= 1);
  const status = failed > 0 ? "failed" : enough ? "passed" : "unknown";
  return {
    status,
    counts: { selected: executed, passed, failed, skipped: summary.skipped + summary.todo },
    failingTestIds,
    ...(status === "unknown"
      ? {
          reason: `node --test ran ${executed} real tests and ${passed} passed (${synthetic.length} file-level entries for files without tests and suites without tests do not count${filtered ? "; the script filters tests by name or .only" : ""}); at least one executed test is required.`,
        }
      : {}),
  };
}

function npmrcSetsNodeOptions(checkoutPath: string): boolean {
  try {
    return /^\s*node-options\s*=/m.test(readFileSync(join(checkoutPath, ".npmrc"), "utf8"));
  } catch {
    return false;
  }
}

/** A test runner that rejected the report flags (for example no JUnit reporter). */
export function reporterUnsupportedIn(stderr: string): boolean {
  return /ERR_INVALID_ARG_VALUE[\s\S]*reporter|Unknown test reporter|reporter[^\n]*junit[^\n]*(not found|unknown|invalid)|Cannot find (module|package) ['"]?junit/i.test(stderr);
}

/** Collects one invocation-owned Maven Surefire fresh report set (F1, AR-R26). */
async function readRunReportSet(input: {
  plan: TestReportPlan;
  checkoutPath: string;
  artifacts: ArtifactStore;
  before: ReadonlyMap<string, { size: number; mtimeMs: number }> | undefined;
}): Promise<DeliveryTestReport> {
  const runner = input.plan.runner;
  if (!input.before) {
    return { status: "unknown", runner, format: "junit", reason: `${runner} report set has no pre-run snapshot; refusing to attribute reports to this run.` };
  }
  const { scanMavenSurefireReportFiles } = await import("./language-execution-profile.js");
  let scan: Awaited<ReturnType<typeof scanMavenSurefireReportFiles>>;
  try {
    scan = await scanMavenSurefireReportFiles({ checkoutPath: input.checkoutPath, before: input.before });
  } catch {
    return { status: "unknown", runner, format: "junit", reason: `${runner} report-set inventory is unavailable after this run.` };
  }
  if (scan.incomplete) {
    return { status: "unknown", runner, format: "junit", reason: `${runner} report-set collection hit its bounds; refusing a partial set.` };
  }
  if (scan.fresh.length === 0) {
    return { status: "unknown", runner, format: "junit", reason: `${runner} wrote no fresh junit reports: the runner collects the invocation-owned target/surefire-reports set, so this run must execute the Surefire tests.` };
  }
  const parts: Buffer[] = [];
  const readings = [];
  for (const reportPath of scan.fresh) {
    let bytes: Buffer;
    try {
      bytes = readBoundedReportBytes({ checkoutPath: input.checkoutPath, reportPath });
    } catch (error) {
      // An unusable member refuses ALL counts, but the bounded bytes
      // already collected stay archived as safe diagnostics.
      let diagnosticHash: string | undefined;
      try {
        if (parts.length > 0) {
          diagnosticHash = (await input.artifacts.put(Buffer.concat(parts), "application/xml", "delivery maven surefire report set")).hash;
        }
      } catch {
        // Diagnostic preservation never masks the refusal.
      }
      return {
        status: "unknown", runner, format: "junit",
        ...(diagnosticHash !== undefined ? { artifactHash: diagnosticHash } : {}),
        reason: `${runner} report ${reportPath} is unusable: ${(error as Error).message}`,
      };
    }
    parts.push(bytes);
    readings.push(readJUnitReport(bytes.toString("utf8")));
  }
  const aggregate = aggregateJUnitReportSet(readings);
  const outcome = outcomeFromReportReading(aggregate);
  const joined: Buffer[] = [];
  for (const part of parts) {
    if (joined.length > 0) joined.push(Buffer.from("\n", "utf8"));
    joined.push(part);
  }
  const artifact = await input.artifacts.put(Buffer.concat(joined), "application/xml", "delivery maven surefire report set");
  return {
    status: outcome.outcome,
    runner,
    format: "junit",
    path: "target/surefire-reports",
    artifactHash: artifact.hash,
    counts: { ...outcome.counts },
    ...(aggregate.status === "unknown"
      ? { reason: aggregate.reason }
      : outcome.outcome === "unknown"
        ? { reason: `The junit report set shows ${outcome.counts.selected} selected and ${outcome.counts.passed} passed tests; at least one executed test is required.` }
        : {}),
  };
}

/** Reads the report this run wrote; anything missing or unreadable is `unknown`. */
async function readRunReport(
  plan: TestReportPlan,
  checkoutPath: string,
  artifacts: ArtifactStore,
  stderr: string,
  reportSetBefore?: ReadonlyMap<string, { size: number; mtimeMs: number }>,
): Promise<DeliveryTestReport> {
  try {
    return await readRunReportOnce(plan, checkoutPath, artifacts, stderr, reportSetBefore);
  } finally {
    removeRunnerReports(plan, checkoutPath);
  }
}

/**
 * The report is stored as an artifact once read; the file itself is runner residue. Left in the
 * checkout it was read by the reviewer as if it were project content (tunnel run).
 *
 * Confinement is canonical, not lexical: a workspace folder that is a symlink or junction can point
 * outside the checkout, so the report's parent must resolve inside the checkout's real path. Anything
 * that fails a check is left in place; residue is harmless, deleting a foreign file is not.
 */
export function removeRunnerReports(plan: TestReportPlan, checkoutPath: string): void {
  const paths = plan.reportSet?.kind === "node-workspace-reports" ? plan.reportSet.reportPaths : plan.reportPath ? [plan.reportPath] : [];
  const root = resolve(checkoutPath);
  let rootCanonical: string;
  try { rootCanonical = realpathSync(root); } catch { return; }
  for (const path of paths) {
    const target = resolve(root, path);
    if (!/^\.aiboard-report-[A-Za-z0-9]+\.(?:xml|trx)$/.test(basename(target)) || !isWithin(root, target)) continue;
    try {
      const parentCanonical = realpathSync(dirname(target));
      const canonicalTarget = join(parentCanonical, basename(target));
      if (!isWithin(rootCanonical, canonicalTarget) || !lstatSync(canonicalTarget).isFile()) continue;
      rmSync(canonicalTarget, { force: true });
    } catch { /* best effort: the tree identity already ignores it */ }
  }
}

/** True when `candidate` is strictly beneath `root` (both already resolved the same way). */
function isWithin(root: string, candidate: string): boolean {
  const back = relative(root, candidate);
  return back !== "" && back !== ".." && !back.startsWith(`..${sep}`) && !isAbsolute(back);
}

async function readRunReportOnce(
  plan: TestReportPlan,
  checkoutPath: string,
  artifacts: ArtifactStore,
  stderr: string,
  reportSetBefore?: ReadonlyMap<string, { size: number; mtimeMs: number }>,
): Promise<DeliveryTestReport> {
  if (plan.reportSet?.kind === "node-workspace-reports") {
    return await readNodeWorkspaceReportSet({ ...plan, reportSet: plan.reportSet }, checkoutPath, artifacts);
  }
  if (plan.reportSet) {
    return await readRunReportSet({ plan, checkoutPath, artifacts, before: reportSetBefore });
  }
  if (!plan.reportPath || !plan.format) {
    return { status: "unknown", runner: plan.runner, reason: `No machine-readable test report: ${plan.unsupported ?? "not supported"}` };
  }
  if (reporterUnsupportedIn(stderr)) {
    return {
      status: "unknown",
      runner: plan.runner,
      format: plan.format,
      path: plan.reportPath,
      reporterUnsupported: true,
      reason: `${plan.runner} rejected the ${plan.format} report flags (for example a Node version without the JUnit reporter); upgrade the runner or change the test script.`,
    };
  }
  let bytes: Buffer;
  try {
    bytes = readBoundedReportBytes({ checkoutPath, reportPath: plan.reportPath });
  } catch (error) {
    const detail = (error as Error).message;
    const missing = detail.startsWith("Test report is missing");
    return {
      status: "unknown",
      runner: plan.runner,
      format: plan.format,
      path: plan.reportPath,
      reason: plan.runner === "node --test" && missing
        ? `node --test wrote no junit report at ${plan.reportPath}: ${npmrcSetsNodeOptions(checkoutPath)
          ? "the project's .npmrc sets node-options, which replaces the NODE_OPTIONS that carries the runner's reporter; remove node-options from .npmrc or move it into the environment."
          : "the NODE_OPTIONS that carries the runner's reporter did not reach the node --test process (a wrapper tool or script replaced it), or node exited before reporting."}`
        : missing
          ? `${plan.runner} wrote no ${plan.format} report at ${plan.reportPath}: the runner appends the report flags to the test script, so the script must end with the ${plan.runner} command.`
          : `${plan.runner} report at ${plan.reportPath} is unusable: ${detail}`,
    };
  }
  const artifact = await artifacts.put(bytes, "application/xml", `delivery test report ${plan.reportPath}`);
  const text = bytes.toString("utf8");
  if (plan.runner === "node --test") {
    const outcome = nodeJunitOutcome(text, checkoutPath, plan.filtered === true);
    if (!outcome.counts) {
      return { status: "unknown", runner: plan.runner, format: plan.format, path: plan.reportPath, artifactHash: artifact.hash, reason: outcome.reason! };
    }
    return {
      status: outcome.status,
      runner: plan.runner,
      format: plan.format,
      path: plan.reportPath,
      artifactHash: artifact.hash,
      counts: outcome.counts,
      ...(outcome.failingTestIds?.length ? { failingTestIds: [...outcome.failingTestIds] } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  }
  const reading = plan.format === "junit" ? readJUnitReport(text) : readTrxReport(text);
  const outcome = outcomeFromReportReading(reading);
  return {
    status: outcome.outcome,
    runner: plan.runner,
    format: plan.format,
    path: plan.reportPath,
    artifactHash: artifact.hash,
    counts: { ...outcome.counts },
    ...(reading.status === "unknown"
      ? { reason: reading.reason }
      : outcome.outcome === "unknown"
        ? { reason: `The ${plan.format} report shows ${outcome.counts.selected} selected and ${outcome.counts.passed} passed tests; at least one executed test is required.` }
        : {}),
  };
}

/**
 * Runs one project check category (`tests` or `build`) with the detected
 * project command in the pinned checkout, through FinalVerificationRuntime
 * and the audited executor. The profile is inspected on the clean checkout
 * before any command runs.
 */
export async function runDeliveryCategory(input: {
  category: "tests" | "build";
  ambientNodeOptions?: string;
  activity?: RunActivityTracker;
  profile: FinalVerificationExecutionProfile;
  manager: VerificationWorkspaceManager;
  runId: string;
  evidenceTaskId: string;
  generationId: string;
  git: GitRunner;
  artifacts: ArtifactStore;
  evidenceStore: EvidenceStore;
  execution: OneShotCommandExecutor;
  signal?: AbortSignal;
  /**
   * IV-2: the affected-test selection for `tests`. Absent (builds, the
   * integrity baseline, legacy callers) always runs the whole script.
   */
  selection?: { rung: string; widened: boolean; tests: readonly string[] };
  /** IV-2: an explicit validation mandate requires the full suite now. */
  forceFullSuite?: boolean;
  tierCommands?: ProjectValidationTierCommand[];
  validationTier?: ValidationTier;
  /** VF2: the Runner's lookup of the command's tool before it launches. */
  toolLookup?: CheckToolLookup;
}): Promise<DeliveryCommandRun> {
  // R2-F1: explicit structured forceFullSuite ALWAYS runs the detected full_test_script.
  // No tier override and no selected narrowing.
  const explicitFull = input.category === "tests" && input.forceFullSuite === true;
  const tierOverride = !explicitFull && input.category === "tests" && input.tierCommands?.length ? projectTierCommandsToRuntimeCommands(input.tierCommands) : undefined;
  const { declaredProjectChecks, commands } = selectDeliveryCategoryCommands(input.profile, input.category, tierOverride);
  const first = commands?.at(-1);
  if (!commands || !first) {
    return { command: "", args: [], evidenceIds: [], exitCode: null, ran: false, executedScope: "full_test_script", reason: `No project ${input.category} command was detected.` };
  }
  const runtime = new FinalVerificationRuntime({
    git: input.git,
    workspaceManager: input.manager,
    artifacts: input.artifacts,
    evidenceStore: input.evidenceStore,
    runId: input.runId,
    taskId: input.evidenceTaskId,
    actor: { role: "verifier", id: "delivery-check-runtime" },
    generationId: input.generationId,
    checkCategory: input.category,
    execution: input.execution,
    ...(input.activity ? { activity: input.activity } : {}),
    ...(input.toolLookup ? { toolLookup: input.toolLookup } : {}),
  });
  const profile: FinalVerificationExecutionProfile = {
    ...input.profile,
    commands: { ...input.profile.commands },
    detectedSignals: input.profile.detectedSignals.filter(
      (signal) => signal.category !== "runtime_smoke" && signal.category !== "browser"
    ),
  };
  delete profile.runtimeSmoke;
  delete profile.browser;
  delete profile.portLease;
  if (tierOverride) {
    profile.commands.tests = [...tierOverride];
    if (!profile.detectedSignals.some((signal) => signal.category === "tests")) {
      profile.detectedSignals = [
        ...profile.detectedSignals,
        { category: "tests", source: "aiboard-validation.json", detail: tierOverride.map((command) => command.label).join("; ") },
      ];
    }
    delete profile.reports;
  } else if (declaredProjectChecks) {
    profile.commands[input.category] = [...declaredProjectChecks];
    if (!profile.detectedSignals.some((signal) => signal.category === input.category)) {
      profile.detectedSignals = [
        ...profile.detectedSignals,
        { category: input.category, source: "aiboard-validation.json", detail: declaredProjectChecks.map((command) => command.label).join("; ") },
      ];
    }
    if (input.category === "tests") delete profile.reports;
  }
  // Real counts: make the tests command write a report to a fresh path this
  // run owns. The same command goes into the profile copy, so the runtime's
  // profile comparison still holds.
  let reportPlan: TestReportPlan | undefined;
  let reportSetBefore: Map<string, { size: number; mtimeMs: number }> | undefined;
  if (input.category === "tests") {
    const reportName = createHash("sha256").update(`${input.generationId}:${randomUUID()}`).digest("hex").slice(0, 24);
    reportPlan = planTestReport({
      checkoutPath: input.manager.path,
      command: first,
      reportName,
      ...(input.ambientNodeOptions !== undefined ? { ambientNodeOptions: input.ambientNodeOptions } : {}),
    });
    if (reportPlan.reportPath && existsSync(join(input.manager.path, reportPlan.reportPath))) {
      throw new Error(`Test report path ${reportPlan.reportPath} already exists; refusing to read a report this run did not write.`);
    }
    for (const reportPath of reportPlan.reportSet?.kind === "node-workspace-reports" ? reportPlan.reportSet.reportPaths : []) {
      if (existsSync(join(input.manager.path, reportPath))) {
        throw new Error(`Test report path ${reportPath} already exists; refusing to read a report this run did not write.`);
      }
    }
    if (reportPlan.command) profile.commands.tests = [...commands.slice(0, -1), reportPlan.command];
    // V3 (AR-R26): a family-shaped wired plan without a matching trusted
    // descriptor (ambiguous multi-project/target runs share one report
    // file) must not mint single-result counts. The declared command
    // still runs for evidence; its report stays unknown.
    if (reportPlan.format && (reportPlan.reportPath || reportPlan.reportSet)) {
      const shape = planLanguageTestReport({
        checkoutPath: input.manager.path,
        command: first,
        reportName: "probe",
      });
      if (shape && shape.format && (shape.reportPath || shape.reportSet)) {
        const descriptor = profile.reports?.find((entry) => entry.commandLabel === first.label);
        if (!descriptor || descriptor.runner !== shape.runner || descriptor.format !== shape.format) {
          profile.commands.tests = [...commands];
          reportPlan = { runner: shape.runner, unsupported: `tests command ${first.label} has no trusted report descriptor; refusing single-result counts.` };
        }
      }
    }
    // reportSetBefore is declared at function scope above.
    if (reportPlan.reportSet?.kind === "maven-surefire-reports") {
      const { scanMavenSurefireReportFiles } = await import("./language-execution-profile.js");
      const snapshot = await scanMavenSurefireReportFiles({ checkoutPath: input.manager.path });
      if (snapshot.incomplete) {
        profile.commands.tests = [...commands];
        reportPlan = { runner: reportPlan.runner, unsupported: `tests command ${first.label} report-set inventory is incomplete before this run; refusing to collect reports.` };
      } else {
        reportSetBefore = snapshot.snapshot;
      }
    }
  }
  // IV-2: narrow to the affected-test selection only when the one scope
  // decision says selected. The narrowed command replaces the planned one
  // in the profile copy, so the runtime comparison still holds and the
  // evidence/argv identity is the selected command. A downgraded report
  // plan (unsupported) or an undecidable shape stays full (fail safe).
  if (tierOverride && (input.validationTier === undefined || !(VALIDATION_TIERS as readonly string[]).includes(input.validationTier))) {
    throw new Error("Tier execution requires its validation tier.");
  }
  let executedScope: DeliveryExecutedScope = tierOverride && input.validationTier ? "validation_tier" : "full_test_script";
  const executedTier = tierOverride ? input.validationTier : undefined;
  if (input.category === "tests" && input.selection && !reportPlan?.unsupported && !tierOverride) {
    const selective = deriveSelectedTestsCommand({
      checkoutPath: input.manager.path,
      command: reportPlan?.command ?? first,
      selectedTests: input.selection.tests,
    });
    const decision = decideTestExecutionScope({
      selection: input.selection,
      forceFullSuite: input.forceFullSuite === true,
      selectiveCommand: selective,
    });
    if (decision.scope === "selected" && selective.selectable) {
      profile.commands.tests = [...(profile.commands.tests ?? []).slice(0, -1), selective.command];
      executedScope = "selected";
    }
  }
  // R4-B1: FinalVerificationRuntime compares every category's commands with
  // the profile, so the full command map is passed; the plan and the
  // category argument select which one runs.
  const run = await runtime.runCategory({
    plan: deliveryCheckPlan(input.category),
    executionProfile: profile,
    commands: {
      ...(profile.commands.build ? { build: profile.commands.build } : {}),
      ...(profile.commands.tests ? { tests: profile.commands.tests } : {}),
    },
    ...(input.signal ? { signal: input.signal } : {}),
  }, input.category);
  if (run.check.notRun) {
    // VF2: the Runner found the tool missing and launched nothing. Nothing was
    // narrowed either, so the record makes no selection or tier claim.
    const notRun = { ...run.check.notRun };
    const planned = input.category === "tests" ? profile.commands.tests!.at(-1)! : first;
    return {
      command: planned.executable,
      args: [...planned.args],
      evidenceIds: [],
      exitCode: null,
      ran: false,
      executedScope: "full_test_script",
      reason: notRun.detail,
      ...(input.category === "tests"
        ? { report: { status: "unknown" as const, runner: reportPlan?.runner ?? "none", reason: notRun.detail } }
        : {}),
      notRun,
    };
  }
  const evidenceIds = [...run.check.evidenceIds];
  const records = evidenceIds.length > 0
    ? input.evidenceStore.getByIds({ runId: input.runId, ids: evidenceIds })
    : [];
  const last = records.find((record) => record.id === evidenceIds.at(-1));
  const exitCode = last?.fact.kind === "command" ? (last.fact as CommandEvidenceFact).exitCode : null;
  const ranCommand = input.category === "tests" ? profile.commands.tests!.at(-1)! : first;
  const lastFact = last?.fact.kind === "command" ? last.fact as CommandEvidenceFact : undefined;
  const stderr = lastFact?.stderrArtifactHash
    ? (await input.artifacts.get(lastFact.stderrArtifactHash)).toString("utf8")
    : "";
  const report = profile.inventoryIncomplete === true && !profile.projectChecks?.length && input.category === "tests"
    ? { status: "unknown" as const, runner: reportPlan?.runner ?? "none", reason: "Repository file inventory was incomplete; marker absence proves nothing." }
    : reportPlan ? await readRunReport(reportPlan, input.manager.path, input.artifacts, stderr, reportSetBefore) : undefined;
  return {
    command: ranCommand.executable,
    args: [...ranCommand.args],
    evidenceIds,
    exitCode,
    ran: evidenceIds.length > 0,
    executedScope,
    ...(executedTier ? { validationTier: executedTier } : {}),
    ...(run.check.issues.length > 0 ? { reason: run.check.issues.join(" ") } : {}),
    ...(report ? { report } : {}),
  };
}

function isDirectTsxTestCommand(command: Pick<FinalVerificationCommand, "executable" | "args">): boolean {
  const executable = (command.executable.split("/").at(-1)?.split("\\").at(-1) ?? command.executable).toLowerCase();
  if (/^tsx(?:\.(?:exe|cmd))?$/.test(executable)) {
    return command.args.includes("--test");
  }
  if (/^npx(?:\.(?:exe|cmd))?$/.test(executable)) {
    let index = 0;
    while (index < command.args.length) {
      const token = command.args[index]!;
      if (token === "--no" || token === "-y" || token === "--yes" || token === "--") {
        index += 1;
        continue;
      }
      break;
    }
    const runner = (command.args[index] ?? "").split("/").at(-1)?.split("\\").at(-1)?.toLowerCase() ?? "";
    return /^tsx(?:\.(?:exe|cmd))?$/.test(runner) && command.args.slice(index + 1).includes("--test");
  }
  return false;
}

export function selectDeliveryCategoryCommands(
  profile: FinalVerificationExecutionProfile,
  category: "tests" | "build",
  tierOverride?: FinalVerificationCommand[],
): {
  declaredProjectChecks?: FinalVerificationCommand[];
  commands?: FinalVerificationCommand[];
} {
  // VF3: when aiboard-validation.json (v2 checks) declares checks for this category,
  // declared checks take precedence over auto-detected package.json scripts; detection
  // is the fallback only when the project declares none for that category.
  const declaredProjectChecks = !tierOverride
    ? projectCheckCommandsForCategory(profile, category)
    : undefined;
  return {
    ...(declaredProjectChecks ? { declaredProjectChecks } : {}),
    commands: tierOverride ?? declaredProjectChecks ?? profile.commands[category],
  };
}

export function projectCheckCommandsForCategory(
  profile: FinalVerificationExecutionProfile,
  category: "tests" | "build",
): FinalVerificationCommand[] | undefined {
  if (!profile.projectChecks?.length) return undefined;
  const commands: FinalVerificationCommand[] = [];
  for (const check of profile.projectChecks) {
    if (check.kind !== category || !check.run) continue;
    commands.push({
      label: check.label,
      executable: check.run.executable,
      args: [...check.run.args],
      ...(check.run.timeoutMs !== undefined ? { timeoutMs: check.run.timeoutMs } : {}),
      ...(check.environment ? { environment: { ...check.environment } } : {}),
    });
  }
  if (commands.length === 0) return undefined;
  if (category === "tests") {
    // Keep directly reportable test commands (node --test / tsx --test) last so
    // runDeliveryCategory collects a machine-readable JUnit report from commands.at(-1).
    const reportable = commands.filter((command) => isDirectNodeTestCommand(command) || isDirectTsxTestCommand(command));
    const other = commands.filter((command) => !isDirectNodeTestCommand(command) && !isDirectTsxTestCommand(command));
    return [...other, ...reportable];
  }
  return commands;
}

function deliveryCheckPlan(category: "tests" | "build"): FinalVerificationPlan {
  const inspection = { paths: ["package.json"], summary: "T6a delivery check runs only the selected project command category." };
  return {
    checks: (["build", "tests", "runtime_smoke", "browser"] as FinalVerificationCategory[]).map((name) => name === category
      ? { category: name, status: "required" as const }
      : { category: name, status: "not_applicable" as const, rationale: "Not part of this delivery check.", repositoryInspection: inspection }),
  } as FinalVerificationPlan;
}

function outcomeFor(exitCode: number | null): "passed" | "failed" | "unknown" {
  return exitCode === null ? "unknown" : exitCode === 0 ? "passed" : "failed";
}

export interface DeliveryExecutionOptions {
  runId: string;
  /** The ambient NODE_OPTIONS the audited executor passes to children. */
  ambientNodeOptions?: () => string | undefined;
  /** Filtered ambient source for resuming the Runner's completed checks. */
  checkpointEnvironment?: () => Readonly<Record<string, string>>;
  git: GitRunner;
  artifacts: ArtifactStore;
  evidenceStore: EvidenceStore;
  execution: OneShotCommandExecutor;
  reviewWorkspace: DeliveryWorkspaceSlot;
  /** Supplied by the filesystem-mutation owner (native-build-factory.ts). */
  probeFileSystem(workspacePath: string): MutationFileSystem;
  clock?: () => string;
  /** IV-2: explicit structured validation mandates (default: none). */
  validationMandates?: TaskValidationMandates;
  activity?: RunActivityTracker;
  /** VF2: the Runner's lookup of each check's tool before it launches. */
  toolLookup?: CheckToolLookup;
}

/**
 * High-tier depth (OA-4/OA-11/OA-13): the affected-test selection from the
 * real changed files and the project inventory, the project test command run
 * through the audited executor, the produced report read if any, and the
 * break-it probe on the changed lines through runner-internal audited grants.
 */
export function createDeliveryDepthRunner(options: DeliveryExecutionOptions): DeliveryDepthRunner {
  const clock = options.clock ?? (() => new Date().toISOString());
  return {
    run: async (input) => {
      const manager = options.reviewWorkspace.current();
      if (!manager) throw new Error("High-tier review requires the task-revision checkout.");
      const profile = await inspectFinalVerificationExecutionProfile({
        repositoryRoot: input.workspacePath,
        targetRevision: input.taskRevision,
        execute: options.git,
      });
      if (input.checkpoint && !input.signal?.aborted) {
        if (profile.provisioning) await manager.tryLinkCachedDependencies(profile.provisioning);
        const inputDigest = await reviewDepthInputDigest(input, options);
        if (inputDigest && inputDigest === input.checkpoint.inputDigest &&
            reviewDepthEvidenceAvailable(input, options, input.checkpoint)) {
          return { affectedTests: input.checkpoint.affectedTests, probe: input.checkpoint.probe };
        }
      }
      const inventory = await projectInventory(options.git, input.workspacePath);
      const selection = computeAffectedTests({
        changedFiles: [...input.changedFiles],
        moduleGraph: {
          allFiles: inventory.allFiles,
          fileContents: inventory.fileContents,
          sourceContents: inventory.sourceContents,
        },
        fullSuiteTests: inventory.fullSuiteTests,
      });
      const ambientNodeOptions = options.ambientNodeOptions?.();
      // IV-2 (EP16): review depth never serves the final candidate; explicit
      // mandates may still force full. Conflicts throw (fail closed).
      const mandates = resolveExecutionMandates({
        ...(options.validationMandates ? { mandates: options.validationMandates } : {}),
        isFinalCandidate: false,
      });
      const depthTier = input.changeRisk && profile.tiers && !mandates.forceFullSuite
        ? tierCommandsForTier(profile.tiers, selectValidationTier({ changeRisk: input.changeRisk, isMilestoneGate: false, isFinalCandidate: false }))
        : undefined;
      const tests = await runDeliveryCategory({
        ...(options.activity ? { activity: options.activity } : {}),
        ...(options.toolLookup ? { toolLookup: options.toolLookup } : {}),
        ...(depthTier && input.changeRisk ? { tierCommands: depthTier, validationTier: selectValidationTier({ changeRisk: input.changeRisk, isMilestoneGate: false, isFinalCandidate: false }) } : {}),
        ...(ambientNodeOptions !== undefined ? { ambientNodeOptions } : {}),
        category: "tests",
        profile,
        manager,
        runId: input.runId,
        evidenceTaskId: `delivery:${input.taskId}`,
        generationId: `${input.reviewId}:${input.sessionId}:tests:${randomUUID()}`,
        selection: { rung: selection.rung, widened: selection.widened, tests: selection.tests },
        forceFullSuite: mandates.forceFullSuite,
        git: options.git,
        artifacts: options.artifacts,
        evidenceStore: options.evidenceStore,
        execution: options.execution,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const affectedTests: DeliveryAffectedTestsScope = {
        executedScope: tests.executedScope,
        ...(tests.validationTier ? { validationTier: tests.validationTier } : {}),
        selectionRung: selection.rung,
        changedFiles: [...input.changedFiles],
        selectedTests: [...selection.tests],
        widened: selection.widened,
        wideningReasons: [...selection.wideningReasons],
        fullSuiteCount: inventory.fullSuiteTests.length,
        command: tests.command || "none",
        args: tests.args,
        evidenceIds: tests.evidenceIds,
        exitCode: tests.exitCode,
        outcome: testsOutcome(tests.exitCode, tests.report),
        report: tests.report ?? { status: "unknown", runner: "none", reason: tests.reason ?? "No project test command was detected." },
      };
      // IV-2: the probe uses the same actual command, so probe scope cannot silently differ.
      const probe = await runDeliveryProbe({
        ...input,
        options,
        inventory,
        testCommand: tests.command ? { command: tests.command, args: tests.args } : undefined,
        clock,
      });
      const inputDigest = input.signal?.aborted ? undefined : await reviewDepthInputDigest(input, options);
      const checkpoint = inputDigest ? { inputDigest, sessionId: input.sessionId, affectedTests, probe } : undefined;
      return {
        affectedTests,
        probe,
        ...(checkpoint && reviewDepthEvidenceAvailable(input, options, checkpoint) ? { checkpointDigest: checkpoint.inputDigest } : {}),
      };
    },
  };
}

type ReviewDepthInput = Parameters<DeliveryDepthRunner["run"]>[0];

async function reviewDepthInputDigest(input: ReviewDepthInput, options: DeliveryExecutionOptions): Promise<string | undefined> {
  const environment = options.checkpointEnvironment?.();
  if (!input.submittedTree || !environment) return undefined;
  const [tree, installedState] = await Promise.all([
    workingTreeForRunner(options.git, input.workspacePath),
    captureInstalledWorkspaceStateDigest(input.workspacePath),
  ]);
  if (tree.status !== "known" || tree.treeId !== input.submittedTree || !installedState) return undefined;
  return createHash("sha256").update(JSON.stringify({
    version: 1,
    runId: input.runId,
    reviewId: input.reviewId,
    reviewer: input.reviewerRuntimeId,
    revision: input.taskRevision,
    tree: tree.treeId,
    validation: options.validationMandates,
    platform: [process.platform, process.arch, release(), process.execPath, process.version],
    environment: Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
    installedState,
  })).digest("hex");
}

function reviewDepthEvidenceAvailable(input: ReviewDepthInput, options: DeliveryExecutionOptions, checkpoint: DeliveryDepthCheckpoint): boolean {
  const { sessionId, affectedTests, probe } = checkpoint;
  if (affectedTests.exitCode === null || affectedTests.evidenceIds.length === 0 ||
      !completedDeliveryProbe(probe)) return false;
  const taskId = `delivery:${input.taskId}`;
  const ids = [...affectedTests.evidenceIds, ...probe.evidenceIds];
  const records = options.evidenceStore.getByIds({ runId: input.runId, taskId, ids });
  const recordsById = new Map(records.map((record) => [record.id, record]));
  if (ids.length !== recordsById.size) return false;
  const tests = new Set(affectedTests.evidenceIds);
  const lastTestId = affectedTests.evidenceIds.at(-1);
  try {
    const hashes = new Set<string>();
    for (const id of ids) {
      const row = recordsById.get(id);
      const fact = row?.fact;
      if (!row || row.actor.role !== "verifier" || fact?.kind !== "command" || fact.reused_from ||
          fact.cancelled || fact.timedOut || fact.exitCode === null || fact.signal || fact.errorCode ||
          fact.cleanup?.state !== "verified_empty" || fact.workingTreeIdentity?.status !== "known") return false;
      if (tests.has(id)) {
        if (row.actor.id !== "delivery-check-runtime" || !row.idempotencyKey.startsWith(`${input.reviewId}:${sessionId}:tests:`) ||
            fact.workingTreeIdentity.treeId !== input.submittedTree ||
            (id === lastTestId && fact.exitCode !== affectedTests.exitCode)) return false;
      } else if (row.actor.id !== input.reviewerRuntimeId || !row.idempotencyKey.startsWith(`delivery-probe:${input.reviewId}:${sessionId}:`)) {
        return false;
      }
      for (const hash of evidenceFactArtifactHashes(fact)) hashes.add(hash);
    }
    if (affectedTests.report.artifactHash) hashes.add(affectedTests.report.artifactHash);
    for (const hash of hashes) options.artifacts.verifySync(hash);
    return true;
  } catch {
    return false;
  }
}

const NPX_BOOLEAN_FLAGS = new Set([
  "--no", "-y", "--yes", "-q", "--quiet", "--no-install", "--offline",
  "--prefer-offline", "--prefer-online", "--ignore-existing",
]);

const NODE_TEST_BOOLEAN_FLAGS = new Set([
  "--test", "--test-only", "--test-force-exit", "--experimental-test-coverage",
  "--experimental-test-module-mocks", "--experimental-strip-types",
  "--no-warnings", "--enable-source-maps",
]);

const NODE_TEST_VALUE_FLAGS = new Set([
  "--test-concurrency", "--test-timeout", "--test-shard",
  "--test-name-pattern", "--test-skip-pattern",
  "--test-reporter", "--test-reporter-destination",
  "--test-isolation", "--test-rerun-failures",
]);

function executableStem(executable: string): string {
  const base = (executable.split("/").at(-1)?.split("\\").at(-1) ?? executable).toLowerCase();
  return base.endsWith(".exe") || base.endsWith(".cmd") || base.endsWith(".bat")
    ? base.slice(0, base.lastIndexOf("."))
    : base;
}

function isPackageManagerCliEntry(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  const base = (entry.split("/").at(-1)?.split("\\").at(-1) ?? entry).toLowerCase();
  return base === "npm-cli.js" ||
    base === "pnpm" || base === "pnpm.js" || base === "pnpm.cjs" ||
    base === "yarn" || base === "yarn.js" || base === "yarn.cjs";
}

function parseSafeNodeTestArgs(args: readonly string[], requireTestFlag: boolean): string[] | undefined {
  let sawTestFlag = !requireTestFlag;
  let afterDoubleDash = false;
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        const flag = token.slice(0, eq);
        if (!NODE_TEST_VALUE_FLAGS.has(flag)) return undefined;
        continue;
      }
      if (NODE_TEST_BOOLEAN_FLAGS.has(token)) {
        if (token === "--test") sawTestFlag = true;
        continue;
      }
      if (NODE_TEST_VALUE_FLAGS.has(token)) {
        if (index + 1 >= args.length) return undefined;
        index += 1;
        continue;
      }
      // Unknown or module-preloading flag (e.g. --import, -r, --loader, -e): fail closed.
      return undefined;
    }
    positionals.push(token);
  }
  return sawTestFlag ? positionals : undefined;
}

function unwrapNpxJsTsTestArgs(args: readonly string[]): readonly string[] | undefined {
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--") {
      index += 1;
      break;
    }
    if (NPX_BOOLEAN_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) return undefined;
    break;
  }
  const runner = args[index];
  if (!runner) return undefined;
  const runnerStem = executableStem(runner);
  if (runnerStem !== "tsx" && runnerStem !== "node") return undefined;
  return args.slice(index + 1);
}

function isBareNodeOrTsxTestScript(script: string): boolean {
  const trimmed = script.trim();
  if (!trimmed || /[$`\\#!()<>^%']/.test(trimmed)) return false;
  const split = splitAndChain(trimmed);
  if ("separator" in split || split.segments.length !== 1) return false;
  const tokens = split.segments[0]!.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const stem = executableStem(tokens[0]!);
  const runnerArgs = stem === "npx"
    ? unwrapNpxJsTsTestArgs(tokens.slice(1))
    : (stem === "node" || stem === "tsx")
      ? tokens.slice(1)
      : undefined;
  if (!runnerArgs) return false;
  const positionals = parseSafeNodeTestArgs(runnerArgs, true);
  return positionals !== undefined && positionals.length === 0;
}

function validatePinnedWorkspaceTestFiles(
  positionals: readonly string[],
  allFilesSet: ReadonlySet<string>,
): readonly string[] | undefined {
  if (positionals.length === 0) return undefined;
  const pinned: string[] = [];
  for (const raw of positionals) {
    if (!raw.trim() || raw.includes("\0") || raw.startsWith("-")) return undefined;
    if (/[*?[\]{}!]/.test(raw)) return undefined;
    if (/^([A-Za-z]:)?[\\/]/.test(raw)) return undefined;
    const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized.split("/").includes("..")) return undefined;
    const dot = normalized.lastIndexOf(".");
    const ext = dot > 0 ? normalized.slice(dot).toLowerCase() : "";
    if (!JS_TS_SOURCE_EXTENSIONS.has(ext)) return undefined;
    if (!allFilesSet.has(normalized)) return undefined;
    pinned.push(normalized);
  }
  return [...new Set(pinned)];
}

/**
 * Extract explicit pinned JS/TS test file paths when `testCommand` invokes a
 * direct `node --test`, `tsx --test`, `npx ... tsx --test`, or a bare
 * `npm/pnpm/yarn run test -- <files>` command with explicit workspace file args.
 * Returns `undefined` (fail closed) for bare whole-suite invocations, globs,
 * directories, preload flags, unknown runners, or files outside the inventory.
 */
export function extractPinnedJsTsTestFiles(
  testCommand: { readonly command: string; readonly args: readonly string[] },
  inventory: { readonly allFiles: readonly string[]; readonly fileContents: ReadonlyMap<string, string> },
): readonly string[] | undefined {
  const allFilesSet = new Set(inventory.allFiles.map((path) => path.replaceAll("\\", "/")));
  const stem = executableStem(testCommand.command);

  const isNodePm = stem === "node" && isPackageManagerCliEntry(testCommand.args[0]);
  const isDirectPm = stem === "npm" || stem === "pnpm" || stem === "yarn";
  if (isNodePm || isDirectPm) {
    const runIndex = isNodePm ? 1 : 0;
    if (testCommand.args[runIndex] !== "run" || testCommand.args[runIndex + 1] !== "test") {
      return undefined;
    }
    const rawPkg = inventory.fileContents.get("package.json");
    if (!rawPkg) return undefined;
    let script = "";
    try {
      const parsed = JSON.parse(rawPkg) as { scripts?: Record<string, unknown> };
      script = typeof parsed.scripts?.test === "string" ? parsed.scripts.test : "";
    } catch {
      return undefined;
    }
    if (!isBareNodeOrTsxTestScript(script)) return undefined;
    let forwarded = testCommand.args.slice(runIndex + 2);
    if (forwarded[0] === "--") forwarded = forwarded.slice(1);
    if (forwarded.length === 0) return undefined;
    const positionals = parseSafeNodeTestArgs(forwarded, false);
    if (!positionals) return undefined;
    return validatePinnedWorkspaceTestFiles(positionals, allFilesSet);
  }

  if (stem === "node" || stem === "tsx") {
    const positionals = parseSafeNodeTestArgs(testCommand.args, true);
    if (!positionals) return undefined;
    return validatePinnedWorkspaceTestFiles(positionals, allFilesSet);
  }

  if (stem === "npx") {
    const runnerArgs = unwrapNpxJsTsTestArgs(testCommand.args);
    if (!runnerArgs) return undefined;
    const positionals = parseSafeNodeTestArgs(runnerArgs, true);
    if (!positionals) return undefined;
    return validatePinnedWorkspaceTestFiles(positionals, allFilesSet);
  }

  return undefined;
}

function filterReachableProbeFiles(input: {
  readonly files: readonly MutableFile[];
  readonly testCommand: { readonly command: string; readonly args: readonly string[] };
  readonly inventory: { readonly allFiles: readonly string[]; readonly fileContents: ReadonlyMap<string, string> };
  readonly workspacePath: string;
  readonly fileSystem: MutationFileSystem;
}): { readonly files: MutableFile[]; readonly excludedFiles: string[] } {
  const pinnedTestFiles = extractPinnedJsTsTestFiles(input.testCommand, input.inventory);
  if (!pinnedTestFiles) {
    return { files: [...input.files], excludedFiles: [] };
  }
  const closure = collectJsTsStaticImportClosure({
    entryFiles: pinnedTestFiles,
    allFiles: input.inventory.allFiles,
    fileContents: input.inventory.fileContents,
    readFile: (relativePath) => {
      const absolute = join(input.workspacePath, relativePath);
      if (!existsSync(absolute)) return undefined;
      try {
        return input.fileSystem.readFile(absolute);
      } catch {
        return undefined;
      }
    },
  });
  if (!closure.complete) {
    return { files: [...input.files], excludedFiles: [] };
  }
  const reachable: MutableFile[] = [];
  const excludedFiles: string[] = [];
  for (const file of input.files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\.\//, "");
    if (closure.files.has(normalized)) {
      reachable.push(file);
    } else {
      excludedFiles.push(normalized);
    }
  }
  return { files: reachable, excludedFiles };
}

async function runDeliveryProbe(input: {
  runId: string;
  taskId: string;
  reviewId: string;
  sessionId: string;
  reviewerRuntimeId: string;
  workspacePath: string;
  changedFiles: readonly string[];
  diffText: string;
  signal?: AbortSignal;
  options: DeliveryExecutionOptions;
  inventory: { readonly allFiles: readonly string[]; readonly fileContents: ReadonlyMap<string, string> };
  testCommand?: { command: string; args: string[] };
  clock: () => string;
}): Promise<DeliveryProbeRecord> {
  if (!input.testCommand) {
    return { rung: "not_available", mutantsGenerated: 0, mutantsExecuted: 0, mutantsCaught: 0, survivors: [], partial: false, evidenceIds: [], notes: ["No project test command; the probe cannot run."] };
  }
  const fileSystem = input.options.probeFileSystem(input.workspacePath);
  const changed = changedLinesFromDiff(input.diffText);
  const files: MutableFile[] = [];
  for (const path of input.changedFiles) {
    const lines = changed.get(path);
    if (!lines || lines.length === 0) continue;
    const absolute = join(input.workspacePath, path);
    if (!existsSync(absolute)) continue;
    files.push({ path, content: fileSystem.readFile(absolute), changedLineNumbers: lines });
  }
  const filtered = files.length > 0
    ? filterReachableProbeFiles({
        files,
        testCommand: input.testCommand,
        inventory: input.inventory,
        workspacePath: input.workspacePath,
        fileSystem,
      })
    : { files, excludedFiles: [] };
  if (files.length > 0 && filtered.files.length === 0) {
    return {
      rung: "not_available",
      mutantsGenerated: 0,
      mutantsExecuted: 0,
      mutantsCaught: 0,
      survivors: [],
      partial: false,
      evidenceIds: [],
      notes: [
        "Declared/selected test command pins explicit test files that do not import the changed source files; break-it probe skipped to avoid vacuous survivors.",
      ],
    };
  }
  const evidenceIds: string[] = [];
  const probeAttemptId = randomUUID();
  let ordinal = 0;
  const result = await runBreakItProbe({
    files: filtered.files,
    affectedTestCommand: input.testCommand,
    maxMutants: DELIVERY_MUTATION_LIMIT,
    maxMs: 5 * 60_000,
    perCommandTimeoutMs: 2 * 60_000,
    fileSystem,
    runner: {
      now: () => Date.now(),
      run: async (command) => {
        ordinal += 1;
        const callId = `probe-${probeAttemptId}-${ordinal}`;
        const workingTreeIdentity = await workingTreeForRunner(input.options.git, command.cwd);
        const startedAt = input.clock();
        const executed = await input.options.execution.execute({
          executable: command.command,
          arguments: [...command.args],
          workingDirectory: command.cwd,
          timeoutMs: command.timeoutMs,
          // The probe's test runs must not inherit a parent test runner's context.
          explicitEnvironment: { NODE_TEST_CONTEXT: undefined },
          context: {
            runId: input.runId,
            sessionId: `${input.sessionId}:probe:${probeAttemptId}`,
            actor: { role: "verifier", id: input.reviewerRuntimeId },
            taskId: `delivery:${input.taskId}`,
            callId,
            toolName: "delivery.probe-command",
            runnerInternal: true,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        });
        const stdout = Buffer.from(outputFor(executed.process, "stdout").tail);
        const stderr = Buffer.from(outputFor(executed.process, "stderr").tail);
        const [stdoutArtifact, stderrArtifact] = await Promise.all([
          input.options.artifacts.put(stdout, "text/plain", "delivery probe stdout"),
          input.options.artifacts.put(stderr, "text/plain", "delivery probe stderr"),
        ]);
        const fact: CommandEvidenceFact = {
          kind: "command",
          workingTreeIdentity: settleWorkingTreeIdentity(workingTreeIdentity, await workingTreeForRunner(input.options.git, command.cwd)),
          childEnvironmentIdentity: executed.childEnvironmentIdentity ?? unknownChildEnvironment(),
          ...(executed.childEnvironmentAudit ? {childEnvironmentAudit: executed.childEnvironmentAudit} : {}),
          label: `OA-11 probe ${ordinal}`,
          command: command.command,
          args: [...command.args],
          cwd: command.cwd,
          startedAt,
          finishedAt: input.clock(),
          exitCode: executed.process.exitCode ?? null,
          signal: executed.process.signal ?? null,
          timedOut: executed.process.outcome === "timed_out",
          cancelled: executed.process.outcome === "cancelled",
          outputTruncated: executed.process.output.some((entry) => entry.truncated),
          cleanup: executed.process.cleanup,
          stdoutArtifactHash: stdoutArtifact.hash,
          stderrArtifactHash: stderrArtifact.hash,
        };
        const record = input.options.evidenceStore.record({
          runId: input.runId,
          taskId: `delivery:${input.taskId}`,
          actor: { role: "verifier", id: input.reviewerRuntimeId },
          fact,
          createdAt: fact.finishedAt,
          idempotencyKey: `delivery-probe:${input.reviewId}:${input.sessionId}:${probeAttemptId}:${ordinal}`,
        });
        evidenceIds.push(record.id);
        return {
          exitCode: fact.exitCode,
          stdout: stdout.toString("utf8"),
          stderr: stderr.toString("utf8"),
          timedOut: fact.timedOut,
        };
      },
    },
  });
  const notes = [...result.notes];
  if (filtered.excludedFiles.length > 0) {
    notes.push(
      `Excluded ${filtered.excludedFiles.length} changed file(s) not imported by the pinned test files (${filtered.excludedFiles.join(", ")}).`,
    );
  }
  return {
    rung: result.rung,
    mutantsGenerated: result.mutantsGenerated,
    mutantsExecuted: result.mutantsExecuted,
    mutantsCaught: result.mutantsCaught,
    survivors: result.survivors.map((mutant) => `${mutant.id} ${mutant.file}:${mutant.lineNumber}: ${mutant.original} -> ${mutant.mutated}`),
    partial: result.partial,
    evidenceIds,
    notes,
  };
}

/**
 * B3: the integrated-boundary check. It runs the project build (when the
 * project has one) and test commands on a clean checkout of the CURRENT
 * integration revision, and records the affected-test selection for the
 * task's changed files. A check that cannot run is `unknown`, never passed.
 */
export function createDeliveryBoundaryDriver(options: {
  runId: string;
  activity?: RunActivityTracker;
  git: GitRunner;
  artifacts: ArtifactStore;
  evidenceStore: EvidenceStore;
  execution: OneShotCommandExecutor;
  boundaryWorkspace: DeliveryWorkspaceSlot;
  changedFilesFor(taskId: string): Promise<string[]>;
  validationAccounting?: { ledger: BudgetLedger; clock?: () => string };
  ambientNodeOptions?: () => string | undefined;
  /** VF2: the Runner's lookup of each check's tool before it launches. */
  toolLookup?: CheckToolLookup;
  testIntegrity?: {
    projection(): SchedulerProjection;
    baselineWorkspace: DeliveryWorkspaceSlot;
    recordBaseline(taskId: string, baseline: TestIntegrityBaselineInput): void;
  };
}) {
  const captureInitialBaseline = async (taskId: string, signal?: AbortSignal) => {
      const trustedProjection = options.testIntegrity?.projection();
      if (trustedProjection?.testIntegrity && !trustedProjection.testIntegrity.baseline) {
        const revision = trustedProjection.testIntegrity.initialRevision;
        if (!revision) throw new Error("Trusted test-integrity baseline revision is unavailable.");
        const initial = await options.testIntegrity!.baselineWorkspace.create(revision);
        try {
          const profile = await inspectFinalVerificationExecutionProfile({ repositoryRoot: initial.path, targetRevision: revision, execute: options.git });
          const configuredTestCommands = projectCheckCommandsForCategory(profile, "tests") ?? profile.commands.tests ?? [];
          if (profile.inventoryIncomplete && configuredTestCommands.length === 0) {
            throw new Error("Trusted initial test inventory is incomplete; refusing an unconfigured-suite claim.");
          }
          const pin = await inspectTestIntegrityPin({ git: options.git, repositoryRoot: initial.path, revision, commands: configuredTestCommands });
          if (!pin.commands.length && pin.script === undefined && pin.hasTestSignals === false) {
            const workingTreeIdentity = await workingTreeForRunner(options.git, initial.path);
            const startedAt = new Date().toISOString(); const args = ["ls-tree", "-r", "-z", revision];
            // Use the owned, audited Git primitive, which settles bounded binary/NUL
            // inventory output and throws on cancellation/output loss/unknown completion.
            if (signal?.aborted) throw new Error("Initial test inventory was cancelled.");
            const observed = await options.git({ cwd: initial.path, args, maxOutputBytes: 4 * 1024 * 1024 });
            if (observed.exitCode !== 0 || signal?.aborted) throw new Error("Initial test inventory command is incomplete.");
            const [out, err] = await Promise.all([options.artifacts.put(Buffer.from(observed.stdout), "application/octet-stream", "immutable initial test inventory"), options.artifacts.put(Buffer.from(observed.stderr), "text/plain", "initial test inventory stderr")]);
            const inventory = observed.stdout;
            assertNoConfiguredTestSuite(pin, inventory, out.hash);
            const fact: CommandEvidenceFact = { kind: "command", workingTreeIdentity: settleWorkingTreeIdentity(workingTreeIdentity, await workingTreeForRunner(options.git, initial.path)), childEnvironmentIdentity: unknownChildEnvironment(), label: "initial test-suite inventory", command: "git", args, cwd: initial.path, startedAt, finishedAt: new Date().toISOString(), exitCode: observed.exitCode, signal: null, timedOut: false, cancelled: false, outputTruncated: false, stdoutArtifactHash: out.hash, stderrArtifactHash: err.hash, repositoryRevision: revision };
            const record = options.evidenceStore.record({ runId: options.runId, taskId: `delivery:${taskId}`, actor: { role: "verifier", id: "delivery-check-runtime" }, fact, createdAt: fact.finishedAt, idempotencyKey: `test-integrity:${taskId}:initial-tests:inventory:${randomUUID()}` });
            options.testIntegrity!.recordBaseline(taskId, { kind: "no_configured_test_suite", pin, pinDigest: testIntegrityPinDigest(pin), inventory, inventoryDigest: out.hash, evidenceIds: [record.id] });
            return;
          }
          const ambientNodeOptions = options.ambientNodeOptions?.();
          const run = await runDeliveryCategory({ category: "tests", profile, manager: initial.manager,
            runId: options.runId, evidenceTaskId: `delivery:${taskId}`,
            generationId: `test-integrity:${taskId}:initial-tests:${randomUUID()}`, git: options.git,
            artifacts: options.artifacts, evidenceStore: options.evidenceStore, execution: options.execution,
            ...(options.toolLookup ? { toolLookup: options.toolLookup } : {}),
            ...(ambientNodeOptions !== undefined ? { ambientNodeOptions } : {}), ...(signal ? { signal } : {}) });
          if (run.notRun) {
            // VF2: the initial tests' tool is missing; the baseline records that, with no counts.
            options.testIntegrity!.recordBaseline(taskId, { kind: "tool_missing", pin, pinDigest: testIntegrityPinDigest(pin), notRun: run.notRun, evidenceIds: [] });
            return;
          }
          const executed = executedTestCount(run.report?.counts);
          if (!run.report || run.report.status === "unknown" || executed === undefined) throw new Error("Trusted initial test baseline has no usable executed-test report.");
          options.testIntegrity!.recordBaseline(taskId, { kind: "executed_report", pin, pinDigest: testIntegrityPinDigest(pin), executed, report: run.report, evidenceIds: run.evidenceIds });
        } finally { await options.testIntegrity!.baselineWorkspace.cleanup(); }
      }
  };
  return {
    captureInitialBaseline,
    check: async (input: { runId: string; taskId: string; boundaryId: string; attempt: number; integrationRevision: string; signal?: AbortSignal; forceFullSuite?: boolean; validationTierInput?: { changeRisk: "low" | "medium" | "high"; isMilestoneGate: boolean } }) => {
      const validationStart = (options.validationAccounting?.clock ?? (() => new Date().toISOString()))();
      // R2-F2: the finally below covers the whole driver attempt after validationStart.
      let workspace: Awaited<ReturnType<typeof options.boundaryWorkspace.create>> | undefined;
      const trustedProjection = options.testIntegrity?.projection();
      // (changed-files inventory runs inside the try below)
      // (workspace creation runs inside the try below; cleanup is conditional)
      try {
        await captureInitialBaseline(input.taskId, input.signal);
        const changedFiles = await options.changedFilesFor(input.taskId);
        workspace = await options.boundaryWorkspace.create(input.integrationRevision);
        const inventory = await projectInventory(options.git, workspace.path);
        const selection = computeAffectedTests({
          changedFiles,
          moduleGraph: {
            allFiles: inventory.allFiles,
            fileContents: inventory.fileContents,
            sourceContents: inventory.sourceContents,
          },
          fullSuiteTests: inventory.fullSuiteTests,
        });
        const profile = await inspectFinalVerificationExecutionProfile({
          repositoryRoot: workspace.path,
          targetRevision: input.integrationRevision,
          execute: options.git,
        });
        // R2-F1: explicit structured forceFullSuite ALWAYS suppresses tiers.
        const explicitFull = input.forceFullSuite === true;
        const milestoneGate = input.validationTierInput?.isMilestoneGate === true;
        const boundaryTier = input.validationTierInput && profile.tiers && !explicitFull
          ? tierCommandsForTier(profile.tiers, selectValidationTier({ changeRisk: input.validationTierInput.changeRisk, isMilestoneGate: input.validationTierInput.isMilestoneGate, isFinalCandidate: false }))
          : undefined;
        // R2-F1: milestone without a configured slow tier falls back to full (IV-2).
        const testsForceFull = explicitFull || (milestoneGate && !boundaryTier);
        const checks: DeliveryBoundaryCheck[] = [];
        let testIntegrity: TestIntegrityBoundary | undefined;
        if (trustedProjection?.testIntegrity) {
          const baseline = trustedProjection.testIntegrity.baseline;
          const ready = readyPlanIdentity(trustedProjection);
          const review = trustedProjection.delivery?.reviews[input.taskId];
          if (!baseline || !ready || !review) throw new Error("Test-integrity boundary lacks its trusted identity records.");
          const candidatePin = await inspectTestIntegrityPin({ git: options.git, repositoryRoot: workspace.path, revision: input.integrationRevision, commands: projectCheckCommandsForCategory(profile, "tests") ?? profile.commands.tests ?? [] });
          testIntegrity = { version: 1, taskId: input.taskId, integrationRevision: input.integrationRevision,
            planRevisionId: ready.revisionId, planDigest: ready.digest, baselineRevision: baseline.pin.revision,
            baselinePinDigest: baseline.pinDigest, candidatePinDigest: testIntegrityPinDigest(candidatePin),
            submissionAttempt: review.submissionAttempt, changeSetId: review.changeSetId, candidatePin };
          const explicit = Object.values(trustedProjection.testIntegrity.exceptions).findLast((exception) => testIntegrityExceptionMatches(exception, testIntegrity!));
          if (explicit) testIntegrity.exceptionId = explicit.id;
          const findings = unresolvedTestIntegrityFindings({ findings: testIntegrityBaselineFindings(baseline, candidatePin),
            binding: testIntegrity, exception: effectiveTestIntegrityException(trustedProjection, testIntegrity) });
          if (findings.length) {
            // No hidden package/config rewrite and no narrowed candidate script execution.
            checks.push({ checkId: "tests", evidenceIds: [], exitCode: null, outcome: "unknown",
              report: { status: "unknown", runner: "not_run", reason: "Test integrity blocked the changed candidate command/configuration before execution." } });
            checks.push({ checkId: "test_integrity", evidenceIds: [...baseline.evidenceIds], exitCode: 1, outcome: "failed", reason: findings.map((finding) => finding.message).join(" ") });
            return { changedFiles, executedScope: "full_test_script" as const, selection: { rung: selection.rung, selectedTests: [...selection.tests], widened: selection.widened, wideningReasons: [...selection.wideningReasons] }, checks, testIntegrity };
          }
        }
        const categories: Array<"build" | "tests"> = profile.commands.build ? ["build", "tests"] : ["tests"];
        // IV-2: the actual scope of the tests run (builds always run whole).
        let testsScope: DeliveryExecutedScope = "full_test_script";
        let testsTier: ValidationTier | undefined;
        for (const category of categories) {
          const ambientNodeOptions = options.ambientNodeOptions?.();
          const run = await runDeliveryCategory({
            ...(ambientNodeOptions !== undefined ? { ambientNodeOptions } : {}),
            ...(options.activity ? { activity: options.activity } : {}),
            ...(options.toolLookup ? { toolLookup: options.toolLookup } : {}),
            category,
            profile,
            manager: workspace.manager,
            runId: input.runId,
            evidenceTaskId: `delivery:${input.taskId}`,
            // N-R4-3: attempt-scoped so a retried run never reuses keys.
            generationId: `${input.boundaryId}:${input.attempt}:${category}`,
            ...(category === "tests" ? { selection: { rung: selection.rung, widened: selection.widened, tests: selection.tests }, forceFullSuite: testsForceFull } : {}),
            ...(category === "tests" && boundaryTier && input.validationTierInput ? { tierCommands: boundaryTier, validationTier: selectValidationTier({ changeRisk: input.validationTierInput.changeRisk, isMilestoneGate: input.validationTierInput.isMilestoneGate, isFinalCandidate: false }) } : {}),
            git: options.git,
            artifacts: options.artifacts,
            evidenceStore: options.evidenceStore,
            execution: options.execution,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          if (category === "tests") {
            testsScope = run.executedScope;
            testsTier = run.validationTier;
          }
          const report = category === "tests"
            ? run.report ?? { status: "unknown" as const, runner: "none", reason: run.reason ?? "No project test command was detected." }
            : undefined;
          // VF2: a missing tool is recorded as not run, never as a failed or unknown check.
          const outcome = run.notRun ? "not_run" : !run.ran ? "unknown" : report ? testsOutcome(run.exitCode, report) : outcomeFor(run.exitCode);
          // Real counts: say which runner ran and what report is missing.
          const reason = outcome === "passed"
            ? undefined
            : report && report.status === "unknown" && run.exitCode === 0
              ? `Tests exited 0 but did not prove a run: ${report.reason ?? "no readable report"} (runner: ${report.runner}).`
              : run.reason;
          checks.push({
            checkId: category,
            ...(run.command ? { command: run.command, args: run.args } : {}),
            evidenceIds: run.evidenceIds,
            exitCode: run.exitCode,
            outcome,
            ...(reason ? { reason } : {}),
            ...(report ? { report } : {}),
            ...(run.notRun ? { notRun: { ...run.notRun } } : {}),
          });
        }
        if (testIntegrity && trustedProjection?.testIntegrity?.baseline) {
          const baseline = trustedProjection.testIntegrity.baseline;
          const tests = checks.find((check) => check.checkId === "tests");
          const candidateExecuted = executedTestCount(tests?.report?.counts);
          if (candidateExecuted !== undefined) testIntegrity.candidateExecuted = candidateExecuted;
          const findings = testIntegrityBaselineFindings(baseline, testIntegrity.candidatePin, candidateExecuted, { executedScope: testsScope });
          const unresolved = unresolvedTestIntegrityFindings({ findings, binding: testIntegrity,
            exception: effectiveTestIntegrityException(trustedProjection, testIntegrity), candidateExecuted });
          checks.push({ checkId: "test_integrity", evidenceIds: [...new Set([...baseline.evidenceIds, ...(tests?.evidenceIds ?? [])])],
            exitCode: unresolved.length ? 1 : 0, outcome: unresolved.length ? "failed" : "passed",
            ...(unresolved.length ? { reason: unresolved.map((finding) => finding.message).join(" ") } : {}) });
        }
        return {
          changedFiles,
          executedScope: testsScope,
          ...(testsTier ? { validationTier: testsTier } : {}),
          selection: { rung: selection.rung, selectedTests: [...selection.tests], widened: selection.widened, wideningReasons: [...selection.wideningReasons] },
          checks,
          ...(testIntegrity ? { testIntegrity } : {}),
        };
      } finally {
        const validationFinish = (options.validationAccounting?.clock ?? (() => new Date().toISOString()))();
        // R2-F2: cleanup only if workspace creation succeeded.
        if (workspace) {
          await options.boundaryWorkspace.cleanup().catch(() => undefined);
        }
        if (options.validationAccounting) {
          recordValidationBoundarySegment(options.validationAccounting.ledger, {
            runId: input.runId,
            taskId: input.taskId,
            boundaryId: input.boundaryId,
            attempt: input.attempt,
            startedAt: validationStart,
            finishedAt: validationFinish,
          });
        }
      }
    },
  };
}
