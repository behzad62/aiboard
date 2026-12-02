import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ArtifactStore } from "./artifact-store.js";
import type { ChildEnvironmentIdentity, WorkingTreeIdentity } from "./command-evidence-identity.js";
import type { EvidenceRecord, EvidenceStore, CommandEvidenceFact } from "./evidence-store.js";
import type { GenericProcessResult } from "./execution-safety-contracts.js";
import type { OneShotCommandRequest, OneShotCommandResult } from "./one-shot-command-executor.js";

export interface CommandExecutionSnapshot {
  readonly key: string;
  /**
   * Gap 3 (P1-3): canonical repo-root deterministic reuse key for explicitly allowlisted
   * read-only verification commands (e.g., typecheck, lint, relative-path node/tsx --test).
   * Never populated for arbitrary commands, mutating/output-writing flags, or unknown identity.
   */
  readonly crossWorktreeKey?: string;
  readonly process: GenericProcessResult;
}

export interface DeterministicCommandClassification {
  readonly eligible: boolean;
  readonly canonicalExecutable?: "node" | "npm" | "npx";
  readonly reason: string;
}

const MUTATING_NPM_SCRIPT_SEGMENTS = new Set([
  "fix",
  "write",
  "update",
  "format",
  "fmt",
  "build",
  "emit",
  "clean",
  "gen",
  "generate",
  "install",
  "publish",
  "deploy",
  "migrate",
]);

const ALLOWLISTED_TSC_FLAGS = new Set([
  "--noEmit",
  "-p",
  "--project",
  "--pretty",
  "--skipLibCheck",
  "--strict",
  "--noUnusedLocals",
  "--noUnusedParameters",
]);

const ALLOWLISTED_ESLINT_BOOLEAN_FLAGS = new Set([
  "--quiet",
  "--no-error-on-unmatched-pattern",
  "--no-warn-ignored",
]);

const ALLOWLISTED_TEST_REPORTERS = new Set(["spec", "tap", "dot"]);

function canonicalDeterministicExecutable(executable: string): "node" | "npm" | "npx" | undefined {
  const base = executable.replace(/^.*[\\/]/, "").toLowerCase();
  if (base === "node" || base === "node.exe") return "node";
  if (base === "npm" || base === "npm.cmd") return "npm";
  if (base === "npx" || base === "npx.cmd") return "npx";
  return undefined;
}

function hasUnsafeCrossWorktreeArg(arg: string): string | undefined {
  if (!arg) return "empty_arg";
  const eq = arg.indexOf("=");
  const valuePart = eq >= 0 ? arg.slice(eq + 1) : arg;
  // Block Windows drive paths (including drive-relative C:foo.ts), UNC paths, POSIX root paths
  if (/^[a-zA-Z]:/.test(valuePart) || valuePart.startsWith("\\\\") || valuePart.startsWith("/")) {
    return "absolute_or_drive_path_arg";
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(valuePart)) return "parent_traversal_arg";
  if (/[><|;&]/.test(arg)) return "shell_metachar_arg";
  return undefined;
}

function isRelativeTestPath(arg: string): boolean {
  return !arg.startsWith("-") && /\.(?:[cm]?[jt]s)$/i.test(arg);
}

function validateNodeTestArgs(rest: readonly string[]): string | undefined {
  if (rest.length === 0) return "missing_test_targets";
  let targetCount = 0;
  for (const arg of rest) {
    if (!arg.startsWith("-")) {
      if (!isRelativeTestPath(arg)) return `non_test_path:${arg}`;
      targetCount += 1;
      continue;
    }
    if (arg === "--test-only") continue;
    if (/^--test-concurrency=[1-9][0-9]{0,2}$/.test(arg)) continue;
    if (arg.startsWith("--test-name-pattern=") && arg.length > "--test-name-pattern=".length) continue;
    if (arg.startsWith("--test-skip-pattern=") && arg.length > "--test-skip-pattern=".length) continue;
    if (arg.startsWith("--test-reporter=")) {
      const reporter = arg.slice("--test-reporter=".length);
      if (ALLOWLISTED_TEST_REPORTERS.has(reporter)) continue;
      return `disallowed_test_reporter:${reporter}`;
    }
    return `disallowed_test_flag:${arg}`;
  }
  return targetCount > 0 ? undefined : "missing_test_targets";
}

function validateTscNoEmitArgs(rest: readonly string[]): string | undefined {
  let sawNoEmit = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--noEmit") {
      // Reject `--noEmit false` / `--noEmit 0` which TypeScript parses as emit-enabled.
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (next.toLowerCase() === "true") {
          i += 1;
        } else {
          return "tsc_noemit_non_true_value";
        }
      }
      sawNoEmit = true;
      continue;
    }
    if (arg === "-p" || arg === "--project") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-") || !/\.json$/i.test(next)) return "tsc_invalid_project_arg";
      i += 1;
      continue;
    }
    if (arg === "--pretty") {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (next !== "true" && next !== "false") return "tsc_invalid_pretty_arg";
        i += 1;
      }
      continue;
    }
    if (ALLOWLISTED_TSC_FLAGS.has(arg)) continue;
    return `disallowed_tsc_flag:${arg}`;
  }
  return sawNoEmit ? undefined : "tsc_missing_noemit";
}

function validateEslintReadOnlyArgs(rest: readonly string[]): string | undefined {
  let targetCount = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith("-")) {
      targetCount += 1;
      continue;
    }
    if (ALLOWLISTED_ESLINT_BOOLEAN_FLAGS.has(arg)) continue;
    if (arg === "--max-warnings") {
      const next = rest[i + 1];
      if (!next || !/^(0|[1-9][0-9]*)$/.test(next)) return "eslint_invalid_max_warnings";
      i += 1;
      continue;
    }
    if (/^--max-warnings=(0|[1-9][0-9]*)$/.test(arg)) continue;
    return `disallowed_eslint_flag:${arg}`;
  }
  return targetCount > 0 ? undefined : "eslint_missing_targets";
}

/**
 * Explicit, strict per-command allowlist for cross-worktree deterministic command reuse.
 * Only pure read-only verification commands with relative repo paths and allowlisted
 * read-only flags are eligible.
 */
export function classifyDeterministicCrossWorktreeCommand(
  executable: string,
  args: readonly string[],
): DeterministicCommandClassification {
  const canonical = canonicalDeterministicExecutable(executable);
  if (!canonical) return { eligible: false, reason: "unsupported_executable" };
  if (args.length === 0) return { eligible: false, reason: "empty_arguments" };
  for (const arg of args) {
    const unsafe = hasUnsafeCrossWorktreeArg(arg);
    if (unsafe) return { eligible: false, reason: unsafe };
  }
  if (canonical === "npm") {
    if (args.length === 2 && args[0] === "run") {
      const script = args[1]!;
      if (/^(typecheck|lint|check)(:[a-z0-9._-]+)?$/i.test(script)) {
        const segments = script.toLowerCase().split(/[:_-]+/);
        if (segments.some((seg) => MUTATING_NPM_SCRIPT_SEGMENTS.has(seg))) {
          return { eligible: false, reason: "npm_script_mutating_segment" };
        }
        return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_npm_read_only_script" };
      }
    }
    return { eligible: false, reason: "npm_script_not_allowlisted" };
  }
  if (canonical === "npx") {
    if (args[0] === "tsc") {
      const issue = validateTscNoEmitArgs(args.slice(1));
      if (issue) return { eligible: false, reason: issue };
      return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_tsc_no_emit" };
    }
    if (args[0] === "eslint") {
      const issue = validateEslintReadOnlyArgs(args.slice(1));
      if (issue) return { eligible: false, reason: issue };
      return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_eslint_read_only" };
    }
    if (args[0] === "tsx" && args[1] === "--test") {
      const issue = validateNodeTestArgs(args.slice(2));
      if (issue) return { eligible: false, reason: issue };
      return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_tsx_test" };
    }
    return { eligible: false, reason: "npx_command_not_allowlisted" };
  }
  // canonical === "node"
  if (args[0] === "--test") {
    const issue = validateNodeTestArgs(args.slice(1));
    if (issue) return { eligible: false, reason: issue };
    return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_node_test" };
  }
  return { eligible: false, reason: "node_command_not_allowlisted" };
}

/**
 * Gap 3 (Blocking #3): Bind cross-worktree identity to actual installed dependency & gitignored
 * build-output state in `cwd` (which Git's tracked `treeId` excludes).
 * Read-only: never mutates the worktree. Fails closed (`undefined`) if state cannot be inspected.
 */
export async function captureInstalledWorkspaceStateDigest(cwd: string): Promise<string | undefined> {
  try {
    const nmPath = join(cwd, "node_modules");
    let nodeModulesState: unknown;
    try {
      const st = await lstat(nmPath);
      const realNm = await realpath(nmPath);
      let hiddenLockSha: string | null = null;
      try {
        hiddenLockSha = createHash("sha256")
          .update(await readFile(join(realNm, ".package-lock.json")))
          .digest("hex");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
      if (st.isSymbolicLink()) {
        // Shared junction/symlink (e.g. WorkspaceManager linking repo node_modules): canonical realpath proves identity.
        nodeModulesState = {
          status: "symlink",
          realTarget: globalThis.process.platform === "win32" ? realNm.toLowerCase() : realNm,
          hiddenLockSha,
        };
      } else if (st.isDirectory()) {
        if (!hiddenLockSha) {
          // Physical node_modules without .package-lock.json: fail closed across worktrees unless exact top-level + no hidden lock is hashed?
          // Better fail closed so differing unverified physical installs never match across worktrees!
          return undefined;
        }
        const entries = (await readdir(realNm)).sort();
        nodeModulesState = { status: "dir", hiddenLockSha, entryCount: entries.length };
      } else {
        return undefined;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        nodeModulesState = { status: "absent" };
      } else {
        return undefined;
      }
    }

    // Check common gitignored build/env artifacts that can alter typecheck/lint/test outcomes.
    const ignoredPresence: Array<[string, string]> = [];
    for (const rel of [".env.local", "dist", "build", ".next/types", "tsconfig.tsbuildinfo"]) {
      const target = join(cwd, rel);
      try {
        const st = await lstat(target);
        if (st.isFile()) {
          const sha = createHash("sha256").update(await readFile(target)).digest("hex");
          ignoredPresence.push([rel, `file:${sha}`]);
        } else if (st.isDirectory()) {
          const names = (await readdir(target)).sort();
          ignoredPresence.push([rel, `dir:${createHash("sha256").update(JSON.stringify(names)).digest("hex")}`]);
        } else {
          ignoredPresence.push([rel, "other"]);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          ignoredPresence.push([rel, "absent"]);
        } else {
          return undefined;
        }
      }
    }

    return createHash("sha256")
      .update(JSON.stringify({ version: 1, nodeModulesState, ignoredPresence }))
      .digest("hex");
  } catch {
    return undefined;
  }
}

function hasValidReuseIdentity(
  tree: WorkingTreeIdentity,
  environment: ChildEnvironmentIdentity,
  executionContext?: { requiredLifecycleScope: string; implementationDigest: string; configDigest: string },
): boolean {
  if (!executionContext || !/^[a-f0-9]{64}$/.test(executionContext.implementationDigest) || !/^[a-f0-9]{64}$/.test(executionContext.configDigest)) return false;
  const validVersionSource =
    environment.runtime?.versionSource === "runner_node_same_executable" ||
    environment.runtime?.versionSource === "runner_node_colocated_npm";
  return !(
    tree.status !== "known" ||
    !tree.treeId ||
    environment.status !== "known" ||
    !environment.fingerprint ||
    !environment.runtime ||
    !environment.runtime.version ||
    environment.runtime.kind !== "node" ||
    !validVersionSource ||
    !/^[a-f0-9]{64}$/.test(environment.runtime.executableDigest) ||
    !environment.environmentDigest ||
    !environment.lockfileDigest ||
    environment.provider ||
    environment.unavailable.length !== 0
  );
}

/** Literal launch context. No path/argv/environment normalization to manufacture hits. */
export function commandReuseKey(request: Pick<OneShotCommandRequest, "executable" | "arguments" | "workingDirectory" | "timeoutMs" | "lifecycleRequirements">, tree: WorkingTreeIdentity, environment: ChildEnvironmentIdentity, executionContext?: {requiredLifecycleScope: string; implementationDigest: string; configDigest: string}): string | undefined {
  if (tree.status !== "known" || !hasValidReuseIdentity(tree, environment, executionContext)) return undefined;
  return createHash("sha256").update(JSON.stringify([tree.treeId, request.executable, [...request.arguments], request.workingDirectory, request.timeoutMs, request.lifecycleRequirements ?? null, environment.fingerprint, environment.environmentDigest, environment.lockfileDigest, environment.runtime, executionContext])).digest("hex");
}

/**
 * Gap 3 (P1-3): Cross-worktree deterministic reuse key.
 * Safe ONLY when:
 * 1. Tree identity is `known` (which `captureWorkingTreeIdentity` proves is canonical Git repo root ".").
 * 2. Environment, lockfiles, colocated Node runtime, and execution backend context are all `known`.
 * 3. `installedWorkspaceStateDigest` (64-hex SHA-256 of `node_modules` & gitignored build/env artifacts) is proven.
 * 4. Command matches `classifyDeterministicCrossWorktreeCommand` (strict read-only verification allowlist).
 * 5. Caller enforces worker/subagent `run_evidence_command` only, `freshExecution !== true`, no file outputs,
 *    strict finite `timeoutMs > sourceDurationMs`, and path-dependent output rejection on lookup.
 */
export function crossWorktreeCommandReuseKey(
  request: Pick<OneShotCommandRequest, "executable" | "arguments" | "lifecycleRequirements">,
  tree: WorkingTreeIdentity,
  environment: ChildEnvironmentIdentity,
  executionContext?: { requiredLifecycleScope: string; implementationDigest: string; configDigest: string },
  installedWorkspaceStateDigest?: string,
  repoRelativeCwd = ".",
): string | undefined {
  if (repoRelativeCwd !== "." && (repoRelativeCwd.startsWith("/") || repoRelativeCwd.includes("..") || /^[a-zA-Z]:/.test(repoRelativeCwd))) {
    return undefined;
  }
  if (!installedWorkspaceStateDigest || !/^[a-f0-9]{64}$/.test(installedWorkspaceStateDigest)) {
    return undefined;
  }
  if (tree.status !== "known" || !hasValidReuseIdentity(tree, environment, executionContext)) return undefined;
  const classified = classifyDeterministicCrossWorktreeCommand(request.executable, request.arguments);
  if (!classified.eligible || !classified.canonicalExecutable) return undefined;
  return createHash("sha256").update(
    JSON.stringify([
      "cross-worktree-v2",
      tree.treeId,
      repoRelativeCwd,
      installedWorkspaceStateDigest,
      classified.canonicalExecutable,
      [...request.arguments],
      request.lifecycleRequirements ?? null,
      environment.fingerprint,
      environment.environmentDigest,
      environment.lockfileDigest,
      environment.runtime,
      executionContext,
    ]),
  ).digest("hex");
}

function outputContainsWorktreePath(text: string, cwd: string): boolean {
  if (!text || !cwd || cwd.length < 4) return false;
  const trimmed = cwd.replace(/[\\/]+$/, "");
  if (trimmed.length < 4) return false;
  const fwd = trimmed.replace(/\\/g, "/");
  const bwd = trimmed.replace(/\//g, "\\");
  const jsonEscapedBwd = bwd.replace(/\\/g, "\\\\");
  const encodedFwd = encodeURI(fwd);
  let fileUrl: string | undefined;
  try {
    fileUrl = pathToFileURL(trimmed).href;
  } catch {
    fileUrl = undefined;
  }
  const needles = [fwd, bwd, jsonEscapedBwd, encodedFwd, ...(fileUrl ? [fileUrl] : [])];
  if (globalThis.process.platform === "win32") {
    const lowerText = text.toLowerCase();
    return needles.some((needle) => lowerText.includes(needle.toLowerCase()));
  }
  return needles.some((needle) => text.includes(needle));
}

export interface FindReusableCommandOptions {
  readonly crossWorktreeKey?: string;
  readonly requestTimeoutMs?: number;
}

async function verifyReusableCandidate(
  record: EvidenceRecord,
  artifacts: ArtifactStore,
  runId: string,
  checkPathDependence: boolean,
  requestTimeoutMs?: number,
): Promise<boolean> {
  const fact = record.fact;
  if (record.runId !== runId || record.status !== "observed" || fact.kind !== "command" || fact.reused_from || !fact.executionSnapshot || fact.workingTreeIdentity?.status !== "known" || fact.childEnvironmentIdentity?.status !== "known") return false;
  const process = fact.executionSnapshot.process;
  if (fact.exitCode !== 0 || fact.signal || fact.timedOut || fact.cancelled || fact.outputTruncated || fact.outputLossy !== false || fact.errorCode || fact.cleanup?.state !== "verified_empty" || process.outcome !== "exited" || process.exitCode !== 0 || process.signal || process.cleanup.state !== "verified_empty" || process.output.length !== 2 || process.startedAt !== fact.startedAt || process.finishedAt !== fact.finishedAt) return false;
  if (checkPathDependence) {
    if (fact.outputs) return false;
    // Fail-closed: cross-worktree reuse requires an explicit finite positive requestTimeoutMs > source duration.
    if (typeof requestTimeoutMs !== "number" || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      return false;
    }
    const startedMs = Date.parse(fact.startedAt);
    const finishedMs = Date.parse(fact.finishedAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) return false;
    if (finishedMs - startedMs >= requestTimeoutMs) return false;
  }
  try {
    for (const stream of ["stdout", "stderr"] as const) {
      const outputs = process.output.filter((output) => output.stream === stream);
      if (outputs.length !== 1) throw new Error("Incomplete output snapshot.");
      const output = outputs[0]!;
      const hash = stream === "stdout" ? fact.stdoutArtifactHash : fact.stderrArtifactHash;
      const artifact = await artifacts.verify(hash);
      if (output.truncated || output.lossyBytes !== 0 || output.totalBytes !== artifact.byteLength || createHash("sha256").update(output.tail).digest("hex") !== hash) throw new Error("Incomplete immutable output.");
      if (checkPathDependence && outputContainsWorktreePath(output.tail, fact.cwd)) {
        return false;
      }
    }
    return true;
  } catch {
    /* Missing/substituted/lossy source is a conservative execution miss. */
    return false;
  }
}

export async function findReusableCommand(
  store: EvidenceStore,
  artifacts: ArtifactStore,
  runId: string,
  key: string,
  options?: FindReusableCommandOptions,
): Promise<EvidenceRecord | undefined> {
  // Query is run-scoped; reused rows never become independent original executions.
  let records: EvidenceRecord[];
  try {records = store.list({runId, limit: 1_000});} catch {return undefined;}
  // Pass 1: exact literal key match (same worktree, same timeoutMs).
  for (const record of records) {
    if (record.fact.kind !== "command" || record.fact.executionSnapshot?.key !== key) continue;
    if (await verifyReusableCandidate(record, artifacts, runId, false)) return record;
  }
  // Pass 2: opt-in cross-worktree deterministic reuse (only for allowlisted read-only commands
  // with verified repo-root tree, environment, lockfile, runtime, duration < timeoutMs, and
  // zero worktree-path leakage in stdout/stderr).
  if (options?.crossWorktreeKey) {
    for (const record of records) {
      if (record.fact.kind !== "command" || record.fact.executionSnapshot?.crossWorktreeKey !== options.crossWorktreeKey) continue;
      if (await verifyReusableCandidate(record, artifacts, runId, true, options.requestTimeoutMs)) return record;
    }
  }
  return undefined;
}

/** Preserve original observation timing and output; reuse records add only provenance. */
export function commandReuseMetadata(result: OneShotCommandResult): Partial<CommandEvidenceFact> {
  const source = result.reuseSource;
  const fact = source?.fact;
  return {
    ...(result.executionSnapshot ? {executionSnapshot: result.executionSnapshot, ...(result.executionSnapshot.process.startedAt ? {startedAt: result.executionSnapshot.process.startedAt} : {}), finishedAt: result.executionSnapshot.process.finishedAt} : {}),
    ...(source && fact?.kind === "command" ? {reused_from: source.id, startedAt: fact.startedAt, finishedAt: fact.finishedAt, stdoutArtifactHash: fact.stdoutArtifactHash, stderrArtifactHash: fact.stderrArtifactHash} : {}),
  };
}
