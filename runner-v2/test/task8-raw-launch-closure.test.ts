import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";

const REPOSITORY_ROOT = join(import.meta.dirname, "..", "..");
const SOURCE_ROOT = join(REPOSITORY_ROOT, "runner-v2", "src");
const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs", ".cjs", ".ps1"]);
const CHILD_PROCESS_MODULE = /^(?:node:)?child_process$/;
const LAUNCH_APIS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
type RawExecutionRule = Readonly<{
  file: string;
  container: string;
  kinds: readonly string[];
  reason: string;
}>;
const RAW_EXECUTION_ALLOWLIST: readonly RawExecutionRule[] = [
  { file: "managed-process-supervisor.mjs", container: "<module>", kinds: ["child-process-import"], reason: "authenticated Windows Job supervisor host import only" },
  { file: "managed-process-supervisor.mjs", container: "launchWindowsJob", kinds: ["powershell-script-launcher", "child-process-spawn", "powershell-launcher"], reason: "authenticated Job helper starts only the fixed Job host script" },
  { file: "managed-process-supervisor.mjs", container: "stopOwnedTree", kinds: ["member-kill"], reason: "authenticated Job helper terminates only its owned backend handle" },
  { file: "native-process-backend.ts", container: "<module>", kinds: ["child-process-import", "process-kill"], reason: "native backend imports and its fixed default existence probe" },
  { file: "native-process-backend.ts", container: "launch", kinds: ["child-process-spawn"], reason: "approved native backend workload launch seam" },
  { file: "native-process-backend.ts", container: "windowsPortableSupervisorHelpers", kinds: ["powershell-launcher", "taskkill-launcher"], reason: "native backend binds exact Windows helper paths from the injected SystemRoot before portable supervisor launch" },
  { file: "native-process-backend.ts", container: "osProcessBirthAsync", kinds: ["process-kill", "powershell-launcher", "child-process-execFile"], reason: "exact OS birth inspection only" },
  { file: "native-process-backend.ts", container: "osProcessBirth", kinds: ["process-kill", "child-process-execFileSync", "powershell-launcher"], reason: "exact OS birth inspection only" },
  { file: "native-process-backend.ts", container: "osProcessBirths", kinds: ["process-kill", "child-process-execFileSync", "powershell-launcher"], reason: "batched exact OS birth inspection only" },
  { file: "native-process-backend.ts", container: "osPosixGroupMembers", kinds: ["child-process-execFileSync"], reason: "POSIX membership inspection only" },
  { file: "native-process-backend.ts", container: "pidAlive", kinds: ["process-kill"], reason: "non-destructive exact PID existence probe only" },
  { file: "oci-execution-isolation-provider.ts", container: "<module>", kinds: ["child-process-import"], reason: "approved OCI provider host import only" },
  { file: "oci-execution-isolation-provider.ts", container: "append", kinds: ["member-kill"], reason: "bounded OCI CLI child timeout cleanup" },
  { file: "oci-execution-isolation-provider.ts", container: "execute", kinds: ["member-kill"], reason: "bounded OCI CLI child timeout cleanup" },
  { file: "portable-process-child.mjs", container: "<module>", kinds: ["child-process-import"], reason: "approved portable child host import only" },
  { file: "portable-process-child.mjs", container: "runPosixBootstrap", kinds: ["child-process-spawn"], reason: "approved portable child executable launch" },
  { file: "portable-process-child.mjs", container: "runWindowsBootstrap", kinds: ["child-process-spawn", "process-kill"], reason: "approved portable Windows child launch/signal propagation" },
  { file: "portable-process-child.mjs", container: "resolveWindowsArgvLaunch", kinds: ["powershell-launcher"], reason: "fixed batch argv shim identity only" },
  { file: "portable-process-posix-control.mjs", container: "<module>", kinds: ["child-process-import"], reason: "portable POSIX identity helper import only" },
  { file: "portable-process-posix-control.mjs", container: "inspectPosixProcessIdentity", kinds: ["child-process-execFileSync"], reason: "exact POSIX process identity inspection only" },
  { file: "portable-process-posix-control.mjs", container: "listOwnedPosixGroupMembers", kinds: ["child-process-execFileSync"], reason: "exact POSIX process-group membership inspection only" },
  { file: "portable-process-supervisor.mjs", container: "<module>", kinds: ["child-process-import"], reason: "approved portable supervisor host import only" },
  { file: "portable-process-supervisor.mjs", container: "startSupervisor", kinds: ["child-process-spawn"], reason: "approved portable bootstrap launch after creator-owned inspection preparation and startup-deadline checks" },
  { file: "portable-process-supervisor.mjs", container: "handleControl", kinds: ["taskkill-launcher", "child-process-spawnSync"], reason: "fenced Windows tree-control fallback only" },
  { file: "portable-process-supervisor.mjs", container: "requestWindowsTreeRefresh", kinds: ["powershell-launcher", "child-process-spawn", "member-kill"], reason: "bounded authenticated Windows tree inventory only" },
  { file: "portable-process-supervisor.mjs", container: "refreshWindowsTree", kinds: ["powershell-launcher", "child-process-spawnSync"], reason: "bounded authenticated Windows tree inventory only" },
  { file: "portable-process-supervisor.mjs", container: "activeOwnedPids", kinds: ["child-process-spawnSync"], reason: "owned Windows membership inspection only" },
  { file: "portable-process-supervisor.mjs", container: "inspectWindowsBirth", kinds: ["powershell-launcher", "child-process-spawnSync"], reason: "owned Windows birth inspection only" },
  { file: "portable-process-supervisor.mjs", container: "isAlive", kinds: ["process-kill"], reason: "non-destructive PID existence probe only" },
  { file: "windows-job-process-host.ts", container: "<module>", kinds: ["child-process-import"], reason: "authenticated Windows Job host import only" },
  { file: "windows-job-process-host.ts", container: "spawnSupervisorProcess", kinds: ["child-process-spawn"], reason: "single authenticated Windows Job supervisor spawn shared by launch and spare prestart" },
  { file: "windows-job-process-host.ts", container: "compileJobHostHelperAssembly", kinds: ["powershell-script-launcher", "powershell-launcher", "child-process-spawn"], reason: "runner-internal one-time helper compile beside the Job host launch" },
  { file: "windows-job-process-host.ts", container: "compileWindowsBirthHelperExecutable", kinds: ["child-process-spawn"], reason: "runner-internal one-time compile of the pinned birth helper source with Windows' own fixed-path csc.exe" },
  { file: "windows-job-process-host.ts", container: "probeActiveJobCreateClose", kinds: ["powershell-script-launcher", "powershell-launcher", "child-process-spawnSync"], reason: "fixed active Job create/close semantic probe" },
  { file: "windows-job-process-host.ts", container: "abortStartingSupervisor", kinds: ["member-kill"], reason: "pre-adoption owned supervisor rollback only" },
  { file: "windows-job-process-host.ts", container: "killVerifiedSpareSupervisor", kinds: ["process-kill"], reason: "audited spare kill only after authenticated live-status proof with the record token, otherwise only the record is dropped" },
  { file: "windows-process-semantic-probes.ts", container: "<module>", kinds: ["child-process-import"], reason: "capability-probe inspection helper import only" },
  { file: "windows-process-semantic-probes.ts", container: "stopExactProbeSupervisor", kinds: ["child-process-execFileSync", "taskkill-launcher"], reason: "bounded exact semantic-probe fixture cleanup only" },
  { file: "windows-process-semantic-probes.ts", container: "probeProcessInventory", kinds: ["child-process-execFileSync", "powershell-launcher"], reason: "capability-probe process inventory only" },
  { file: "windows-process-semantic-probes.ts", container: "probeGlobalProcessInventory", kinds: ["child-process-execFileSync", "powershell-launcher"], reason: "capability-probe global inventory only" },
  { file: "windows-birth/session.mjs", container: "<module>", kinds: ["child-process-import"], reason: "creator-owned pinned Windows birth helper host import only" },
  { file: "windows-birth/session.mjs", container: "prepareOnce", kinds: ["child-process-spawn"], reason: "single spawn of the pinned, locally compiled helper after registered cleanup, canonical binary and source-pin checks" },
  { file: "windows-birth/session.mjs", container: "submit", kinds: ["process-kill"], reason: "signal-zero existence observation within a valid inspection lease; never destructive PID authority" },
  { file: "windows-birth/session.mjs", container: "collect", kinds: ["process-kill"], reason: "signal-zero absence confirmation after native error, gated by exact live inspection generation and request deadline" },
  { file: "windows-birth/session.mjs", container: "closeOnce", kinds: ["member-kill"], reason: "rescue only through the retained original helper ChildProcess handle after EOF retirement fails; rescue remains cleanup failure" },
  // Reviewed 2026-11-19: the call sites added since T8's acceptance (the audit failed from 43247a00 on). None starts a
  // Runner V2 run's workload; each is an owner-facing command or launcher step, a system tool or shell version probe,
  // or a non-destructive existence probe.
  { file: "extension-registry.ts", container: "lockOwnerGone", kinds: ["process-kill"], reason: "signal-zero probe of a lock owner's PID; an answering PID keeps the lock held" },
  { file: "launcher.ts", container: "<module>", kinds: ["child-process-import"], reason: "the `aiboard` launcher, the entry point that starts the Runner, before any run exists" },
  { file: "launcher.ts", container: "runLauncher", kinds: ["member-kill"], reason: "stops only the optional account peer it spawned when that peer failed to start" },
  { file: "launcher.ts", container: "pidAlive", kinds: ["process-kill"], reason: "non-destructive signal-zero existence probe only" },
  { file: "launcher.ts", container: "spawnPeerRunner", kinds: ["child-process-spawn"], reason: "starts the peers the owner picks: the account peer (OD-32), and the legacy or bench runner for `aiboard legacy|bench|all`; never a Runner V2 run's workload" },
  { file: "launcher.ts", container: "openPairUrl", kinds: ["child-process-spawn"], reason: "opens the pairing URL in the owner's browser" },
  { file: "machine-hint.ts", container: "<module>", kinds: ["child-process-import"], reason: "machine-id reader import only" },
  { file: "machine-hint.ts", container: "run", kinds: ["child-process-execFile"], reason: "bounded read of the machine id with a fixed system tool (reg.exe from SystemRoot, ioreg)" },
  { file: "windows-reboot-recovery.ts", container: "<module>", kinds: ["child-process-import"], reason: "offline Windows reboot evidence reader import" },
  { file: "windows-reboot-recovery.ts", container: "readBootRecords", kinds: ["child-process-execFile", "powershell-launcher"], reason: "bounded fixed PowerShell query of local Windows kernel boot and clock event records" },
  { file: "managed-process-supervisor.mjs", container: "endRoot", kinds: ["child-process-spawn", "powershell-launcher", "member-kill"], reason: "Assign-path root ender: one fixed Windows PowerShell script, built from validated integers only, that kills the exact reported pid and creation-time identity, or before that report the dead host's children born inside its intent window; its own child is killed at its ceilings" },
  { file: "portable-process-posix-control.mjs", container: "readPosixProcessCommandLine", kinds: ["child-process-spawnSync"], reason: "exact POSIX command-line read for identity inspection only" },
  { file: "portable-process-posix-control.mjs", container: "posixProcessGroupAlive", kinds: ["process-kill"], reason: "signal-zero probe of an owned process group only" },
  { file: "portable-process-posix-control.mjs", container: "inspectPosixProcessIdentities", kinds: ["child-process-spawnSync"], reason: "batched exact POSIX process identity inspection only" },
  { file: "portable-process-posix-control.mjs", container: "linuxClockTicks", kinds: ["child-process-execFileSync"], reason: "getconf CLK_TCK for CPU evidence only" },
  { file: "portable-process-posix-control.mjs", container: "readPosixPsCpu", kinds: ["child-process-spawnSync"], reason: "ps CPU time of owned processes for CPU evidence only" },
  { file: "self-update.ts", container: "<module>", kinds: ["child-process-import"], reason: "the owner's update, uninstall and doctor commands, outside any run" },
  { file: "self-update.ts", container: "smokeCheckVersion", kinds: ["child-process-execFile"], reason: "runs the downloaded bundle's own `version` as the update's smoke check" },
  { file: "self-update.ts", container: "runPowerShell", kinds: ["powershell-launcher", "child-process-execFile"], reason: "Windows PowerShell from SystemRoot for the owner's uninstall steps" },
  { file: "self-update.ts", container: "runDoctorCommand", kinds: ["child-process-execFile"], reason: "`git --version` for the owner's `aiboard doctor`" },
  { file: "shell-inventory.ts", container: "<module>", kinds: ["child-process-import", "powershell-launcher"], reason: "shell inventory import, and the shell names in its type and list" },
  { file: "shell-inventory.ts", container: "detect", kinds: ["powershell-launcher"], reason: "names the installed PowerShells the inventory reports" },
  { file: "shell-inventory.ts", container: "pwshExecutable", kinds: ["powershell-launcher"], reason: "looks up pwsh on PATH for the inventory" },
  { file: "shell-inventory.ts", container: "powerShellVersion", kinds: ["child-process-execFile"], reason: "bounded version probe of an installed PowerShell (pwsh as found on PATH) for the inventory, outside any run" },
  { file: "windows-job-process-host.ts", container: "processIsAlive", kinds: ["process-kill"], reason: "non-destructive signal-zero existence probe only" },
  { file: "linux-cgroup-containment.mjs", container: "<module>", kinds: ["child-process-import"], reason: "Linux cgroup v2 active containment probe import only" },
  { file: "linux-cgroup-containment.mjs", container: "signalLinuxCgroup", kinds: ["process-kill"], reason: "default process.kill reference used only for owned scope PIDs after unit and inode checks" },
  { file: "linux-cgroup-containment.mjs", container: "probeLinuxCgroupContainment", kinds: ["child-process-spawn", "member-kill"], reason: "bounded systemd-run --user --scope active containment probe and cleanup of its own probe child" },
] as const;

type AmbientEnvironmentRule = Readonly<{ file: string; container: string; reads: readonly string[]; reason: string }>;
// native-build-factory.ts snapshots the ambient environment for every run's processes. These read the Runner's (or an
// owner command's) own environment for a path, a flag or a tool's location. `reads` is each function's exact list of
// reads: "process.env.NAME" for one variable, or the whole object with where it goes, followed outward to its variable,
// return or statement ("location = seams.location ?? { environment: process.env }"; see placement). A new read, a named
// read turned into a spread, or a whole object moved to another use fails the audit. Reviewed 2026-11-19, like the raw-execution rules.
const AMBIENT_ENVIRONMENT_ALLOWLIST: readonly AmbientEnvironmentRule[] = [
  { file: "aiboard-home-paths.ts", container: "currentAiboardHome", reads: ["return resolveAiboardHome({ environment: process.env })"], reason: "passes its environment to resolveAiboardHome, which reads AIBOARD_HOME and the user's home path" },
  { file: "aiboard-home-paths.ts", container: "createAiboardHomeDeny", reads: ["options = { environment: process.env }"], reason: "the home deny rule's default location, from the same path variables" },
  { file: "child-environment.ts", container: "createChildEnvironmentFactory", reads: ["process.env.AIBOARD_MCP_DEPTH"], reason: "only AIBOARD_MCP_DEPTH, to give a child depth + 1; the child's environment comes from the injected snapshot" },
  { file: "child-environment.ts", container: "isWindowsAppsPathEntry", reads: ["process.env.LOCALAPPDATA", "process.env.LOCALAPPDATA"], reason: "LOCALAPPDATA, to recognize the WindowsApps PATH entry it filters" },
  { file: "copilot-runtime.ts", container: "copilotRuntimeRoot", reads: ["environment = process.env"], reason: "default for the environment it reads AIBOARD_COPILOT_RUNTIME_DIR from, the Copilot runtime folder's override" },
  { file: "extension-control-routes.ts", container: "browse", reads: ["process.env.HOME", "process.env.USERPROFILE"], reason: "USERPROFILE or HOME as the folder browser's starting folder" },
  { file: "home-cli.ts", container: "runHomeCommand", reads: ["environment = runtime.environment ?? process.env"], reason: "the owner's `aiboard` home and keys commands read their own shell's environment" },
  { file: "launcher.ts", container: "runLauncher", reads: ["styleFor(runtime.environment ?? process.env) (ConditionalExpression)", "runtime.environment ?? process.env (ParenthesizedExpression)", "environment = runtime.environment ?? process.env"], reason: "the `aiboard` launcher entry point's terminal style, MCP depth and path resolution (the Runner and its peers inherit the launcher's environment through spawn's default)" },
  { file: "launcher.ts", container: "openPairUrl", reads: ["process.env.SystemRoot"], reason: "SystemRoot, to locate cmd.exe for opening the pairing URL" },
  { file: "lifecycle-diagnostics.ts", container: "lifecycleTrace", reads: ["process.env.AIBOARD_LIFECYCLE_TRACE"], reason: "the opt-in AIBOARD_LIFECYCLE_TRACE flag" },
  { file: "machine-hint.ts", container: "readMachineId", reads: ["process.env.SystemRoot"], reason: "SystemRoot, to locate reg.exe" },
  { file: "windows-reboot-recovery.ts", container: "readBootRecords", reads: ["process.env.SystemRoot"], reason: "SystemRoot, to locate Windows PowerShell without PATH lookup" },
  { file: "openai-compatible-model.ts", container: "completeResponses", reads: ["process.env.AIBOARD_DEBUG_PROMPT_CACHE"], reason: "the opt-in AIBOARD_DEBUG_PROMPT_CACHE flag" },
  { file: "playwright-cli-guard.mjs", container: "main", reads: ["environment = process.env"], reason: "the guard reads its own environment, which the Runner already built for the session" },
  { file: "portable-process-posix-control.mjs", container: "readPosixProcessCommandLine", reads: ["ran = spawnSync({ env: { ...process.env } })"], reason: "ps with LC_ALL=C over the Runner's own environment (what ps would inherit anyway), for identity inspection only" },
  { file: "portable-process-posix-control.mjs", container: "inspectPosixProcessIdentities", reads: ["ran = spawnSync({ env: { ...process.env } })"], reason: "ps with LC_ALL=C over the Runner's own environment (what ps would inherit anyway), for identity inspection only" },
  { file: "protected-locations.ts", container: "resolveProtectedLocations", reads: ["env = input.env ?? process.env"], reason: "home and system path variables, to list the locations a run may not touch" },
  { file: "remote-tool-runtime.ts", container: "remotePathGuardFor", reads: ["return createRemotePathGuard(options.protectedLocations ?? resolveProtectedLocations({ env: process.env }))"], reason: "home path variables for the remote path guard" },
  { file: "runner-internal-process-kernel.ts", container: "launch", reads: ["process.env.AIBOARD_MCP_DEPTH"], reason: "only AIBOARD_MCP_DEPTH; the process's environment is the caller's" },
  { file: "runner-start.ts", container: "startRunner", reads: ["location = seams.location ?? { environment: process.env }", "process.env.AIBOARD_LOCAL_PAIR_DEV_ORIGIN"], reason: "the home location's default environment at startup, and the AIBOARD_LOCAL_PAIR_DEV_ORIGIN development flag" },
  { file: "self-update.ts", container: "runPowerShell", reads: ["process.env.SystemRoot"], reason: "SystemRoot, to locate Windows PowerShell for the owner's uninstall" },
  { file: "self-update.ts", container: "runUninstallCommand", reads: ["environment = runtime.environment ?? process.env"], reason: "the owner's `aiboard uninstall` reads its own environment" },
  { file: "shell-inventory.ts", container: "bashExecutable", reads: ["process.env.ProgramFiles", "process.env.SystemRoot"], reason: "SystemRoot and ProgramFiles, to find an installed bash" },
  { file: "shell-inventory.ts", container: "detect", reads: ["process.env.SystemRoot"], reason: "SystemRoot, to find Windows PowerShell" },
  { file: "shell-inventory.ts", container: "onPath", reads: ["process.env.PATH", "process.env.Path"], reason: "PATH, to find installed shells" },
  { file: "terminal-style.ts", container: "colorEnabled", reads: ["environment = process.env"], reason: "default for the environment it reads terminal color flags (NO_COLOR, FORCE_COLOR) from" },
  { file: "terminal-style.ts", container: "styleFor", reads: ["environment = process.env"], reason: "default for the environment it reads terminal color flags (NO_COLOR, FORCE_COLOR) from" },
  { file: "linux-cgroup-containment.mjs", container: "resolveSystemdRunExecutable", reads: ["process.env.PATH"], reason: "PATH fallback when locating systemd-run outside /usr/bin and /bin, never from workload environment" },
  { file: "linux-cgroup-containment.mjs", container: "systemdRunSpawnEnvironment", reads: ["process.env.DBUS_SESSION_BUS_ADDRESS", "process.env.XDG_RUNTIME_DIR"], reason: "host user-session systemd bus variables for systemd-run --user only, never workload environment" },
] as const;

type Finding = Readonly<{
  file: string;
  line: number;
  container: string;
  kind: string;
  detail: string;
}>;
function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase()) ? [path] : [];
  });
}

function location(file: string, source: ts.SourceFile, node: ts.Node, kind: string, detail: string): Finding {
  return Object.freeze({
    file: relative(SOURCE_ROOT, file).replaceAll("\\", "/"),
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    container: containingSymbol(node),
    kind,
    detail,
  });
}

function containingSymbol(node: ts.Node): string {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isMethodDeclaration(current) && current.name) return current.name.getText();
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) &&
        current.initializer && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      return current.name.text;
    }
  }
  return "<module>";
}
function moduleCall(node: ts.Expression | undefined): boolean {
  if (!node || !ts.isCallExpression(node) || node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]!)) return false;
  const target = node.arguments[0]!.text;
  if (!CHILD_PROCESS_MODULE.test(target)) return false;
  return ts.isIdentifier(node.expression) && node.expression.text === "require" || node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function unwrapImport(node: ts.Expression | undefined): ts.Expression | undefined {
  return node && ts.isAwaitExpression(node) ? node.expression : node;
}

function bindingAliases(source: ts.SourceFile): Readonly<{
  aliases: ReadonlyMap<string, string>;
  namespaces: ReadonlySet<string>;
}> {
  const aliases = new Map<string, string>();
  const namespaces = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
        CHILD_PROCESS_MODULE.test(node.moduleSpecifier.text)) {
      const clause = node.importClause?.namedBindings;
      if (clause && ts.isNamespaceImport(clause)) namespaces.add(clause.name.text);
      if (clause && ts.isNamedImports(clause)) for (const element of clause.elements) {
        aliases.set(element.name.text, element.propertyName?.text ?? element.name.text);
      }
    }
    if (ts.isVariableDeclaration(node)) {
      const initializer = unwrapImport(node.initializer);
      if (moduleCall(initializer)) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name)) for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) aliases.set(element.name.text, element.propertyName?.getText(source) ?? element.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { aliases, namespaces };
}
const PROCESS_MODULE = /^(?:node:)?process$/;

/** The process module loaded at run time: `require("node:process")` or `import("process")`, awaited or not. */
function processModuleLoad(node: ts.Expression): boolean {
  const call = ts.isAwaitExpression(node) ? node.expression : node;
  if (!ts.isCallExpression(call) || call.arguments.length !== 1) return false;
  const target = call.arguments[0]!;
  if (!ts.isStringLiteralLike(target) || !PROCESS_MODULE.test(target.text)) return false;
  return ts.isIdentifier(call.expression) && call.expression.text === "require" || call.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** The `process` object: `process`, `globalThis.process`, `global["process"]`, or a load of the process module. */
function isProcessObject(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return isProcessObject(node.expression);
  if (ts.isIdentifier(node)) return node.text === "process";
  if (processModuleLoad(node)) return true;
  const onGlobal = (target: ts.Expression) => ts.isIdentifier(target) && (target.text === "globalThis" || target.text === "global");
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "process" && onGlobal(node.expression);
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === "process" && onGlobal(node.expression);
}

/** `process.env` itself (`process.env`, `process?.env`, `process["env"]`, `globalThis.process.env`), or `process[key]`. */
function isProcessEnv(node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "env" && isProcessObject(node.expression);
  if (!ts.isElementAccessExpression(node) || !isProcessObject(node.expression)) return false;
  // A key that is not a literal may be "env".
  return !ts.isStringLiteralLike(node.argumentExpression) || node.argumentExpression.text === "env";
}

/** A node's source text on one line, the same in a CRLF and an LF checkout. */
function compact(node: ts.Node): string {
  return node.getText().replace(/\s+/g, " ");
}

/**
 * What one `process.env` use reads: a named variable (`process.env.NAME`, `process.env["NAME"]`), or the whole
 * environment object, named by where it goes (see placement). A rule then pins each whole-object use, not only how
 * many there are.
 */
function ambientRead(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string {
  if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression)) {
    return `process[${compact(node.argumentExpression)}], a key that may be "env"`;
  }
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return `process.env.${parent.name.text}`;
  if (ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteralLike(parent.argumentExpression)) {
    return `process.env.${parent.argumentExpression.text}`;
  }
  return placement(node, "process.env");
}

/**
 * Where an expression goes, followed outward through object properties, spreads, call arguments and operands up to a
 * variable, a default, a return or another statement: `location = seams.location ?? { environment: process.env }`.
 * An object shows only the path to the expression, not its other properties.
 */
function placement(node: ts.Node, shown: string): string {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) return placement(parent.parent, `{ ${compact(parent.name)}: ${shown} }`);
  if (ts.isSpreadAssignment(parent)) return placement(parent.parent, `{ ...${shown} }`);
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.some((argument) => argument === node)) {
    return placement(parent, `${compact(parent.expression)}(${shown})`);
  }
  if (ts.isBinaryExpression(parent)) {
    const operator = ts.tokenToString(parent.operatorToken.kind) ?? ts.SyntaxKind[parent.operatorToken.kind];
    return placement(parent, parent.right === node
      ? `${compact(parent.left)} ${operator} ${shown}` : `${shown} ${operator} ${compact(parent.right)}`);
  }
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === node) return `${compact(parent.name)} = ${shown}`;
  if (ts.isReturnStatement(parent)) return `return ${shown}`;
  return `${shown} (${ts.SyntaxKind[parent.kind]})`;
}

/** A destructured key that can bind `env`: `env`, `"env"`, `["env"]`, a computed key that is not a literal, or a rest. */
function bindsEnvironment(key: ts.Node | undefined, rest: boolean): boolean {
  if (rest) return true;
  if (key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return key.text === "env";
  return key !== undefined && ts.isComputedPropertyName(key) &&
    (!ts.isStringLiteralLike(key.expression) || key.expression.text === "env");
}

/**
 * The environment, or the process object, under another name: `const { env } = process`, `({ env: e } = process)`,
 * `function f({ env } = process)`, `const p = process`, `import { env } from "node:process"`, `export * from "process"`.
 */
function environmentAliases(node: ts.Node): ts.Node[] {
  if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.initializer && isProcessObject(node.initializer)) {
    if (ts.isIdentifier(node.name)) return node.name.text === "process" ? [] : [node.name];
    return ts.isObjectBindingPattern(node.name) ? node.name.elements.filter((element) =>
      bindsEnvironment(element.propertyName ?? element.name, element.dotDotDotToken !== undefined)) : [];
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isProcessObject(node.right)) {
    if (ts.isObjectLiteralExpression(node.left)) {
      return node.left.properties.filter((property) => ts.isSpreadAssignment(property) || bindsEnvironment(property.name, false));
    }
    return ts.isIdentifier(node.left) && node.left.text === "process" ? [] : [node.left];
  }
  if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier ||
      !ts.isStringLiteral(node.moduleSpecifier) || !PROCESS_MODULE.test(node.moduleSpecifier.text)) return [];
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    if (!clause || ts.isNamespaceExport(clause)) return [node];
    return clause.elements.filter((element) => ["env", "default"].includes((element.propertyName ?? element.name).text));
  }
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  const named = bindings && ts.isNamedImports(bindings) ? bindings.elements.filter((element) => {
    const imported = (element.propertyName ?? element.name).text;
    return imported === "env" || imported === "default" && element.name.text !== "process";
  }) : [];
  // Another local name for the process module would hide its `.env` from this audit.
  const renamed = [clause?.name, bindings && ts.isNamespaceImport(bindings) ? bindings.name : undefined]
    .filter((name): name is ts.Identifier => name !== undefined && name.text !== "process");
  return [...named, ...renamed];
}

function auditSource(file: string): Finding[] {
  const text = readFileSync(file, "utf8");
  if (extname(file).toLowerCase() === ".ps1") return auditPowerShell(file, text);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const { aliases, namespaces } = bindingAliases(source);
  const rawProcessModule = /(?:node:)?child_process/.test(text);
  const findings: Finding[] = [];
  const add = (node: ts.Node, kind: string, detail: string) => findings.push(location(file, source, node, kind, detail));
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && CHILD_PROCESS_MODULE.test(node.moduleSpecifier.text)) {
      add(node, "child-process-import", node.importClause?.getText(source) ?? "side-effect import");
    }
    if (ts.isCallExpression(node) && moduleCall(node)) add(node, "dynamic-child-process-load", node.getText(source));
    if (isProcessEnv(node)) add(node, "ambient-process-env", ambientRead(node));
    for (const alias of environmentAliases(node)) add(alias, "ambient-process-env", `process.env via ${compact(alias)}`);
    if (ts.isCallExpression(node)) auditCall(node, source, aliases, namespaces, add);
    if (rawProcessModule && ts.isPropertyAssignment(node) &&
        node.name.getText(source).replace(/["']/g, "") === "shell" &&
        node.initializer.kind !== ts.SyntaxKind.FalseKeyword) add(node, "shell-flag", node.getText(source));
    if (rawProcessModule && ts.isStringLiteralLike(node)) {
      const value = node.text.trim();
      if (/(?:^|[\\/])taskkill(?:\.exe)?$/i.test(value)) add(node, "taskkill-launcher", value);
      if (/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(value)) add(node, "powershell-launcher", value);
      if (/\.ps1$/i.test(value)) add(node, "powershell-script-launcher", value);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}
function auditCall(
  node: ts.CallExpression,
  source: ts.SourceFile,
  aliases: ReadonlyMap<string, string>,
  namespaces: ReadonlySet<string>,
  add: (node: ts.Node, kind: string, detail: string) => void,
): void {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    const api = aliases.get(callee.text);
    if (api && LAUNCH_APIS.has(api)) add(node, `child-process-${api}`, callee.text);
    return;
  }
  if (!ts.isPropertyAccessExpression(callee)) return;
  if (ts.isIdentifier(callee.expression) && callee.expression.text === "process" && callee.name.text === "kill") {
    add(node, "process-kill", callee.getText(source));
    return;
  }
  if (callee.name.text === "kill") add(node, "member-kill", callee.getText(source));
  if (ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && LAUNCH_APIS.has(callee.name.text)) {
    add(node, `child-process-${callee.name.text}`, callee.getText(source));
  }
  if (moduleCall(unwrapImport(callee.expression)) && LAUNCH_APIS.has(callee.name.text)) {
    add(node, `child-process-${callee.name.text}`, callee.getText(source));
  }
}

function auditPowerShell(file: string, text: string): Finding[] {
  const relativeFile = relative(SOURCE_ROOT, file).replaceAll("\\", "/");
  return text.split(/\r?\n/).flatMap((line, index) => {
    const findings: Finding[] = [];
    if (/\b(?:Start-Process|Invoke-Expression|cmd(?:\.exe)?\s+\/c|taskkill(?:\.exe)?)\b/i.test(line)) {
      findings.push({ file: relativeFile, line: index + 1, container: "<powershell>", kind: "powershell-process-launch", detail: line.trim() });
    }
    return findings;
  });
}
function packageFindings(): Finding[] {
  const findings: Finding[] = [];
  for (const packagePath of [join(REPOSITORY_ROOT, "runner-v2", "package.json"), join(REPOSITORY_ROOT, "package.json")]) {
    const file = relative(REPOSITORY_ROOT, packagePath).replaceAll("\\", "/");
    const value = JSON.parse(readFileSync(packagePath, "utf8")) as { scripts?: Record<string, string>; bin?: string | Record<string, string> };
    for (const [name, script] of Object.entries(value.scripts ?? {})) {
      if (file === "package.json" && !/runner-v2|aiboard-runner/i.test(`${name}\n${script}`)) continue;
      if (/\b(?:taskkill|powershell|pwsh)(?:\.exe)?\b|\.ps1\b|\bcmd(?:\.exe)?\s+\/c\b/i.test(script)) {
        findings.push({ file, line: 0, container: `script:${name}`, kind: "package-launcher", detail: script });
      }
    }
    const bins = typeof value.bin === "string" ? { default: value.bin } : value.bin ?? {};
    for (const [name, target] of Object.entries(bins)) if (/\.ps1$/i.test(target)) {
      findings.push({ file, line: 0, container: `bin:${name}`, kind: "package-launcher", detail: target });
    }
  }
  return findings;
}

test("Task 8 production tree has no raw execution or ambient environment escape outside exact hosts", () => {
  const findings = [...sourceFiles(SOURCE_ROOT).flatMap(auditSource), ...packageFindings()];
  const matchedRules = new Set<number>();
  const matchedEnvironmentRules = new Set<number>();
  // Each function's environment reads must be exactly its rule's: a new read in an allowlisted function, or a named
  // read turned into the whole object (a spread into a child's environment), fails like an unlisted one.
  const environmentGroups = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.kind !== "ambient-process-env" || finding.file === "native-build-factory.ts") continue;
    const key = `${finding.file}\0${finding.container}`;
    environmentGroups.set(key, [...(environmentGroups.get(key) ?? []), finding]);
  }
  const environmentViolations: string[] = [];
  for (const group of environmentGroups.values()) {
    const { file, container } = group[0]!;
    const reads = group.map((finding) => finding.detail).sort();
    const index = AMBIENT_ENVIRONMENT_ALLOWLIST.findIndex((rule) => rule.file === file && rule.container === container);
    if (index < 0) {
      environmentViolations.push(...group.map((finding) => `${finding.file}:${finding.line} ${finding.container} ${finding.kind} ${finding.detail}`));
      continue;
    }
    matchedEnvironmentRules.add(index);
    const expected = [...AMBIENT_ENVIRONMENT_ALLOWLIST[index]!.reads].sort();
    if (JSON.stringify(reads) !== JSON.stringify(expected)) {
      environmentViolations.push(`${file} ${container} reads ${JSON.stringify(reads)}; its rule allows exactly ${JSON.stringify(expected)}`);
    }
  }
  assert.deepEqual(environmentViolations, [], environmentViolations.join("\n"));
  const allowed = (finding: Finding): boolean => {
    if (finding.kind === "ambient-process-env") return true; // decided per function above
    if (finding.file === "managed-process-job-host.ps1" && finding.kind === "powershell-process-launch") return true;
    const index = RAW_EXECUTION_ALLOWLIST.findIndex((rule) =>
      rule.file === finding.file && rule.container === finding.container && rule.kinds.includes(finding.kind));
    if (index < 0) return false;
    matchedRules.add(index);
    return true;
  };
  const violations = findings.filter((finding) => !allowed(finding));
  assert.deepEqual(violations, [], violations.map((finding) =>
    `${finding.file}:${finding.line} ${finding.container} ${finding.kind} ${finding.detail}`).join("\n"));
  const stale = RAW_EXECUTION_ALLOWLIST.filter((_rule, index) => !matchedRules.has(index));
  assert.deepEqual(stale, [], `Raw execution exceptions must remain exact and live:\n${stale.map((rule) =>
    `${rule.file} ${rule.container} ${rule.kinds.join(",")} — ${rule.reason}`).join("\n")}`);
  const staleEnvironment = AMBIENT_ENVIRONMENT_ALLOWLIST.filter((_rule, index) => !matchedEnvironmentRules.has(index));
  assert.deepEqual(staleEnvironment, [], `Ambient environment exceptions must remain exact and live:\n${staleEnvironment.map((rule) =>
    `${rule.file} ${rule.container} — ${rule.reason}`).join("\n")}`);
});


test("Task 8 configured provider inventory: model transports launch no child, and CLI workers launch only through the managed process host", () => {
  const providerPath = join(SOURCE_ROOT, "provider-config-store.ts");
  const providerSource = ts.createSourceFile(providerPath, readFileSync(providerPath, "utf8"), ts.ScriptTarget.Latest, true);
  let transports: string[] | undefined;
  for (const statement of providerSource.statements) {
    if (!ts.isTypeAliasDeclaration(statement) || statement.name.text !== "ProviderTransport") continue;
    const members = ts.isUnionTypeNode(statement.type) ? statement.type.types : [statement.type];
    transports = members.map((member) => {
      assert.ok(ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal), "ProviderTransport must remain a closed string-literal union");
      return member.literal.text;
    });
  }
  // CW1 (0d60ba7a) added "cli": a CLI worker runs its own CLI, so it is a local process, but never a model transport.
  assert.deepEqual(transports, ["account-runner", "openai-compatible", "anthropic", "google", "cli"]);

  const factory = readFileSync(join(SOURCE_ROOT, "native-build-factory.ts"), "utf8");
  const factorySource = ts.createSourceFile(join(SOURCE_ROOT, "native-build-factory.ts"), factory, ts.ScriptTarget.Latest, true);
  const createTransportModel = factorySource.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "createTransportModel");
  const refusal = createTransportModel?.body?.statements[0];
  assert.ok(refusal && ts.isIfStatement(refusal) && refusal.expression.getText(factorySource) === 'config.transport === "cli"' &&
    ts.isBlock(refusal.thenStatement) && refusal.thenStatement.statements[0] !== undefined && ts.isThrowStatement(refusal.thenStatement.statements[0]),
  "createTransportModel's first statement refuses a CLI runtime: it never becomes a model transport");
  // Its processes start only through the managed process host (cli-worker-processes.ts, and cli-worker-runtime.ts's
  // createManagedCliProcessLauncher), never by a raw launch in a CLI worker module.
  for (const file of sourceFiles(SOURCE_ROOT).filter((path) => /^cli-worker-.*\.ts$/.test(relative(SOURCE_ROOT, path)))) {
    const raw = auditSource(file).filter((finding) => finding.kind !== "ambient-process-env");
    assert.deepEqual(raw, [], `${relative(SOURCE_ROOT, file)} must start CLI processes only through the managed process host`);
  }
  for (const transport of ["account-runner", "anthropic", "google"]) {
    assert.match(factory, new RegExp(`config\\.transport === ["']${transport}["']`));
  }
  assert.match(factory, /return new OpenAICompatibleModel\(/, "the closed union's remaining openai-compatible transport stays the default API-model branch");
  for (const constructorName of ["AccountRunnerModel", "OpenAICompatibleModel", "AnthropicModel", "GoogleModel"]) {
    assert.match(factory, new RegExp(`new ${constructorName}\\(`));
  }
  for (const file of ["account-runner-model.ts", "openai-compatible-model.ts", "anthropic-model.ts", "google-model.ts"]) {
    const source = readFileSync(join(SOURCE_ROOT, file), "utf8");
    assert.doesNotMatch(source, /(?:node:)?child_process|\b(?:spawn|execFile|exec|fork)\s*\(/, `${file} must remain an API/HTTP model transport, not a local child launcher`);
  }
});
