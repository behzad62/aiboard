import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { ArtifactStore } from "./artifact-store.js";
import type { ChildEnvironmentIdentity, WorkingTreeIdentity } from "./command-evidence-identity.js";
import type { EvidenceRecord, EvidenceStore, CommandEvidenceFact } from "./evidence-store.js";
import type { GenericProcessResult } from "./execution-safety-contracts.js";
import type { OneShotCommandRequest, OneShotCommandResult } from "./one-shot-command-executor.js";

export interface CommandExecutionSnapshot {
  readonly key: string;
  /**
   * Gap 3 / Finding 1 (P1-3): canonical repo-root deterministic reuse key for
   * contract-verified read-only verification commands (verified `tsc --noEmit`
   * config chain or explicitly host-approved deterministic command contracts).
   * Never populated for unverified script names, arbitrary tests, physical
   * per-worktree `node_modules`, unverifiable generated dirs, or unknown identity.
   */
  readonly crossWorktreeKey?: string;
  readonly process: GenericProcessResult;
}

/**
 * Trusted host-declared deterministic command contract (never model-authored).
 * Required before cross-worktree reuse may consider non-compiler commands (such
 * as explicitly pure unit test suites).
 */
export interface DeterministicCommandContract {
  readonly id: string;
  readonly executable: "node" | "npm" | "npx";
  readonly arguments: readonly string[];
}

export interface DeterministicCommandClassification {
  readonly eligible: boolean;
  readonly canonicalExecutable?: "node" | "npm" | "npx";
  readonly contractDigest?: string;
  readonly reason: string;
}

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

const UNVERIFIABLE_GENERATED_DIRS = [
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  ".nyc_output",
] as const;

const STATEFUL_CACHE_FILES = [
  "tsconfig.tsbuildinfo",
  "runner-v2/tsconfig.tsbuildinfo",
  ".eslintcache",
] as const;

const MAX_ENV_FILE_BYTES = 1_048_576;
const MAX_TSCONFIG_EXTENDS_DEPTH = 8;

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

function validateTscNoEmitArgs(rest: readonly string[]): { readonly issue?: string; readonly projectPath: string } {
  let sawNoEmit = false;
  let projectPath = "tsconfig.json";
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--noEmit") {
      // Reject `--noEmit false` / `--noEmit 0` which TypeScript parses as emit-enabled.
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (next.toLowerCase() === "true") {
          i += 1;
        } else {
          return { issue: "tsc_noemit_non_true_value", projectPath };
        }
      }
      sawNoEmit = true;
      continue;
    }
    if (arg === "-p" || arg === "--project") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-") || !/\.json$/i.test(next)) {
        return { issue: "tsc_invalid_project_arg", projectPath };
      }
      projectPath = next;
      i += 1;
      continue;
    }
    if (arg === "--pretty") {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (next !== "true" && next !== "false") return { issue: "tsc_invalid_pretty_arg", projectPath };
        i += 1;
      }
      continue;
    }
    if (ALLOWLISTED_TSC_FLAGS.has(arg)) continue;
    return { issue: `disallowed_tsc_flag:${arg}`, projectPath };
  }
  return sawNoEmit ? { projectPath } : { issue: "tsc_missing_noemit", projectPath };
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

function findMatchingApprovedContract(
  canonical: "node" | "npm" | "npx",
  args: readonly string[],
  approvedContracts?: readonly DeterministicCommandContract[],
): DeterministicCommandContract | undefined {
  if (!approvedContracts || approvedContracts.length === 0) return undefined;
  return approvedContracts.find(
    (contract) =>
      contract.executable === canonical &&
      contract.arguments.length === args.length &&
      contract.arguments.every((value, idx) => value === args[idx]),
  );
}

function validateContractArgs(canonical: "node" | "npm" | "npx", args: readonly string[]): string | undefined {
  if (canonical === "node") {
    return args[0] === "--test" ? validateNodeTestArgs(args.slice(1)) : "node_contract_not_test";
  }
  if (canonical === "npx") {
    if (args[0] === "tsc") return validateTscNoEmitArgs(args.slice(1)).issue;
    if (args[0] === "eslint") return validateEslintReadOnlyArgs(args.slice(1));
    if (args[0] === "tsx" && args[1] === "--test") return validateNodeTestArgs(args.slice(2));
    return "npx_contract_unsupported";
  }
  return "npm_contract_requires_script_verification";
}

/**
 * Synchronous classification gate for cross-worktree reuse.
 *
 * Finding 1 (P1-3): NEVER trusts `npm run <name>` script names or arbitrary
 * `node --test` / `npx tsx --test` / `npx eslint` invocations.
 * Only direct `npx tsc --noEmit` (which still requires transitive tsconfig verification
 * via `verifyDeterministicCrossWorktreeCommand`) or an explicitly host-approved
 * `DeterministicCommandContract` (passing strict read-only arg validation) is eligible.
 */
export function classifyDeterministicCrossWorktreeCommand(
  executable: string,
  args: readonly string[],
  options?: { readonly approvedContracts?: readonly DeterministicCommandContract[] },
): DeterministicCommandClassification {
  const canonical = canonicalDeterministicExecutable(executable);
  if (!canonical) return { eligible: false, reason: "unsupported_executable" };
  if (args.length === 0) return { eligible: false, reason: "empty_arguments" };
  for (const arg of args) {
    const unsafe = hasUnsafeCrossWorktreeArg(arg);
    if (unsafe) return { eligible: false, reason: unsafe };
  }
  if (canonical === "npx" && args[0] === "tsc") {
    const check = validateTscNoEmitArgs(args.slice(1));
    if (check.issue) return { eligible: false, reason: check.issue };
    return { eligible: true, canonicalExecutable: canonical, reason: "allowlisted_tsc_no_emit" };
  }
  const approved = findMatchingApprovedContract(canonical, args, options?.approvedContracts);
  if (approved) {
    const issue = validateContractArgs(canonical, args);
    if (issue) return { eligible: false, reason: issue };
    const contractDigest = createHash("sha256")
      .update(JSON.stringify(["approved-contract-v1", approved.id, canonical, [...args]]))
      .digest("hex");
    return {
      eligible: true,
      canonicalExecutable: canonical,
      contractDigest,
      reason: "approved_deterministic_contract",
    };
  }
  return { eligible: false, reason: "requires_verified_deterministic_contract" };
}

function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1]!;
        i += 1;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function isInsideRoot(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function verifyTransitiveTsconfigNoEmit(cwd: string, projectPath: string): Promise<string | undefined> {
  try {
    const realRoot = await realpath(cwd);
    const chain: Array<{ readonly relPath: string; readonly sha256: string }> = [];
    const seen = new Set<string>();
    let currentAbs = resolve(realRoot, projectPath);

    for (let depth = 0; depth < MAX_TSCONFIG_EXTENDS_DEPTH; depth += 1) {
      const realCfg = await realpath(currentAbs);
      if (!isInsideRoot(realRoot, realCfg)) return undefined;
      const key = globalThis.process.platform === "win32" ? realCfg.toLowerCase() : realCfg;
      if (seen.has(key)) return undefined; // cycle
      seen.add(key);

      const raw = await readFile(realCfg, "utf8");
      const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as {
        extends?: unknown;
        compilerOptions?: Record<string, unknown>;
      };
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;

      const opts = parsed.compilerOptions;
      if (opts && typeof opts === "object") {
        // Refuse stateful/incremental/composite/emit-writing or plugin-loading compiler configs.
        if (opts.incremental === true || opts.composite === true || opts.tsBuildInfoFile !== undefined) return undefined;
        if (opts.emitDeclarationOnly === true || opts.noEmit === false) return undefined;
        if (Array.isArray(opts.plugins) && opts.plugins.length > 0) return undefined;
      }

      chain.push({
        relPath: relative(realRoot, realCfg).replace(/\\/g, "/"),
        sha256: createHash("sha256").update(raw).digest("hex"),
      });

      if (parsed.extends === undefined) {
        return createHash("sha256").update(JSON.stringify(["tsconfig-chain-v1", chain])).digest("hex");
      }
      if (typeof parsed.extends !== "string" || !parsed.extends.startsWith(".")) {
        // External package extends (or array extends) cannot be statically proven without deep package inspection.
        return undefined;
      }
      const nextRel = parsed.extends.endsWith(".json") ? parsed.extends : `${parsed.extends}.json`;
      currentAbs = resolve(dirname(realCfg), nextRel);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Async content/config-verified command eligibility check for cross-worktree reuse.
 *
 * - For `npx tsc --noEmit [-p <rel.json>]`: verifies transitive `tsconfig` chain inside `cwd`
 *   has no incremental/composite/tsBuildInfo/plugin settings and binds its exact content hash.
 * - For `npm run <script>`: NEVER trusts the script name; reads `package.json`, rejects any
 *   `pre<script>`/`post<script>` hooks or shell metacharacters, and ONLY accepts if the actual
 *   script body is literally `tsc --noEmit` (or `npx tsc --noEmit`) with a verified tsconfig chain.
 * - For any other command (tests, eslint, etc.): ONLY accepts an explicitly host-approved
 *   `DeterministicCommandContract` passing strict read-only arg validation.
 */
export async function verifyDeterministicCrossWorktreeCommand(
  cwd: string,
  executable: string,
  args: readonly string[],
  options?: { readonly approvedContracts?: readonly DeterministicCommandContract[] },
): Promise<DeterministicCommandClassification> {
  const canonical = canonicalDeterministicExecutable(executable);
  if (!canonical) return { eligible: false, reason: "unsupported_executable" };
  if (args.length === 0) return { eligible: false, reason: "empty_arguments" };
  for (const arg of args) {
    const unsafe = hasUnsafeCrossWorktreeArg(arg);
    if (unsafe) return { eligible: false, reason: unsafe };
  }

  // Case 1: Direct `npx tsc --noEmit [-p <rel.json>]`
  if (canonical === "npx" && args[0] === "tsc") {
    const check = validateTscNoEmitArgs(args.slice(1));
    if (check.issue) return { eligible: false, reason: check.issue };
    const tsconfigDigest = await verifyTransitiveTsconfigNoEmit(cwd, check.projectPath);
    if (!tsconfigDigest) return { eligible: false, reason: "unverifiable_tsconfig_chain" };
    return {
      eligible: true,
      canonicalExecutable: "npx",
      contractDigest: createHash("sha256")
        .update(JSON.stringify(["verified-tsc-noemit-v1", tsconfigDigest]))
        .digest("hex"),
      reason: "verified_tsc_no_emit_contract",
    };
  }

  // Case 2: `npm run <script>` — verify actual package.json script body, zero pre/post hooks, pure tsc --noEmit!
  if (canonical === "npm" && args.length === 2 && args[0] === "run") {
    const scriptName = args[1]!;
    try {
      const rawPkg = await readFile(join(cwd, "package.json"), "utf8");
      const pkg = JSON.parse(rawPkg) as { scripts?: Record<string, unknown> };
      const scripts = pkg?.scripts;
      if (!scripts || typeof scripts !== "object") {
        return { eligible: false, reason: "package_json_missing_scripts" };
      }
      if (Object.hasOwn(scripts, `pre${scriptName}`) || Object.hasOwn(scripts, `post${scriptName}`)) {
        return { eligible: false, reason: "npm_script_has_lifecycle_hook" };
      }
      const body = scripts[scriptName];
      if (typeof body !== "string" || !body.trim()) {
        return { eligible: false, reason: "npm_script_missing" };
      }
      if (/[&|;><`$\r\n"'()%]/.test(body)) {
        return { eligible: false, reason: "npm_script_contains_shell_syntax" };
      }
      const tokens = body.trim().split(/\s+/);
      let tscArgs: string[] | undefined;
      if (tokens[0] === "tsc") tscArgs = tokens.slice(1);
      else if (tokens[0] === "npx" && tokens[1] === "tsc") tscArgs = tokens.slice(2);
      if (!tscArgs) {
        return { eligible: false, reason: "npm_script_body_not_verified_deterministic_compiler" };
      }
      for (const tok of tscArgs) {
        const unsafe = hasUnsafeCrossWorktreeArg(tok);
        if (unsafe) return { eligible: false, reason: unsafe };
      }
      const check = validateTscNoEmitArgs(tscArgs);
      if (check.issue) return { eligible: false, reason: check.issue };
      const tsconfigDigest = await verifyTransitiveTsconfigNoEmit(cwd, check.projectPath);
      if (!tsconfigDigest) return { eligible: false, reason: "unverifiable_tsconfig_chain" };
      return {
        eligible: true,
        canonicalExecutable: "npm",
        contractDigest: createHash("sha256")
          .update(JSON.stringify(["verified-npm-tsc-noemit-v1", scriptName, tokens, tsconfigDigest]))
          .digest("hex"),
        reason: "verified_npm_tsc_no_emit_script",
      };
    } catch {
      return { eligible: false, reason: "package_json_unreadable" };
    }
  }

  // Case 3: Explicitly host-approved deterministic command contract (e.g. declared pure test suite)
  const approved = findMatchingApprovedContract(canonical, args, options?.approvedContracts);
  if (approved) {
    const issue = validateContractArgs(canonical, args);
    if (issue) return { eligible: false, reason: issue };
    return {
      eligible: true,
      canonicalExecutable: canonical,
      contractDigest: createHash("sha256")
        .update(JSON.stringify(["approved-contract-v1", approved.id, canonical, [...args]]))
        .digest("hex"),
      reason: "approved_deterministic_contract",
    };
  }

  return { eligible: false, reason: "requires_verified_deterministic_contract" };
}

/**
 * Finding 1 (P1-3): Strict fail-closed verification of non-Git workspace state in `cwd`.
 * - `node_modules`: ONLY `absent` or a shared symlink/junction (canonical realTarget +
 *   `.package-lock.json` SHA-256 + target mtimeNs) is accepted. Independent physical
 *   `node_modules` directories fail closed (`undefined`) because lockfile + top-level count
 *   cannot prove deep file content identity.
 * - Generated/cache directories (`dist`, `build`, `out`, `.next`, `.turbo`, `.cache`, etc.)
 *   and incremental state files (`*.tsbuildinfo`, `.eslintcache`): ANY presence fails closed
 *   (`undefined`) instead of hashing filenames alone.
 * - `.env` / `.env.*` root files: exact file bytes SHA-256 hashed (fails closed if non-regular or >1 MiB).
 * Read-only: never mutates the worktree.
 */
export async function captureInstalledWorkspaceStateDigest(cwd: string): Promise<string | undefined> {
  try {
    const nmPath = join(cwd, "node_modules");
    let nodeModulesState: unknown;
    try {
      const st = await lstat(nmPath);
      if (st.isSymbolicLink()) {
        const realNm = await realpath(nmPath);
        const realStat = await lstat(realNm, { bigint: true });
        if (!realStat.isDirectory()) return undefined;
        let hiddenLockSha: string | null = null;
        try {
          hiddenLockSha = createHash("sha256")
            .update(await readFile(join(realNm, ".package-lock.json")))
            .digest("hex");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        }
        nodeModulesState = {
          status: "symlink",
          realTarget: globalThis.process.platform === "win32" ? realNm.toLowerCase() : realNm,
          hiddenLockSha,
          realMtimeNs: realStat.mtimeNs.toString(),
        };
      } else {
        // Physical per-worktree node_modules cannot be proven deeply identical across worktrees
        // via lockfile + entry count alone; fail closed to refuse false cross-worktree reuse.
        return undefined;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        nodeModulesState = { status: "absent" };
      } else {
        return undefined;
      }
    }

    // Fail closed if ANY unverifiable generated/build/cache directory exists in cwd.
    for (const rel of UNVERIFIABLE_GENERATED_DIRS) {
      try {
        await lstat(join(cwd, rel));
        return undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
    }

    // Fail closed if ANY known incremental cache file exists.
    for (const rel of STATEFUL_CACHE_FILES) {
      try {
        await lstat(join(cwd, rel));
        return undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
    }

    // Scan root entries for any *.tsbuildinfo (fail closed) or .env* files (hash full bytes).
    const rootEntries = (await readdir(cwd)).sort();
    const envFiles: Array<[string, string]> = [];
    for (const name of rootEntries) {
      const lower = name.toLowerCase();
      if (lower.endsWith(".tsbuildinfo") || lower === ".eslintcache") {
        return undefined;
      }
      if (lower === ".env" || lower.startsWith(".env.")) {
        const target = join(cwd, name);
        const st = await lstat(target);
        if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) return undefined;
        const sha = createHash("sha256").update(await readFile(target)).digest("hex");
        envFiles.push([name, sha]);
      }
    }

    return createHash("sha256")
      .update(JSON.stringify({ version: 2, nodeModulesState, envFiles }))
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
  verifiedCommand?: DeterministicCommandClassification,
  repoRelativeCwd = ".",
): string | undefined {
  if (repoRelativeCwd !== "." && (repoRelativeCwd.startsWith("/") || repoRelativeCwd.includes("..") || /^[a-zA-Z]:/.test(repoRelativeCwd))) {
    return undefined;
  }
  if (!installedWorkspaceStateDigest || !/^[a-f0-9]{64}$/.test(installedWorkspaceStateDigest)) {
    return undefined;
  }
  if (tree.status !== "known" || !hasValidReuseIdentity(tree, environment, executionContext)) return undefined;
  if (
    !verifiedCommand ||
    !verifiedCommand.eligible ||
    !verifiedCommand.canonicalExecutable ||
    !verifiedCommand.contractDigest ||
    !/^[a-f0-9]{64}$/.test(verifiedCommand.contractDigest)
  ) {
    return undefined;
  }
  return createHash("sha256").update(
    JSON.stringify([
      "cross-worktree-v3",
      tree.treeId,
      repoRelativeCwd,
      installedWorkspaceStateDigest,
      verifiedCommand.contractDigest,
      verifiedCommand.canonicalExecutable,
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
