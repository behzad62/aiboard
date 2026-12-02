import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";

import { FINAL_VERIFICATION_CATEGORIES, VALIDATION_TIERS, type FinalVerificationDetectedSignal, type FinalVerificationPlanPrefill } from "./final-verification-contracts.js";
import { PROJECT_VALIDATION_CONFIG_PATH, ProjectValidationConfigError, parseProjectValidationConfig, parseProjectValidationConfigText, parseValidationBudgetMs, type ProjectValidationConfig, type ProjectValidationTierCommand, type ProjectValidationTiers } from "./project-validation-config.js";
import { detectLanguageFamilies, languageReportDescriptors, listLanguageInventoryFiles } from "./language-execution-profile.js";
import { assertFinalVerificationBrowserPolicy } from "./final-verification-browser-policy.js";
import type {
  FinalVerificationBrowserInput,
  FinalVerificationCommand,
  FinalVerificationRuntimeSmokeInput,
} from "./final-verification-runtime.js";
import { unavailableGitRunner, type GitCommandOptions } from "./git-command.js";
import type { GitRunner } from "./git-repository.js";
import {
  FinalVerificationPortAuthority,
  type FinalVerificationPortLease,
} from "./final-verification-port-authority.js";
import {
  assertProjectVerificationChecks,
  assertVerificationPlanResolution,
  cloneProjectCheck,
  cloneVerificationPlanResolution,
  detectedVerificationSuggestions,
  projectVerificationSuggestions,
  type ProjectVerificationCheck,
  resolveVerificationPlanV2,
  verificationPlanNeedsPort,
  type VerificationPlanPrefillV2,
  type VerificationPlanResolution,
  type VerificationPlanV2,
  type VerificationSuggestion,
} from "./verification-plan-v2.js";

export type FinalVerificationPackageManager = "npm" | "pnpm" | "yarn";

export interface FinalVerificationDependencyProvisioning {
  manager: FinalVerificationPackageManager;
  lockfile: string;
  command: FinalVerificationCommand;
}

export interface FinalVerificationReportDescriptor {
  /** Exact label of the `commands.tests` entry this report belongs to. */
  commandLabel: string;
  /** Wired test runner identity; must match the report plan at runtime. */
  runner: "pytest" | "dotnet test" | "ctest" | "maven test";
  format: "junit" | "trx";
}

export interface FinalVerificationExecutionProfile {
  version: 1;
  targetRevision: string;
  inspectedPaths: string[];
  detectedSignals: FinalVerificationDetectedSignal[];
  commands: {
    build?: FinalVerificationCommand[];
    tests?: FinalVerificationCommand[];
  };
  /**
   * V3 (AR-R26): trusted report descriptors for detected non-package.json
   * tests commands. Additive: absent on older profiles, preserved by
   * clone/validator/digest/archive, consumed by the runtime.
   */
  reports?: FinalVerificationReportDescriptor[];
  /** V3: true when the bounded file walk hit a cap or error, so marker absence proves nothing. Consumers fail closed. */
  inventoryIncomplete?: boolean;
  provisioning?: FinalVerificationDependencyProvisioning;
  portLease?: FinalVerificationPortLease;
  runtimeSmoke?: FinalVerificationRuntimeSmokeInput;
  browser?: FinalVerificationBrowserInput;
  tiers?: ProjectValidationTiers;
  validationBudgetMs?: number;
  /**
   * VF4: the checks a version-2 aiboard-validation.json declares, with the line of each id.
   * When present they are the v2 plan's suggestions (origin project); absent on older profiles.
   */
  projectChecks?: ProjectVerificationCheck[];
  /**
   * VF3: on a v2 run, the Architect's plan resolved into the exact commands the Runner launches,
   * with the suggestions it was offered. Absent on v1 runs.
   */
  verification?: VerificationPlanResolution;
}

interface FinalVerificationProfileArchive {
  version: 1;
  kind: "final-verification-execution-profile";
  runId: string;
  targetRevision: string;
  digest: string;
  profile: FinalVerificationExecutionProfile;
}

/** Runner-owned durable authority for exact-revision execution profiles. */
/**
 * A runtime smoke the Architect names for a program the runner cannot detect: it detects a server
 * only from a vite preview or next start script, so a CLI-launched service (the tunnel relay's
 * `serve --port`) could never be smoke-tested. The runner leases the port, substitutes it for
 * {port} in args, and probes http://127.0.0.1:<port><readinessPath> for HTTP 200.
 */
export interface ArchitectRuntimeSmokeRequest {
  label: string;
  executable: string;
  args: string[];
  readinessPath: string;
  timeoutMs?: number;
  /** The user's workflow against the live program, in order; {port} is substituted as in args. */
  steps?: Array<{ label: string; executable: string; args: string[]; timeoutMs?: number }>;
}

export const ARCHITECT_RUNTIME_SMOKE_PORT = "{port}";
const ARCHITECT_RUNTIME_SMOKE_MAX_TIMEOUT_MS = 300_000;
const ARCHITECT_RUNTIME_SMOKE_MAX_STEPS = 8;

/** Issues with a requested Architect runtime smoke; empty when it is usable. */
export function architectRuntimeSmokeIssues(request: ArchitectRuntimeSmokeRequest): string[] {
  const issues: string[] = [];
  if (!request.label.trim()) issues.push("runtimeSmoke.label must name the program.");
  if (!request.executable.trim() || request.executable.includes("\0")) issues.push("runtimeSmoke.executable must be a program name such as node.");
  if (request.args.some((arg) => arg.includes("\0"))) issues.push("runtimeSmoke.args must not contain NUL characters.");
  if (!request.args.some((arg) => arg.includes(ARCHITECT_RUNTIME_SMOKE_PORT))) {
    issues.push(`runtimeSmoke.args must pass the runner-leased port as ${ARCHITECT_RUNTIME_SMOKE_PORT} (for example "--port", "${ARCHITECT_RUNTIME_SMOKE_PORT}"); the runner owns the port.`);
  }
  if (!/^\/[^\s?#]*(?:\?[^\s#]*)?$/.test(request.readinessPath)) issues.push("runtimeSmoke.readinessPath must be a path such as /healthz.");
  if (request.timeoutMs !== undefined && (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1_000 || request.timeoutMs > ARCHITECT_RUNTIME_SMOKE_MAX_TIMEOUT_MS)) {
    issues.push(`runtimeSmoke.timeoutMs must be an integer from 1000 to ${ARCHITECT_RUNTIME_SMOKE_MAX_TIMEOUT_MS}.`);
  }
  if ((request.steps?.length ?? 0) > ARCHITECT_RUNTIME_SMOKE_MAX_STEPS) {
    issues.push(`runtimeSmoke.steps allows at most ${ARCHITECT_RUNTIME_SMOKE_MAX_STEPS} steps; drive a longer workflow from one smoke script.`);
  }
  for (const [index, step] of (request.steps ?? []).entries()) {
    if (!step.label.trim()) issues.push(`runtimeSmoke.steps[${index}].label must name the step.`);
    if (!step.executable.trim() || step.executable.includes("\0")) issues.push(`runtimeSmoke.steps[${index}].executable must be a program name such as node.`);
    if (step.args.some((arg) => arg.includes("\0"))) issues.push(`runtimeSmoke.steps[${index}].args must not contain NUL characters.`);
    if (step.timeoutMs !== undefined && (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs < 1_000 || step.timeoutMs > ARCHITECT_RUNTIME_SMOKE_MAX_TIMEOUT_MS)) {
      issues.push(`runtimeSmoke.steps[${index}].timeoutMs must be an integer from 1000 to ${ARCHITECT_RUNTIME_SMOKE_MAX_TIMEOUT_MS}.`);
    }
  }
  return issues;
}

/** The exact runner-owned smoke spec for a validated request and leased port. */
export function architectRuntimeSmokeSpec(request: ArchitectRuntimeSmokeRequest, port: number): FinalVerificationRuntimeSmokeInput {
  const timeoutMs = request.timeoutMs ?? 120_000;
  // node is the runner's own executable, so the smoke runs on the runtime the evidence identifies.
  const executable = (name: string) => name === "node" ? process.execPath : name;
  const args = (values: string[]) => values.map((arg) => arg.replaceAll(ARCHITECT_RUNTIME_SMOKE_PORT, String(port)));
  return {
    label: request.label.trim(),
    executable: executable(request.executable),
    args: args(request.args),
    endpoint: `http://127.0.0.1:${port}${request.readinessPath}`,
    timeoutMs,
    readiness: { timeoutMs, pollIntervalMs: 100, expectedStatus: 200 },
    ...(request.steps?.length ? {
      steps: request.steps.map((step) => ({
        label: step.label.trim(),
        executable: executable(step.executable),
        args: args(step.args),
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      })),
    } : {}),
  };
}

export class FinalVerificationProfileAuthority {
  private readonly stateDirectory: string;

  constructor(private readonly options: {
    stateDirectory: string;
    runId: string;
    portAuthority?: FinalVerificationPortAuthority;
    ambientEnvironment?: Readonly<Record<string, string | undefined>>;
  }) {
    this.stateDirectory = resolve(options.stateDirectory);
    if (!options.runId.trim()) throw new Error("Final verification profile authority requires a runId.");
  }

  async inspectAndPersist(input: {
    repositoryRoot: string;
    targetRevision: string;
    execute?: GitRunner;
  }): Promise<FinalVerificationExecutionProfile> {
    let newlyCreatedLease: FinalVerificationPortLease | undefined;
    try {
      const inspected = await inspectFinalVerificationExecutionProfile({
        ...input,
        ambientEnvironment: this.options.ambientEnvironment ?? {},
        ...(this.options.portAuthority ? {
          reservePort: async () => {
            const reservation = await this.options.portAuthority!.reserveDetailed(
              this.options.runId,
              input.targetRevision,
            );
            if (reservation.created) newlyCreatedLease = reservation.lease;
            return reservation.lease;
          },
        } : {}),
      });
      return await this.persistInspected(inspected);
    } catch (error) {
      if (newlyCreatedLease && this.options.portAuthority) {
        await this.options.portAuthority.release(
          newlyCreatedLease,
          this.options.runId,
          input.targetRevision,
        ).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * The inspected profile plus an Architect-named runtime smoke, on a runner-leased port, archived
   * like any inspected profile so the generation event validates against it.
   */
  async withArchitectRuntimeSmoke(
    profile: FinalVerificationExecutionProfile,
    request: ArchitectRuntimeSmokeRequest,
  ): Promise<FinalVerificationExecutionProfile> {
    const issues = architectRuntimeSmokeIssues(request);
    if (issues.length > 0) throw new Error(issues.join(" "));
    if (profile.runtimeSmoke) throw new Error(`The runner already runs runtime_smoke as ${profile.runtimeSmoke.label}; omit runtimeSmoke.`);
    if (!this.options.portAuthority) throw new Error("Runtime smoke needs the runner-owned port authority.");
    let created: FinalVerificationPortLease | undefined;
    try {
      const reservation = profile.portLease
        ? { lease: profile.portLease, created: false }
        : await this.options.portAuthority.reserveDetailed(this.options.runId, profile.targetRevision);
      if (reservation.created) created = reservation.lease;
      const smoke = architectRuntimeSmokeSpec(request, reservation.lease.port);
      return await this.persistInspected({
        ...cloneFinalVerificationExecutionProfile(profile),
        detectedSignals: [
          ...profile.detectedSignals.map((signal) => ({ ...signal })),
          { category: "runtime_smoke", source: "plan_final_verification runtimeSmoke", detail: [request.executable, ...smoke.args].join(" ") },
        ],
        portLease: reservation.lease,
        runtimeSmoke: smoke,
      });
    } catch (error) {
      if (created) await this.options.portAuthority.release(created, this.options.runId, profile.targetRevision).catch(() => undefined);
      throw error;
    }
  }

  /**
   * VF3: the inspected profile plus the Architect's v2 plan resolved into the exact commands the
   * Runner launches, on a runner-leased port when a check needs one, archived like any inspected
   * profile so the generation event validates against it.
   */
  async withVerificationPlan(
    profile: FinalVerificationExecutionProfile,
    plan: VerificationPlanV2,
  ): Promise<FinalVerificationExecutionProfile> {
    if (profile.verification) throw new Error("The execution profile already carries a resolved verification plan.");
    const suggestions = verificationSuggestionsForProfile(profile);
    let created: FinalVerificationPortLease | undefined;
    try {
      let lease = profile.portLease;
      if (!lease && verificationPlanNeedsPort(plan, suggestions)) {
        if (!this.options.portAuthority) throw new Error("A check that needs a port needs the runner-owned port authority.");
        const reservation = await this.options.portAuthority.reserveDetailed(this.options.runId, profile.targetRevision);
        if (reservation.created) created = reservation.lease;
        lease = reservation.lease;
      }
      return await this.persistInspected(withResolvedVerificationPlan(profile, plan, suggestions, lease));
    } catch (error) {
      if (created) await this.options.portAuthority!.release(created, this.options.runId, profile.targetRevision).catch(() => undefined);
      throw error;
    }
  }

  private async persistInspected(
    profile: FinalVerificationExecutionProfile,
  ): Promise<FinalVerificationExecutionProfile> {
    const durable = cloneFinalVerificationExecutionProfile(profile);
    const digest = finalVerificationProfileDigest(this.options.runId, durable);
    const path = this.archivePath(digest);
    const archive: FinalVerificationProfileArchive = {
      version: 1,
      kind: "final-verification-execution-profile",
      runId: this.options.runId,
      targetRevision: durable.targetRevision,
      digest,
      profile: durable,
    };
    try {
      this.validate(durable, durable.targetRevision);
      return durable;
    } catch (error) {
      if (!isMissingArchiveError(error)) throw error;
    }
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(archive, null, 2)}\n`, "utf8");
    try { await rename(temporary, path); }
    catch (error) {
      if (!fileExists(path)) throw error;
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    this.validate(durable, durable.targetRevision);
    return durable;
  }

  validate(profile: unknown, targetRevision: string): void {
    assertFinalVerificationExecutionProfile(profile, targetRevision);
    const durable = cloneFinalVerificationExecutionProfile(profile);
    if (this.options.portAuthority) {
      if ((durable.runtimeSmoke || durable.browser?.server || durable.verification?.checks.some((check) => check.endpoint !== undefined)) && !durable.portLease) {
        throw new Error("Runner-owned final verification port lease is required for a local application server.");
      }
      if (durable.portLease) {
        this.options.portAuthority.validateDurable(
          durable.portLease,
          this.options.runId,
          targetRevision,
        );
      }
    }
    const digest = finalVerificationProfileDigest(this.options.runId, durable);
    const path = this.archivePath(digest);
    let archive: unknown;
    try { archive = JSON.parse(readFileSync(path, "utf8")) as unknown; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Runner-owned final verification execution profile archive is missing.", { cause: error });
      }
      throw new Error("Runner-owned final verification execution profile archive is invalid.", { cause: error });
    }
    if (!archive || typeof archive !== "object" || Array.isArray(archive)) {
      throw new Error("Runner-owned final verification execution profile archive is malformed.");
    }
    const value = archive as Partial<FinalVerificationProfileArchive>;
    if (
      value.version !== 1 || value.kind !== "final-verification-execution-profile" ||
      value.runId !== this.options.runId || value.targetRevision !== targetRevision ||
      value.digest !== digest || stableJson(value.profile) !== stableJson(durable)
    ) {
      throw new Error("Runner-owned final verification execution profile archive conflicts with the scheduler event.");
    }
  }

  private archivePath(digest: string): string {
    return join(
      this.stateDirectory,
      "builds",
      safeSegment(this.options.runId),
      "audit",
      "final-verification-profiles",
      `${digest}.json`,
    );
  }
}

/**
 * VF3/VF4: the suggested checks for a v2 plan. A project that declares checks in
 * aiboard-validation.json (version 2) gets exactly those, origin `project`, `mandatory` from the
 * file. Otherwise detection is the fallback: tests come from the project's release tier when it
 * declares one (as the v1 tests category ran it), otherwise from the detected test commands; a
 * detected Vite or Next server becomes a start check. Declared and detected checks are never
 * mixed, so a project that declares its checks is not handed guesses beside them.
 */
export function verificationSuggestionsForProfile(profile: FinalVerificationExecutionProfile): VerificationSuggestion[] {
  if (profile.projectChecks?.length) return projectVerificationSuggestions(profile.projectChecks);
  const releaseTier = profile.tiers?.release;
  return detectedVerificationSuggestions({
    ...(profile.commands.build?.length ? { build: profile.commands.build } : {}),
    ...(releaseTier?.length
      ? { tests: projectTierCommandsToRuntimeCommands(releaseTier) }
      : profile.commands.tests?.length ? { tests: profile.commands.tests } : {}),
    ...(profile.runtimeSmoke ? { server: profile.runtimeSmoke } : {}),
    ...(profile.portLease ? { port: profile.portLease.port } : {}),
  });
}

/** VF3: the profile with the v2 plan resolved against its suggestions and port lease. */
export function withResolvedVerificationPlan(
  profile: FinalVerificationExecutionProfile,
  plan: VerificationPlanV2,
  suggestions: readonly VerificationSuggestion[] = verificationSuggestionsForProfile(profile),
  lease: FinalVerificationPortLease | undefined = profile.portLease,
): FinalVerificationExecutionProfile {
  const checks = resolveVerificationPlanV2({
    plan,
    suggestions,
    ...(lease ? { port: lease.port } : {}),
    // node is the runner's own executable, so the check runs on the runtime the evidence identifies.
    nodeExecutable: process.execPath,
  });
  return cloneFinalVerificationExecutionProfile({
    ...profile,
    ...(lease ? { portLease: lease } : {}),
    verification: { version: 2, suggestions: suggestions.map((suggestion) => suggestion.check), checks },
  });
}

/** VF3: the runner-owned v2 prefill: the suggested checks, bound to the revision and profile digest. */
export function buildVerificationPlanPrefillV2(runId: string, profile: FinalVerificationExecutionProfile): VerificationPlanPrefillV2 {
  return {
    version: 2,
    targetRevision: profile.targetRevision,
    profileDigest: finalVerificationProfileDigest(runId, profile),
    suggestedChecks: verificationSuggestionsForProfile(profile).map((suggestion) => suggestion.check),
  };
}

/**
 * W3: build the runner-owned plan prefill from the authoritative execution
 * profile. Every detected category is already required; non-detected
 * categories carry no invented rationale or inspection.
 */
export function buildFinalVerificationPlanPrefill(runId: string, profile: FinalVerificationExecutionProfile): FinalVerificationPlanPrefill {
  const digest = finalVerificationProfileDigest(runId, profile);
  const detected = new Set(profile.detectedSignals.map((signal) => signal.category));
  return {
    targetRevision: profile.targetRevision,
    profileDigest: digest,
    required: FINAL_VERIFICATION_CATEGORIES.filter((category) => detected.has(category)),
    undetected: FINAL_VERIFICATION_CATEGORIES.filter((category) => !detected.has(category)),
    detectedSignals: profile.detectedSignals.map((signal) => ({ ...signal })),
  };
}

export function finalVerificationProfileDigest(
  runId: string,
  profile: FinalVerificationExecutionProfile,
): string {
  assertFinalVerificationExecutionProfile(profile, profile.targetRevision);
  return createHash("sha256")
    .update(stableJson({ runId, targetRevision: profile.targetRevision, profile }))
    .digest("hex");
}

export async function inspectFinalVerificationExecutionProfile(options: {
  repositoryRoot: string;
  targetRevision: string;
  execute?: GitRunner;
  reservePort?: () => Promise<FinalVerificationPortLease>;
  ambientEnvironment?: Readonly<Record<string, string | undefined>>;
}): Promise<FinalVerificationExecutionProfile> {
  const repositoryRoot = resolve(options.repositoryRoot);
  const execute = options.execute ?? unavailableGitRunner;
  const git = async (args: readonly string[]) => await execute({ cwd: repositoryRoot, args } as GitCommandOptions);
  const [head, status] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD^{commit}"]),
    git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
  ]);
  if (head.stdout.trim() !== options.targetRevision) {
    throw new Error("Final verification inspection root is not at the exact integration revision.");
  }
  if (status.stdout.length > 0) {
    throw new Error("Final verification inspection root must be the clean runner-owned integration state.");
  }

  const packagePath = join(repositoryRoot, "package.json");
  let manifest: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(await readFile(packagePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("package.json must contain an object.");
    }
    manifest = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const scripts = recordOfStrings(manifest?.scripts);
  const dependencies = {
    ...recordOfStrings(manifest?.dependencies),
    ...recordOfStrings(manifest?.devDependencies),
    ...recordOfStrings(manifest?.optionalDependencies),
  };
  const packageExecution = packageExecutionProfile(repositoryRoot, manifest, dependencies, options.ambientEnvironment ?? {});
  const packageManager = packageExecution.invocation;
  const detectedSignals: FinalVerificationDetectedSignal[] = [];
  const commands: FinalVerificationExecutionProfile["commands"] = {};
  if (scripts.build) {
    detectedSignals.push({ category: "build", source: "package.json#scripts.build", detail: scripts.build });
    commands.build = [{ label: "package build", executable: packageManager.executable, args: [...packageManager.args, "run", "build"] }];
  }
  if (scripts.test) {
    detectedSignals.push({ category: "tests", source: "package.json#scripts.test", detail: scripts.test });
    commands.tests = [{ label: "package tests", executable: packageManager.executable, args: [...packageManager.args, "run", "test"] }];
  }

  const projectConfig = await readProjectValidationConfig(repositoryRoot);
  const hasDeclaredChecks = Boolean(projectConfig?.checks?.length);
  const profileInspectedPaths: string[] = manifest
    ? ["package.json", ...(packageExecution.lockfile ? [packageExecution.lockfile] : [])]
    : [];
  const profileReports: FinalVerificationReportDescriptor[] = [];
  let languageInventoryIncomplete = false;
  // V3 (AR-R26) + VF3: non-package.json language detection is the fallback when a project
  // neither claims the category in package.json nor declares its checks in aiboard-validation.json.
  if ((!commands.build || !commands.tests) && !hasDeclaredChecks) {
    const languageInventory = await listLanguageInventoryFiles({
      repositoryRoot,
      readdir: async (path) => (await readdir(path, { withFileTypes: true }))
        .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink() })),
    });
    const contents = new Map<string, string>();
    const unavailableContents: string[] = [];
    for (const file of languageInventory.files) {
      const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
      // V3 F5: the .NET single-result qualification reads the relevant
      // property closure (the test project, automatically imported
      // Directory.Build files, and transitively imported property files),
      // so those contents participate in the same bounded/unreadable rules.
      if (!/\.(?:cs|fs|vb)proj$/.test(base) && base !== "cmakelists.txt" && base !== "pyproject.toml" &&
        base !== "directory.build.props" && base !== "directory.build.targets" && !/\.(?:props|targets)$/.test(base)) continue;
      if (contents.size >= 40) {
        unavailableContents.push(file);
        continue;
      }
      try {
        const text = await readFile(join(repositoryRoot, ...file.split("/")), "utf8");
        if (text.length <= 131072) {
          contents.set(file, text);
        } else {
          unavailableContents.push(file);
        }
      } catch {
        unavailableContents.push(file);
      }
    }
    const detections = detectLanguageFamilies({ files: languageInventory.files, readFile: (path) => contents.get(path), unreadable: unavailableContents });
    languageInventoryIncomplete = languageInventory.incomplete;
    const inspected = new Set<string>();
    for (const detection of detections) {
      if (!commands.build && detection.build) {
        detectedSignals.push({ category: "build", source: detection.source, detail: detection.detail });
        commands.build = detection.build.map((command) => ({ label: command.label, executable: command.executable, args: [...command.args] }));
        inspected.add(detection.source);
      }
      if (!commands.tests && detection.tests) {
        detectedSignals.push({ category: "tests", source: detection.source, detail: detection.detail });
        commands.tests = [{ label: detection.tests.label, executable: detection.tests.executable, args: [...detection.tests.args] }];
        inspected.add(detection.source);
        const projectArg = detection.tests.args[1];
        if (typeof projectArg === "string" && !projectArg.startsWith("-")) inspected.add(projectArg);
        profileReports.push(...languageReportDescriptors([detection]));
      }
    }
    for (const path of [...inspected].sort()) {
      if (!profileInspectedPaths.includes(path)) profileInspectedPaths.push(path);
    }
  }
  // VF4: `next start` refuses a static export, so such an app gets no start check.
  const staticExport = scripts.start && dependencies.next && !(scripts.preview && dependencies.vite)
    ? await nextStaticExport(repositoryRoot)
    : undefined;
  if (staticExport && !profileInspectedPaths.includes(staticExport.path)) profileInspectedPaths.push(staticExport.path);
  const nextStart = !staticExport;
  const serverPortLease = serverSignal(scripts, dependencies, nextStart)
    ? await (options.reservePort?.() ?? reserveUnownedPort(options.targetRevision))
    : undefined;
  const server = serverPortLease
    ? serverProfile(scripts, dependencies, packageManager, serverPortLease.port, nextStart)
    : undefined;
  if (server) {
    detectedSignals.push({ category: "runtime_smoke", source: `package.json#scripts.${server.script}`, detail: scripts[server.script]! });
    detectedSignals.push({ category: "browser", source: "package.json and browser application signals", detail: `Serve the integrated UI with ${server.script}.` });
  }
  if (projectConfig && !profileInspectedPaths.includes(PROJECT_VALIDATION_CONFIG_PATH)) {
    profileInspectedPaths.push(PROJECT_VALIDATION_CONFIG_PATH);
  }
  const profile: FinalVerificationExecutionProfile = {
    version: 1,
    targetRevision: options.targetRevision,
    inspectedPaths: profileInspectedPaths,
    detectedSignals,
    commands,
    ...(profileReports.length > 0 ? { reports: profileReports } : {}),
    ...(languageInventoryIncomplete ? { inventoryIncomplete: true as const } : {}),
    ...(packageExecution.provisioning ? { provisioning: packageExecution.provisioning } : {}),
    ...(serverPortLease ? { portLease: serverPortLease } : {}),
    ...(projectConfig?.tiers ? { tiers: cloneProjectTiers(projectConfig.tiers) } : {}),
    ...(projectConfig?.validationBudgetMs !== undefined ? { validationBudgetMs: projectConfig.validationBudgetMs } : {}),
    ...(projectConfig?.checks?.length ? { projectChecks: projectConfig.checks.map(cloneProjectCheck) } : {}),
    ...(server ? {
      runtimeSmoke: server.smoke,
      browser: {
        label: "integrated application",
        url: server.smoke.endpoint!,
        timeoutMs: 120_000,
        policy: {
          consoleErrors: "fail",
          pageErrors: "fail",
          failedNetworkEvents: "fail",
        },
        server: server.smoke,
      },
    } : {}),
  };
  return cloneFinalVerificationExecutionProfile(profile);
}

export function cloneFinalVerificationExecutionProfile(
  profile: FinalVerificationExecutionProfile,
): FinalVerificationExecutionProfile {
  assertFinalVerificationExecutionProfile(profile, profile.targetRevision);
  return {
    version: 1,
    targetRevision: profile.targetRevision,
    inspectedPaths: [...profile.inspectedPaths],
    detectedSignals: profile.detectedSignals.map((signal) => ({ ...signal })),
    commands: {
      ...(profile.commands.build ? { build: profile.commands.build.map(cloneCommand) } : {}),
      ...(profile.commands.tests ? { tests: profile.commands.tests.map(cloneCommand) } : {}),
    },
    ...(profile.provisioning ? {
      provisioning: {
        ...profile.provisioning,
        command: cloneCommand(profile.provisioning.command),
      },
    } : {}),
    ...(profile.reports ? { reports: profile.reports.map((report) => ({ ...report })) } : {}),
    ...(profile.inventoryIncomplete !== undefined ? { inventoryIncomplete: profile.inventoryIncomplete } : {}),
    ...(profile.portLease ? { portLease: { ...profile.portLease } } : {}),
    ...(profile.runtimeSmoke ? { runtimeSmoke: cloneSmoke(profile.runtimeSmoke) } : {}),
    ...(profile.browser ? { browser: cloneBrowser(profile.browser) } : {}),
    ...(profile.tiers ? { tiers: cloneTiers(profile.tiers) } : {}),
    ...(profile.validationBudgetMs !== undefined ? { validationBudgetMs: profile.validationBudgetMs } : {}),
    ...(profile.projectChecks ? { projectChecks: profile.projectChecks.map(cloneProjectCheck) } : {}),
    ...(profile.verification ? { verification: cloneVerificationPlanResolution(profile.verification) } : {}),
  };
}

export function assertFinalVerificationExecutionProfile(
  value: unknown,
  targetRevision: string,
): asserts value is FinalVerificationExecutionProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Final verification execution profile is required.");
  const profile = value as Partial<FinalVerificationExecutionProfile>;
  if (profile.version !== 1 || profile.targetRevision !== targetRevision) throw new Error("Final verification execution profile is stale or unsupported.");
  if (!Array.isArray(profile.inspectedPaths) || profile.inspectedPaths.some((path) => typeof path !== "string" || !path.trim())) throw new Error("Final verification execution profile inspected paths are invalid.");
  if (!Array.isArray(profile.detectedSignals) || profile.detectedSignals.some((signal) => !validSignal(signal))) throw new Error("Final verification execution profile signals are invalid.");
  if (!profile.commands || typeof profile.commands !== "object" || Array.isArray(profile.commands)) throw new Error("Final verification execution profile commands are invalid.");
  for (const [category, commands] of Object.entries(profile.commands)) {
    if (category !== "build" && category !== "tests") throw new Error(`Unsupported final verification execution command category ${category}.`);
    if (!Array.isArray(commands) || commands.length === 0 || commands.some((command) => !validCommand(command))) throw new Error(`Final verification execution commands for ${category} are invalid.`);
  }
  if (profile.provisioning !== undefined && !validProvisioning(profile.provisioning)) {
    throw new Error("Final verification dependency provisioning profile is invalid.");
  }
  if (profile.reports !== undefined) {
    if (!Array.isArray(profile.reports) || profile.reports.some((report) => !validReportDescriptor(report))) {
      throw new Error("Final verification execution report descriptors are invalid.");
    }
    const labels = new Set((profile.commands.tests ?? []).map((command) => command.label));
    for (const report of profile.reports) {
      if (!labels.has(report.commandLabel)) {
        throw new Error("Final verification execution report descriptor names an unknown tests command.");
      }
    }
  }
  if (profile.inventoryIncomplete !== undefined && profile.inventoryIncomplete !== true) {
    throw new Error("Final verification execution inventory completeness flag is invalid.");
  }
  if (profile.portLease !== undefined && !validPortLease(profile.portLease, targetRevision)) {
    throw new Error("Final verification port lease profile is invalid.");
  }
  if (profile.runtimeSmoke !== undefined && !validSmoke(profile.runtimeSmoke)) throw new Error("Final verification runtime smoke profile is invalid.");
  if (profile.browser !== undefined) {
    if (!validBrowser(profile.browser)) throw new Error("Final verification browser profile is invalid.");
    assertFinalVerificationBrowserPolicy(profile.browser.policy);
  }
  const detected = new Set(profile.detectedSignals.map((signal) => signal.category));
  if (profile.tiers !== undefined && !validTiers(profile.tiers)) {
    throw new Error("Final verification execution tier map is invalid.");
  }
  if (profile.validationBudgetMs !== undefined) {
    try {
      parseValidationBudgetMs(profile.validationBudgetMs);
    } catch {
      throw new Error("Final verification execution validation budget is invalid.");
    }
  }
  if (profile.projectChecks !== undefined) {
    try {
      assertProjectVerificationChecks(profile.projectChecks);
    } catch {
      throw new Error("Final verification execution project checks are invalid.");
    }
  }
  if (profile.verification !== undefined) {
    assertVerificationPlanResolution(profile.verification, profile.portLease?.port);
  }
  if (detected.has("build") !== Boolean(profile.commands.build?.length)) throw new Error("Build signal and exact commands disagree.");
  if (detected.has("tests") !== Boolean(profile.commands.tests?.length)) throw new Error("Test signal and exact commands disagree.");
  if (detected.has("runtime_smoke") !== Boolean(profile.runtimeSmoke)) throw new Error("Runtime signal and exact smoke spec disagree.");
  if (detected.has("browser") !== Boolean(profile.browser)) throw new Error("Browser signal and exact browser spec disagree.");
  if (profile.portLease) {
    const smokeUrl = profile.runtimeSmoke?.endpoint ? new URL(profile.runtimeSmoke.endpoint) : undefined;
    const browserUrl = profile.browser?.server ? new URL(profile.browser.url) : undefined;
    if ((smokeUrl && (smokeUrl.hostname !== "127.0.0.1" || Number(smokeUrl.port) !== profile.portLease.port)) ||
      (browserUrl && (browserUrl.hostname !== "127.0.0.1" || Number(browserUrl.port) !== profile.portLease.port))) {
      throw new Error("Runtime/browser endpoints disagree with the owned port lease.");
    }
    if ((profile.runtimeSmoke && !profile.runtimeSmoke.args.includes(String(profile.portLease.port))) ||
      (profile.browser?.server && !profile.browser.server.args.includes(String(profile.portLease.port)))) {
      throw new Error("Runtime/browser argv disagree with the owned port lease.");
    }
  }
}

function environmentValue(environment: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const matches = Object.entries(environment).filter(([key, value]) => key.toLowerCase() === name.toLowerCase() && typeof value === "string").map(([, value]) => value!);
  return new Set(matches).size === 1 ? matches[0] : undefined;
}

function npmInvocation(environment: Readonly<Record<string, string | undefined>>): { executable: string; args: string[] } {
  const npmCli = environmentValue(environment, "npm_execpath")?.trim();
  if (npmCli && /(?:npm|npx)-cli\.js$/i.test(npmCli)) {
    if (!existsSync(resolve(npmCli))) throw new Error("Declared npm package manager is unavailable to Runner V2.");
    return { executable: process.execPath, args: [resolve(npmCli)] };
  }
  const bundled = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const posixInstalled = join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const resolved = existsSync(bundled) ? bundled : existsSync(posixInstalled) ? posixInstalled : undefined;
  if (!resolved) throw new Error("Declared npm package manager is unavailable to Runner V2.");
  return {
    executable: process.execPath,
    args: [resolved],
  };
}

function packageManagerInvocation(
  manager: FinalVerificationPackageManager,
  environment: Readonly<Record<string, string | undefined>>,
): {
  executable: string;
  args: string[];
} {
  if (manager === "npm") return npmInvocation(environment);
  const activeCli = environmentValue(environment, "npm_execpath")?.trim();
  if (activeCli) {
    const activeName = basename(activeCli).toLowerCase();
    if (activeName === manager || activeName === `${manager}.js` || activeName === `${manager}.cjs`) {
      if (!existsSync(resolve(activeCli))) {
        throw new Error(`Declared ${manager} package manager is unavailable to Runner V2.`);
      }
      return { executable: process.execPath, args: [resolve(activeCli)] };
    }
  }
  const corepackCli = join(dirname(process.execPath), "node_modules", "corepack", "dist", `${manager}.js`);
  if (!existsSync(corepackCli)) {
    throw new Error(`Declared ${manager} package manager is unavailable to Runner V2.`);
  }
  return { executable: process.execPath, args: [corepackCli] };
}

function packageExecutionProfile(
  repositoryRoot: string,
  manifest: Record<string, unknown> | undefined,
  dependencies: Record<string, string>,
  environment: Readonly<Record<string, string | undefined>>,
): {
  invocation: { executable: string; args: string[] };
  lockfile?: string;
  provisioning?: FinalVerificationDependencyProvisioning;
} {
  const declared = declaredPackageManager(manifest?.packageManager);
  const locks = [
    ["npm-shrinkwrap.json", "npm"],
    ["package-lock.json", "npm"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
  ] as const;
  const present = locks.filter(([name]) => existsSync(join(repositoryRoot, name)));
  const managers = new Set(present.map(([, manager]) => manager));
  if (managers.size > 1) {
    throw new Error("Final verification found conflicting package-manager lockfiles.");
  }
  const lockedManager = present[0]?.[1];
  if (declared && lockedManager && declared.name !== lockedManager) {
    throw new Error("packageManager and lockfile disagree; final verification refuses to guess.");
  }
  const manager = declared?.name ?? lockedManager ?? "npm";
  const invocation = packageManagerInvocation(manager, environment);
  if (Object.keys(dependencies).length === 0 && present.length === 0) return { invocation };
  const lockfile = preferredLockfile(present, manager);
  if (!lockfile) {
    throw new Error("Dependency provisioning requires one matching lockfile at the exact integration revision.");
  }
  const installArgs = manager === "npm"
    ? ["ci", "--no-audit", "--no-fund"]
    : manager === "pnpm"
      ? ["install", "--frozen-lockfile"]
      : declared && declared.major >= 2
        ? ["install", "--immutable"]
        : ["install", "--frozen-lockfile"];
  return {
    invocation,
    lockfile,
    provisioning: {
      manager,
      lockfile,
      command: {
        label: `${manager} dependency provisioning`,
        executable: invocation.executable,
        args: [...invocation.args, ...installArgs],
        timeoutMs: 600_000,
      },
    },
  };
}

function declaredPackageManager(value: unknown): {
  name: FinalVerificationPackageManager;
  major: number;
} | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("packageManager must be a supported name and version.");
  const match = /^(npm|pnpm|yarn)@(\d+)(?:\.|$)/.exec(value.trim());
  if (!match) throw new Error(`Unsupported or malformed packageManager ${JSON.stringify(value)}.`);
  return { name: match[1] as FinalVerificationPackageManager, major: Number(match[2]) };
}

function preferredLockfile(
  present: readonly (readonly [string, FinalVerificationPackageManager])[],
  manager: FinalVerificationPackageManager,
): string | undefined {
  const names = present.filter(([, candidate]) => candidate === manager).map(([name]) => name);
  if (manager === "npm" && names.includes("npm-shrinkwrap.json")) return "npm-shrinkwrap.json";
  return names[0];
}

async function reserveUnownedPort(targetRevision: string): Promise<FinalVerificationPortLease> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolveListen);
  });
  const address = server.address();
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  if (!address || typeof address === "string") throw new Error("Could not allocate a final verification port.");
  return {
    version: 1,
    runId: `standalone-${createHash("sha256").update(targetRevision).digest("hex").slice(0, 16)}`,
    targetRevision,
    port: address.port,
    leaseId: randomUUID(),
  };
}

function serverProfile(
  scripts: Record<string, string>,
  dependencies: Record<string, string>,
  packageManager: { executable: string; args: string[] },
  port: number,
  nextStart: boolean,
): { script: string; smoke: FinalVerificationRuntimeSmokeInput } | undefined {
  const endpoint = `http://127.0.0.1:${port}/`;
  if (scripts.preview && dependencies.vite) {
    return {
      script: "preview",
      smoke: {
        label: "package preview",
        executable: packageManager.executable,
        args: [...packageManager.args, "run", "preview", "--", "--host", "127.0.0.1", "--port", String(port)],
        endpoint,
        timeoutMs: 120_000,
        readiness: { timeoutMs: 120_000, pollIntervalMs: 100, expectedStatus: 200 },
      },
    };
  }
  if (scripts.start && dependencies.next && nextStart) {
    return {
      script: "start",
      smoke: {
        label: "package start",
        executable: packageManager.executable,
        args: [...packageManager.args, "run", "start", "--", "--hostname", "127.0.0.1", "--port", String(port)],
        endpoint,
        timeoutMs: 120_000,
        readiness: { timeoutMs: 120_000, pollIntervalMs: 100, expectedStatus: 200 },
      },
    };
  }
  return undefined;
}

function serverSignal(scripts: Record<string, string>, dependencies: Record<string, string>, nextStart: boolean): boolean {
  return Boolean((scripts.preview && dependencies.vite) || (scripts.start && dependencies.next && nextStart));
}

/**
 * The project's aiboard-validation.json, or undefined when there is none. Only a path that does
 * not exist at all is "no config". One that exists but cannot be read (a folder, no permission, a
 * link to a missing file) fails closed like a malformed file: reading it as absent would silently
 * drop the checks it makes mandatory.
 */
export async function readProjectValidationConfig(repositoryRoot: string): Promise<ProjectValidationConfig | undefined> {
  const path = join(repositoryRoot, PROJECT_VALIDATION_CONFIG_PATH);
  let regularFile = false;
  try {
    regularFile = (await lstat(path)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new ProjectValidationConfigError(`Project validation config ${PROJECT_VALIDATION_CONFIG_PATH} could not be inspected: ${unreadableReason(error)}.`, { cause: error, retryable: readFailureRetryable(error) });
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ProjectValidationConfigError(`Project validation config ${PROJECT_VALIDATION_CONFIG_PATH} is present but unreadable: ${unreadableReason(error)}.`, { cause: error, retryable: regularFile && readFailureRetryable(error) });
  }
  return parseProjectValidationConfigText(text);
}

/**
 * VF4b review fix: whether a fresh checkout of the same revision may read the file. A folder, a
 * dangling link or a link loop in its place is what the revision holds; a permission or I/O error
 * in the Runner's own checkout is not. A read through a link is retryable never: whether it can be
 * read depends on what the link names, which the revision holds (the read passes it only when
 * lstat saw a regular file).
 */
function readFailureRetryable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return !(code === "ENOENT" || code === "EISDIR" || code === "ELOOP" || code === "ENOTDIR");
}

function unreadableReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "it is a link to a file that does not exist";
  if (code === "EISDIR") return "it is a folder, not a file";
  if (code === "EACCES" || code === "EPERM") return "the Runner has no permission to read it";
  return code ?? (error instanceof Error ? error.message : String(error));
}

/** The Next.js config files `next` reads, in its own order. */
const NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts", "next.config.cjs"];

/**
 * VF4: a Next app built as a static export (`output: "export"`) cannot be served by `next start`,
 * which Next refuses for it, so it gets no start suggestion. Read from the config text, never run.
 */
async function nextStaticExport(repositoryRoot: string): Promise<{ path: string } | undefined> {
  for (const name of NEXT_CONFIG_FILES) {
    let text: string;
    try {
      text = await readFile(join(repositoryRoot, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    return isNextStaticExportConfig(text) ? { path: name } : undefined;
  }
  return undefined;
}

/**
 * VF4: the config sets `output: "export"` (or `"output": "export"`) outside a comment. A form that
 * cannot be read from the text, such as `output: isExport ? "export" : undefined`, is not a
 * static export: the `next start` suggestion stays, and the Architect can skip it with a reason.
 */
export function isNextStaticExportConfig(text: string): boolean {
  return /(?:^|[^\w$.])(["'`]?)output\1\s*:\s*(["'`])export\2(?=\s*[,}\n\r]|\s*$)/.test(withoutJsComments(text));
}

/** The text with `//` and `/* *\/` comments removed; quoted strings are kept as they are. */
function withoutJsComments(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\"" || char === "'" || char === "`") {
      const end = closingQuote(text, index, char);
      out += text.slice(index, end + 1);
      index = end;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 1;
      out += " ";
    } else {
      out += char;
    }
  }
  return out;
}

function closingQuote(text: string, start: number, quote: string): number {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") { index += 1; continue; }
    if (text[index] === quote) return index;
  }
  return text.length - 1;
}
function cloneProjectTiers(tiers: import("./project-validation-config.js").ProjectValidationTiers): ProjectValidationTiers {
  const clone: ProjectValidationTiers = {};
  for (const tier of VALIDATION_TIERS) {
    const commands = tiers[tier];
    if (commands) clone[tier] = commands.map((command) => ({
      label: command.label,
      executable: command.executable,
      args: [...command.args],
      ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
      ...(command.environment ? { environment: { ...command.environment } } : {}),
    }));
  }
  return clone;
}
function recordOfStrings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}
function validSignal(value: unknown): value is FinalVerificationDetectedSignal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const signal = value as Record<string, unknown>;
  return (signal.category === "build" || signal.category === "tests" || signal.category === "runtime_smoke" || signal.category === "browser") &&
    (signal.source === undefined || (typeof signal.source === "string" && signal.source.trim().length > 0)) &&
    (signal.detail === undefined || (typeof signal.detail === "string" && signal.detail.trim().length > 0));
}
function validTiers(value: unknown): value is ProjectValidationTiers {
  try {
    const parsed = parseProjectValidationConfig({ version: 1, tiers: value });
    return parsed.tiers !== undefined && Object.keys(parsed.tiers).length > 0;
  } catch {
    return false;
  }
}

/**
 * IV-3 (F1): convert strict config tier commands to runtime commands.
 * Config env values are strings only (no removals); the spread preserves
 * that without inventing `undefined` removal semantics.
 */
export function projectTierCommandsToRuntimeCommands(
  commands: readonly ProjectValidationTierCommand[],
): FinalVerificationCommand[] {
  return commands.map((command) => ({
    label: command.label,
    executable: command.executable,
    args: [...command.args],
    ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
    ...(command.environment ? { environment: { ...command.environment } } : {}),
  }));
}
function validCommand(value: unknown): value is FinalVerificationCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return typeof command.label === "string" && command.label.trim().length > 0 &&
    typeof command.executable === "string" && command.executable.trim().length > 0 &&
    Array.isArray(command.args) && command.args.every((arg) => typeof arg === "string") &&
    (command.timeoutMs === undefined || (Number.isSafeInteger(command.timeoutMs) && (command.timeoutMs as number) > 0)) &&
    validCommandEnvironment(command.environment);
}
/** T6a: an optional map of environment names to strings, or `undefined` for a removal. */
function validCommandEnvironment(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([name, entry]) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && (entry === undefined || typeof entry === "string"));
}
function validSmoke(value: unknown): value is FinalVerificationRuntimeSmokeInput {
  if (!validCommand(value)) return false;
  const smoke = value as unknown as Record<string, unknown>;
  if (!smoke.readiness || typeof smoke.readiness !== "object" || Array.isArray(smoke.readiness)) return false;
  if (typeof (smoke.readiness as Record<string, unknown>).healthCheck === "function" ||
    typeof smoke.releasePort === "function") return false;
  if (typeof smoke.endpoint !== "string") return false;
  if (smoke.steps !== undefined && (!Array.isArray(smoke.steps) || !smoke.steps.every(validCommand))) return false;
  try { const url = new URL(smoke.endpoint); return url.protocol === "http:" || url.protocol === "https:"; }
  catch { return false; }
}
function validBrowser(value: unknown): value is FinalVerificationBrowserInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const browser = value as Record<string, unknown>;
  if (typeof browser.label !== "string" || !browser.label.trim() || typeof browser.url !== "string") return false;
  try { const url = new URL(browser.url); if (url.protocol !== "http:" && url.protocol !== "https:") return false; }
  catch { return false; }
  return browser.policy !== undefined &&
    (browser.server === undefined || validSmoke(browser.server));
}
function validReportDescriptor(value: unknown): value is FinalVerificationReportDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Record<string, unknown>;
  return typeof report.commandLabel === "string" && report.commandLabel.trim().length > 0 &&
    ((report.runner === "pytest" && report.format === "junit") ||
      (report.runner === "dotnet test" && report.format === "trx") ||
      (report.runner === "ctest" && report.format === "junit") ||
      (report.runner === "maven test" && report.format === "junit"));
}
function validProvisioning(value: unknown): value is FinalVerificationDependencyProvisioning {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const provisioning = value as Record<string, unknown>;
  return (provisioning.manager === "npm" || provisioning.manager === "pnpm" || provisioning.manager === "yarn") &&
    typeof provisioning.lockfile === "string" && Boolean(provisioning.lockfile.trim()) &&
    validCommand(provisioning.command);
}
function validPortLease(value: unknown, targetRevision: string): value is FinalVerificationPortLease {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const lease = value as Record<string, unknown>;
  return lease.version === 1 && typeof lease.runId === "string" && Boolean(lease.runId.trim()) &&
    lease.targetRevision === targetRevision && Number.isSafeInteger(lease.port) &&
    (lease.port as number) >= 1_024 && (lease.port as number) <= 65_535 &&
    typeof lease.leaseId === "string" && Boolean(lease.leaseId.trim());
}
function cloneTiers(tiers: ProjectValidationTiers): ProjectValidationTiers {
  const clone: ProjectValidationTiers = {};
  for (const tier of VALIDATION_TIERS) {
    const commands = tiers[tier];
    if (commands) {
      clone[tier] = commands.map((command) => ({
        label: command.label,
        executable: command.executable,
        args: [...command.args],
        ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
        ...(command.environment ? { environment: { ...command.environment } } : {}),
      }));
    }
  }
  return clone;
}
function cloneCommand(command: FinalVerificationCommand): FinalVerificationCommand {
  return { ...command, args: [...command.args], ...(command.environment ? { environment: { ...command.environment } } : {}) };
}
function cloneSmoke(smoke: FinalVerificationRuntimeSmokeInput): FinalVerificationRuntimeSmokeInput {
  return {
    ...smoke,
    args: [...smoke.args],
    readiness: { ...smoke.readiness },
    ...(smoke.steps ? { steps: smoke.steps.map(cloneCommand) } : {}),
  };
}
function cloneBrowser(browser: FinalVerificationBrowserInput): FinalVerificationBrowserInput {
  return {
    ...browser,
    policy: {
      ...browser.policy,
      ...(browser.policy.allowedConsoleErrorPatterns ? { allowedConsoleErrorPatterns: [...browser.policy.allowedConsoleErrorPatterns] } : {}),
      ...(browser.policy.allowedPageErrorPatterns ? { allowedPageErrorPatterns: [...browser.policy.allowedPageErrorPatterns] } : {}),
      ...(browser.policy.allowedNetworkFailurePatterns ? { allowedNetworkFailurePatterns: [...browser.policy.allowedNetworkFailurePatterns] } : {}),
    },
    ...(browser.server ? { server: cloneSmoke(browser.server) } : {}),
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function safeSegment(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function fileExists(path: string): boolean { return existsSync(path); }
/** Splits a shell script on `&&` only; any other separator outside quotes is reported. Twin of delivery-execution.ts (importing back would cycle); iv2-selected-scope.test.ts asserts parity. */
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

// ---------------------------------------------------------------------------
// IV-2 (CD-23/EP16): safe selective test commands
// ---------------------------------------------------------------------------

/**
 * Test-runner families whose argv selects test FILES by appended relative
 * path. `node --test <paths>` and `pytest <paths>` run exactly the named
 * files; every other family Runner V2 understands selects differently
 * (dotnet by project/filter, ctest by `-R` name regex, maven by `-Dtest`
 * class, mocha/jest/vitest through config-shaped argv the runner cannot
 * prove), so only these two families are ever selectable here.
 */
export type SelectableTestRunnerFamily = "node-test" | "pytest";

export interface SelectedTestsCommandInput {
  /** Workspace root holding package.json (package-script shapes are proven against its test script). */
  checkoutPath: string;
  /** The planned FULL tests command (report wiring already applied by the report planner). */
  command: FinalVerificationCommand;
  /** Selected test paths (relative posix paths from computeAffectedTests). */
  selectedTests: readonly string[];
  /** Script-shell rules differ (cmd.exe does not treat `'` as a quote). */
  platform?: NodeJS.Platform;
}

export type SelectedTestsCommandResult =
  | { selectable: true; command: FinalVerificationCommand; runnerFamily: SelectableTestRunnerFamily }
  | { selectable: false; reason: string };

function selectedExecutableName(executable: string): string {
  const normalized = executable.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base.endsWith(".exe") || base.endsWith(".cmd") || base.endsWith(".bat")
    ? base.slice(0, base.lastIndexOf("."))
    : base;
}

function isSafeSelectedTestPath(path: string): boolean {
  if (typeof path !== "string" || path.trim() === "" || path.includes("\0")) return false;
  // The path is forwarded verbatim as argv to node/pytest or through the
  // package script to the runner; a leading `-` would parse as a flag, not
  // a test path. Fail safe to the whole script instead of reinterpreting it.
  if (path.startsWith("-")) return false;
  // Relative only: no posix root, no drive letter, no UNC/backslash root.
  if (/^([A-Za-z]:)?[\\/]/.test(path) || path.startsWith("/")) return false;
  return !path.split(/[\\/]/).includes("..");
}

/**
 * Derive the command that runs exactly `selectedTests` from the planned
 * full tests command. Pure shape proof: the project test script (for
 * package invocations) or the direct command must be a BARE runner
 * invocation with no positional patterns, filters, or extra flags — extra
 * argv could already select tests (appending would broaden, not narrow) or
 * change path resolution (a `cd` chain). Anything unproven returns
 * `selectable: false` and the caller runs the whole test script (fail safe).
 *
 * Report instrumentation is preserved: derivation only appends path argv to
 * the already report-wired command (the node `--test` reporter travels in
 * NODE_OPTIONS, the pytest `--junitxml` flag stays in place), the label is
 * unchanged so the trusted-descriptor gate still applies, and inputs are
 * never mutated. Callers must run the result through the same
 * FinalVerificationRuntime path so evidence identity and reuse apply.
 */
export function deriveSelectedTestsCommand(
  input: SelectedTestsCommandInput,
): SelectedTestsCommandResult {
  if (input.selectedTests.length === 0) {
    return { selectable: false, reason: "No selected tests to execute." };
  }
  for (const test of input.selectedTests) {
    if (!isSafeSelectedTestPath(test)) {
      return { selectable: false, reason: `Selected test ${JSON.stringify(test)} is not a safe workspace-relative path.` };
    }
  }
  const args = input.command.args;
  const runIndex = args.lastIndexOf("run");
  if (runIndex >= 0 && args[runIndex + 1] === "test") {
    // F1: `run test` inside argv never proves a package-manager invocation
    // on its own. Only the profile's own shape — node launching a supported
    // npm/pnpm/yarn CLI — may take the package-script path; every other
    // executable fails safe to the whole script.
    if (selectedExecutableName(input.command.executable) !== "node" || !isSupportedPackageManagerCli(args[0])) {
      return { selectable: false, reason: `The test command ${JSON.stringify(input.command.executable)} is not a supported npm/pnpm/yarn invocation the runner can narrow by file path.` };
    }
    return deriveSelectedPackageCommand(input, runIndex);
  }
  return deriveSelectedDirectCommand(input);
}

/**
 * F1: the CLI entry points `packageManagerInvocation` actually launches
 * (bundled npm-cli.js, an active npm/pnpm/yarn CLI, or a corepack
 * pnpm/yarn entry). Anything else carrying `run test` is unknown and
 * fails safe to the whole script.
 */
function isSupportedPackageManagerCli(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  const normalized = entry.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base === "npm-cli.js" ||
    base === "pnpm" || base === "pnpm.js" || base === "pnpm.cjs" ||
    base === "yarn" || base === "yarn.js" || base === "yarn.cjs";
}

function deriveSelectedPackageCommand(
  input: SelectedTestsCommandInput,
  runIndex: number,
): SelectedTestsCommandResult {
  let manifest: { scripts?: Record<string, unknown> } = {};
  try {
    manifest = JSON.parse(readFileSync(join(input.checkoutPath, "package.json"), "utf8")) as typeof manifest;
  } catch {
    return { selectable: false, reason: "The project has no readable package.json test script." };
  }
  const script = typeof manifest.scripts?.test === "string" ? manifest.scripts.test : "";
  if (!script.trim()) {
    return { selectable: false, reason: "The project has no package test script to narrow." };
  }
  // Same unmodeled-shell rule as the report planner: substitution,
  // escapes, comments, negation, grouping, redirection, and (on Windows)
  // `'` could hide a failing command or change path resolution.
  const platform = input.platform ?? process.platform;
  const unmodeled = /[$`\\#!()<>^%]/.exec(script) ?? (platform === "win32" ? /'/.exec(script) : null);
  if (unmodeled) {
    return { selectable: false, reason: `The test script uses the shell character "${unmodeled[0]}", which the runner cannot model safely.` };
  }
  const split = splitAndChain(script);
  if ("separator" in split) {
    return { selectable: false, reason: `The test script joins commands with "${split.separator}", which can hide a failing command.` };
  }
  // A forwarded path lands at the END of the script string, so only a
  // single-segment script provably delivers it to the test runner (a `cd`
  // or env-changing earlier segment would resolve it elsewhere).
  if (split.segments.length !== 1) {
    return { selectable: false, reason: "Only single-command test scripts are safely selectable." };
  }
  const tokens = split.segments[0]!.split(/\s+/).filter(Boolean);
  const head = tokens[0] === "npx" ? tokens.slice(1) : tokens;
  const family = bareSelectableFamily(head);
  if (!family) {
    return { selectable: false, reason: `The test command "${split.segments[0]}" is not a bare node --test or pytest invocation the runner can narrow by file path.` };
  }
  // npm needs `--` to forward arguments to the script; pnpm and yarn forward directly.
  const managerText = [input.command.executable, ...input.command.args].join(" ").toLowerCase();
  const afterTest = input.command.args.slice(runIndex + 2);
  const needsSeparator = !/pnpm|yarn/.test(managerText) && !afterTest.includes("--");
  return {
    selectable: true,
    command: {
      ...input.command,
      args: [...input.command.args, ...(needsSeparator ? ["--"] : []), ...input.selectedTests],
    },
    runnerFamily: family,
  };
}

/** A bare runner invocation: the verb plus its required test flag, and nothing else. */
function bareSelectableFamily(head: string[]): SelectableTestRunnerFamily | undefined {
  if (head.length === 2 && /^(node(\.exe)?|tsx(\.exe|\.cmd)?)$/i.test(head[0] ?? "") && head[1] === "--test") {
    return "node-test";
  }
  if (head.length === 1 && head[0] === "pytest") return "pytest";
  if (head.length === 3 && (head[0] ?? "").startsWith("python") && head[1] === "-m" && head[2] === "pytest") {
    return "pytest";
  }
  return undefined;
}

function deriveSelectedDirectCommand(
  input: SelectedTestsCommandInput,
): SelectedTestsCommandResult {
  const name = selectedExecutableName(input.command.executable);
  const args = input.command.args;
  if (name === "node" || name === "tsx") {
    if (args.length !== 1 || args[0] !== "--test") {
      return { selectable: false, reason: "Only a bare node --test invocation is safely selectable." };
    }
    return {
      selectable: true,
      command: { ...input.command, args: [...args, ...input.selectedTests] },
      runnerFamily: "node-test",
    };
  }
  if (name === "pytest" || name === "python" || name === "python3" || name === "py") {
    let rest = args;
    if (name !== "pytest") {
      if (!(args[0] === "-m" && args[1] === "pytest")) {
        return { selectable: false, reason: "Only a bare python -m pytest invocation is safely selectable." };
      }
      rest = args.slice(2);
    }
    // Only the runner's own --junitxml report flag may already be present;
    // any other argv (filters, deselects, config, positional patterns) could
    // already select tests, so appending would broaden, not narrow.
    for (let index = 0; index < rest.length; index += 1) {
      const token = rest[index]!;
      if (token === "--junitxml") {
        if (typeof rest[index + 1] !== "string" || rest[index + 1]!.trim() === "") {
          return { selectable: false, reason: "pytest carries an empty --junitxml flag." };
        }
        index += 1;
      } else if (token.startsWith("--junitxml=")) {
        if (token.slice("--junitxml=".length).trim() === "") {
          return { selectable: false, reason: "pytest carries an empty --junitxml flag." };
        }
      } else {
        return { selectable: false, reason: `pytest carries ${JSON.stringify(token)}, which selection cannot prove safe.` };
      }
    }
    return {
      selectable: true,
      command: { ...input.command, args: [...args, ...input.selectedTests] },
      runnerFamily: "pytest",
    };
  }
  if (name === "dotnet") {
    return { selectable: false, reason: "dotnet test selects by project/filter, not by test file path." };
  }
  if (name === "ctest") {
    return { selectable: false, reason: "ctest selects by test-name regex (-R), not by file path; positional args would retarget the build directory." };
  }
  if (name === "mvn") {
    return { selectable: false, reason: "maven test selects by class (-Dtest), not by file path." };
  }
  return { selectable: false, reason: `The test command ${JSON.stringify(input.command.executable)} has no safe file-path selection.` };
}

function isMissingArchiveError(error: unknown): boolean {
  return error instanceof Error && /profile archive is missing/i.test(error.message);
}
