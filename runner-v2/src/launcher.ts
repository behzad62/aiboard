// RUNNER_RAW_PROCESS_BOUNDARY: The launcher starts the fixed Runner V2 entrypoint and the OS URL opener.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import {
  acquireDiscoveryLock, assertDefaultStateOutsideProject, assertExternalState, assertInstanceIdentity, assertProjectBinding, assertWindowsStatePath,
  canonicalFuturePath, clearStaleInstance, controlKeyHash, createControlKey, prepareStateDirectory, prepareUserDirectory,
  projectDataDirectory, projectIdentity, readControlKey, readInstance, remoteDeviceDirectory, removeOwnedControlKey, tryAcquireLock, writeInstance,
  type LauncherIdentity, type LauncherInstance,
} from "./launcher-instance.js";
import {
  openLauncherMcpSession,
  requestLauncherApproval,
  requestLauncherControl,
  requestLauncherOwnerRecovery,
  requestLauncherRemote,
  type LauncherHandshake,
} from "./launcher-ipc.js";
import type { OwnerProcessRecoverySummary } from "./owner-process-recovery-contracts.js";
import { redactSensitiveText } from "./sensitive-redaction.js";
import { REMOTE_IN_PLACE_LEASE_MS, type RemoteEnableSettings } from "./remote-in-place.js";
import { LOCAL_MCP_DEPTH_LIMIT, parseMcpDepth } from "./child-environment.js";
import { serveLocalStdioMcp } from "./local-stdio-mcp.js";
import { createLocalPairTicket, type LocalPairPeer } from "./local-pairing.js";
import { cleanAccountLabel, RemoteDeviceStore } from "./remote-device-store.js";
import { DEFAULT_REMOTE_RELAY_URL } from "./remote-relay-roots.js";
import { DEFAULT_REMOTE_DEVICE_POLICY, RemotePrincipalStore, desktopApprovalMode } from "./remote-principal.js";
import { RemoteAuditStore } from "./remote-audit-store.js";
import { REMOTE_FIRST_RUN_NOTICE } from "./remote-service.js";
import { createRemoteStateNotices, REMOTE_REPAIR_NOTICE, REMOTE_STATE_MESSAGE, stampRemoteNotice } from "./remote-state-notice.js";
import { resolveRunnerOwnedRoots } from "./runner-owned-roots.js";
import { commandApprovalsMessage, promptCommandApproval } from "./remote-approval.js";
import { pairingRelayConfiguration } from "./remote-pairing.js";
import { runDoctorCommand, runUninstallCommand, runUpdateCommand } from "./self-update.js";
import { gitUnavailableNotice, type GitUnavailableCode } from "./git-preflight.js";
import { runBrowserCommand } from "./browser-install.js";
import { HOME_COMMANDS, parseHomeCommand, runHomeCommand, type HomeCommand, type HomeCommandName } from "./home-cli.js";
import { formatCliError, PLAIN_STYLE, styleFor, terminalStyle, type TerminalStyle } from "./terminal-style.js";

export type RunnerKind = "runner" | "accounts" | "legacy" | "bench";
const RUNNER_KINDS: readonly RunnerKind[] = ["runner", "accounts", "legacy", "bench"];
export interface PeerInstance extends LauncherInstance { kind: RunnerKind }
const peerEntries: Record<Exclude<RunnerKind, "runner">, string> = {
  accounts: fileURLToPath(new URL("../../lib/account-provider-runner.mjs", import.meta.url)),
  legacy: fileURLToPath(new URL("../../scripts/runner.mjs", import.meta.url)),
  bench: fileURLToPath(new URL("../../scripts/bench-runner.mjs", import.meta.url)),
};

type Command = "start" | "status" | "stop" | "recover" | "version" | "help" | "remote" | "mcp" | HomeCommandName;
export interface LauncherArguments {
  command: Command;
  runners: RunnerKind[];
  /** No runner was named: a plain start also serves the account providers (ChatGPT, Copilot, NVIDIA). */
  defaultSelection?: boolean;
  project?: string;
  stateDirectory?: string;
  runnerFlags: string[];
  noOpen?: boolean;
  logout?: boolean;
  acknowledgeRemote?: boolean;
  stdio?: boolean;
  policy?: boolean;
  audit?: boolean;
  auditLimit?: number;
  policyFlags?: boolean;
  recoverRunId?: string;
  recoverYes?: boolean;
  recoverNoResume?: boolean;
  recoverWindowsObservation?: string;
  recoverSameWindowsInstallation?: boolean;
  /** `aiboard config|keys|models` (§6.6): the AIBoard home from a terminal; starts no Runner. */
  home?: HomeCommand;
}

const VALUE_FLAGS = new Set(["--project", "--state-dir", "--port", "--capabilities-config", "--extensions-home", "--mcp", "--mcp-envelope", "--allow-origin", "--set-aside-run", "--relay-url", "--relay-root-key"]);
const REPEATABLE_FLAGS = new Set(["--mcp", "--mcp-envelope", "--allow-origin", "--set-aside-run", "--relay-root-key"]);
const POLICY_FLAGS: Readonly<Record<string, string>> = Object.freeze({
  "--only-here": "scope", "--anywhere": "scope", "--read-only": "writes", "--writable": "writes",
  "--no-shell": "shell", "--shell": "shell", "--approve-commands": "approvals", "--no-approve-commands": "approvals",
  "--no-audit": "audit", "--audit-on": "audit",
  "--desktop-disabled": "desktop", "--desktop-always-ask": "desktop", "--desktop-session": "desktop", "--desktop-always-allow": "desktop",
});
const runnerEntry = fileURLToPath(new URL("../bin/aiboard-runner-v2.mjs", import.meta.url));
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));

export function parseLauncherArguments(raw: string[]): LauncherArguments {
  const args = [...raw];
  while (args[0] === "--") args.shift();
  const first = args[0];
  if (first !== undefined && (HOME_COMMANDS as readonly string[]).includes(first)) {
    const rest = args.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) return { command: "help", runners: ["runner"], runnerFlags: [] };
    const name = first as HomeCommandName;
    return { command: name, runners: ["runner"], runnerFlags: [], home: parseHomeCommand(name, rest) };
  }
  let command: Command = "start";
  const selected: RunnerKind[] = [];
  while (args[0] && !args[0].startsWith("-")) {
    const name = args[0];
    if (name === "mcp") {
      if (selected.length > 0 || args[1] !== "serve") throw new Error("invalid_arguments: Expected aiboard mcp serve --stdio.");
      args.splice(0, 2);
      command = "mcp";
      break;
    }
    if (name === "remote") {
      if (selected.length > 0) throw new Error("invalid_arguments: Unknown aiboard command. See --help.");
      args.shift();
      command = "remote";
      break;
    }
    if (name === "recover") {
      if (selected.length > 0) throw new Error("invalid_arguments: Unknown aiboard command. See --help.");
      args.shift();
      command = "recover";
      break;
    }
    if (name === "status" || name === "stop" || name === "version") {
      if (selected.length > 0) throw new Error("invalid_arguments: Unknown aiboard command. See --help.");
      args.shift();
      command = name;
      break;
    }
    if (name !== "runner" && name !== "accounts" && name !== "legacy" && name !== "bench" && name !== "all") {
      throw new Error("invalid_arguments: Unknown aiboard command. See --help.");
    }
    args.shift();
    const expanded: RunnerKind[] = name === "all" ? [...RUNNER_KINDS] : [name];
    for (const kind of expanded) {
      if (selected.includes(kind)) throw new Error(`invalid_arguments: Duplicate runner ${kind}.`);
      selected.push(kind);
    }
  }
  const seen = new Set<string>();
  const policyFields = new Set<string>();
  const result: LauncherArguments = { command, runners: selected.length > 0 ? selected : ["runner"], runnerFlags: [], ...(selected.length === 0 ? { defaultSelection: true } : {}) };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (flag === "--help" || flag === "-h") { result.command = "help"; continue; }
    if (["--no-open", "--stdio", "--logout", "--acknowledge-remote-access", "--policy", "--audit", "--yes", "--no-resume"].includes(flag) || Object.hasOwn(POLICY_FLAGS, flag)) {
      if (seen.has(flag)) throw new Error(`invalid_arguments: Duplicate option ${flag}.`);
      seen.add(flag);
    }
    if (flag === "--yes") {
      if (result.command !== "recover") throw new Error("invalid_arguments: --yes applies only to aiboard recover.");
      result.recoverYes = true; continue;
    }
    if (flag === "--no-resume") {
      if (result.command !== "recover") throw new Error("invalid_arguments: --no-resume applies only to aiboard recover.");
      result.recoverNoResume = true; continue;
    }
    if (flag === "--after-windows-reboot") {
      const invocationId = args[++index];
      if (result.command !== "recover" || result.recoverWindowsObservation || !invocationId || !/^inv-[a-f0-9]{64}$/.test(invocationId)) {
        throw new Error("invalid_arguments: --after-windows-reboot requires one exact invocation ID for aiboard recover.");
      }
      result.recoverWindowsObservation = invocationId; continue;
    }
    if (flag === "--confirm-same-windows-installation") {
      if (result.command !== "recover" || result.recoverSameWindowsInstallation) {
        throw new Error("invalid_arguments: --confirm-same-windows-installation applies once to Windows reboot recovery.");
      }
      result.recoverSameWindowsInstallation = true; continue;
    }
    if (result.command === "recover" && !flag.startsWith("-")) {
      if (result.recoverRunId) throw new Error(`invalid_arguments: Unexpected argument ${flag}.`);
      if (!/^[A-Za-z0-9._:-]{1,160}$/.test(flag)) throw new Error(`invalid_arguments: Invalid run ID ${flag}.`);
      result.recoverRunId = flag; continue;
    }
    if (flag === "--no-open") { result.noOpen = true; continue; }
    if (flag === "--stdio") {
      if (result.command !== "mcp" || result.stdio) throw new Error("invalid_arguments: --stdio applies once to mcp serve.");
      result.stdio = true; continue;
    }
    if (flag === "--logout") {
      if (result.command !== "remote") throw new Error("invalid_arguments: --logout applies only to aiboard remote.");
      result.logout = true; continue;
    }
    if (flag === "--acknowledge-remote-access") {
      if (result.command !== "remote") throw new Error("invalid_arguments: --acknowledge-remote-access applies only to aiboard remote.");
      result.acknowledgeRemote = true; continue;
    }
    if (flag === "--policy" || flag === "--audit") {
      if (result.command !== "remote") throw new Error(`invalid_arguments: ${flag} applies only to aiboard remote.`);
      if (flag === "--policy") result.policy = true; else result.audit = true;
      continue;
    }
    if (Object.hasOwn(POLICY_FLAGS, flag)) {
      if (result.command !== "remote") throw new Error(`invalid_arguments: ${flag} applies only to aiboard remote.`);
      const field = POLICY_FLAGS[flag]!;
      if (policyFields.has(field)) throw new Error(`invalid_arguments: Conflicting policy option ${flag}.`);
      policyFields.add(field); result.policyFlags = true; result.runnerFlags.push(flag); continue;
    }
    if (flag === "--limit") {
      if (seen.has(flag)) throw new Error("invalid_arguments: Duplicate option --limit.");
      seen.add(flag);
      const value = args[++index];
      if (!value || !/^[1-9][0-9]*$/.test(value) || Number(value) > 10_000) throw new Error("invalid_arguments: --limit must be an integer from 1 to 10000.");
      result.auditLimit = Number(value); continue;
    }
    if (flag === "--token") throw new Error("invalid_arguments: aiboard uses fresh state and does not accept --token; legacy users should use aiboard-runner-v2.");
    if (!VALUE_FLAGS.has(flag)) throw new Error("invalid_arguments: Unknown launcher option. See --help.");
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`invalid_arguments: Expected a value after ${flag}.`);
    if (seen.has(flag) && !REPEATABLE_FLAGS.has(flag)) throw new Error(`invalid_arguments: Duplicate option ${flag}.`);
    seen.add(flag);
    if (flag === "--project") result.project = value;
    else if (flag === "--state-dir") result.stateDirectory = value;
    else result.runnerFlags.push(flag, value);
  }
  if (result.project && !isAbsolute(result.project)) throw new Error("invalid_arguments: --project must be an absolute path.");
  if (result.stateDirectory && !isAbsolute(result.stateDirectory)) throw new Error("invalid_arguments: --state-dir must be an absolute path.");
  if (result.command === "mcp" && !result.stdio) throw new Error("invalid_arguments: mcp serve requires --stdio.");
  if (result.recoverWindowsObservation || result.recoverSameWindowsInstallation) {
    if (!result.recoverRunId || !result.recoverWindowsObservation || !result.recoverSameWindowsInstallation || result.recoverYes || result.recoverNoResume) {
      throw new Error("invalid_arguments: Offline Windows reboot recovery requires a run ID, --after-windows-reboot <invocationId> and --confirm-same-windows-installation.");
    }
  }
  if (Number(Boolean(result.logout)) + Number(Boolean(result.policy)) + Number(Boolean(result.audit)) > 1 ||
    ((result.logout || result.policy || result.audit) && (result.policyFlags || result.acknowledgeRemote || result.runnerFlags.length > 0)) ||
    (result.auditLimit !== undefined && !result.audit)) throw new Error("invalid_arguments: Conflicting remote options.");
  if (result.command !== "start" && result.command !== "remote" && result.command !== "mcp" && result.runnerFlags.length > 0) throw new Error("invalid_arguments: Runner options apply only when starting a Runner.");
  const relayIndex = result.runnerFlags.indexOf("--relay-url");
  const rootKeys = result.runnerFlags.flatMap((flag, index) => flag === "--relay-root-key" ? [result.runnerFlags[index + 1]!] : []);
  if (relayIndex >= 0 || rootKeys.length) {
    if (result.command !== "remote" || relayIndex < 0) throw new Error("invalid_arguments: Relay options require aiboard remote --relay-url.");
    try { pairingRelayConfiguration(result.runnerFlags[relayIndex + 1]!, rootKeys); }
    catch (error) { throw new Error(`invalid_arguments: ${error instanceof Error ? error.message : "Invalid relay configuration."}`); }
  }
  return result;
}

export function runnerSpawnArguments(identity: LauncherIdentity, stateDirectory: string, flags: string[]): string[] {
  return [runnerEntry, "--project", identity.projectPath, "--state-dir", stateDirectory, "--launcher-ipc", ...flags];
}

interface LauncherRuntime {
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  write?: (message: string) => void;
  /** Color for an injected `write` (tests); the default stdout writer decides from the terminal. */
  color?: boolean;
  confirmNotice?: () => Promise<boolean>;
  confirmRecover?: (prompt: string) => Promise<boolean>;
  spawnRunner?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  spawnPeer?: (kind: RunnerKind, command: string, args: string[], options: SpawnOptions) => ChildProcess;
  openUrl?: (url: string) => void;
  /** Tests: aborting acts as Ctrl+C for a Remote session enabled in a reused Runner. */
  interrupt?: AbortSignal;
  /** Refresh freshly started non-anchor peer pairing tickets if anchor startup exceeds this delay (default 10s). */
  peerTicketRefreshAfterMs?: number;
}

export async function runLauncher(raw: string[], runtime: LauncherRuntime = {}): Promise<void> {
  // Managed-install lifecycle (L2) never starts a Runner and has its own options.
  if (raw[0] === "update") return runUpdateCommand(raw.slice(1));
  if (raw[0] === "uninstall") return runUninstallCommand(raw.slice(1));
  // VF7b (VD-4): the owner's own browser download; it never starts a Runner.
  if (raw[0] === "browser") return await runBrowserCommand(raw.slice(1), runtime.write ? { write: runtime.write } : {});
  if (raw[0] === "doctor") {
    if (raw.length > 1) throw new Error("invalid_arguments: aiboard doctor takes no options.");
    return runDoctorCommand(await readRunnerVersion());
  }
  const args = parseLauncherArguments(raw);
  if (args.home) {
    return await runHomeCommand(args.home, {
      ...(runtime.environment ? { environment: runtime.environment } : {}),
      ...(runtime.platform ? { platform: runtime.platform } : {}),
      ...(runtime.home ? { home: runtime.home } : {}),
      ...(runtime.write ? { write: runtime.write } : {}),
    });
  }
  const startLike = args.command === "start" || args.command === "mcp" || (args.command === "remote" && !args.logout && !args.policy && !args.audit);
  const write = runtime.write ?? ((message: string) => (args.command === "mcp" ? process.stderr : process.stdout).write(message));
  const style = runtime.write
    ? (runtime.color ? terminalStyle(true) : PLAIN_STYLE)
    : styleFor(args.command === "mcp" ? process.stderr : process.stdout, runtime.environment ?? process.env);
  const depth = args.command === "mcp" ? parseMcpDepth((runtime.environment ?? process.env).AIBOARD_MCP_DEPTH) : 0;
  if (args.command === "mcp" && depth >= LOCAL_MCP_DEPTH_LIMIT) throw new Error("local_mcp_recursion_limit: MCP nesting limit is 2.");
  const version = await readRunnerVersion();
  if (args.command === "version") { write(`AIBoard Runner V2 ${version}\n`); return; }
  if (args.command === "help") { write(help()); return; }

  const identity = await projectIdentity(args.project ?? runtime.cwd ?? process.cwd());
  const environment = runtime.environment ?? process.env;
  const home = runtime.home ?? homedir();
  const requestedState = args.stateDirectory ?? projectDataDirectory(identity.projectKey, {
    platform: runtime.platform ?? process.platform, environment, home,
  });
  const windowsDefault = process.platform === "win32" && !args.stateDirectory
    ? { home, localAppData: environment.LOCALAPPDATA ?? "" }
    : undefined;
  const devicePath = args.command === "remote"
    ? remoteDeviceDirectory({ platform: runtime.platform ?? process.platform, environment, home }) : undefined;
  const flagValue = (flag: string) => {
    const index = args.runnerFlags.indexOf(flag);
    return index < 0 ? undefined : args.runnerFlags[index + 1];
  };
  const roots = devicePath ? await resolveRunnerOwnedRoots({
    projectPath: identity.projectPath,
    stateDirectory: requestedState,
    deviceDirectory: devicePath,
    extensionsHome: flagValue("--extensions-home") ?? join(home, ".aiboard", "runner-extensions"),
    ...(flagValue("--capabilities-config") ? { capabilitiesConfigPath: flagValue("--capabilities-config") } : {}),
    location: { platform: runtime.platform ?? process.platform, environment, home },
  }) : undefined;
  const nestedState = { allowNestedRunnerState: roots?.nested === true };
  // One remote device per user (D9): custody lives beside, not inside, the per-project state.
  const deviceDirectory = devicePath
    ? await prepareUserDirectory(identity.projectPath,
      devicePath,
      process.platform === "win32" ? { home, localAppData: environment.LOCALAPPDATA ?? "" } : undefined,
      nestedState)
    : undefined;
  if (args.command === "remote" && args.logout) {
    const deviceStore = new RemoteDeviceStore(deviceDirectory!);
    const present = deviceStore.loadSession() !== undefined;
    deviceStore.logout();
    write(present
      ? "Remote device logged out. The saved session was cleared; the device key was retained. Run `aiboard remote` to pair again, with any account.\n"
      : "Remote device logged out. No saved session was present.\n");
    return;
  }
  await assertWindowsStatePath(requestedState, windowsDefault);
  const prospective = await canonicalFuturePath(requestedState);
  if (!args.stateDirectory && !nestedState.allowNestedRunnerState) {
    assertDefaultStateOutsideProject(identity.projectPath, prospective, await realpath(home).catch(() => home), runtime.platform ?? process.platform);
  }
  assertExternalState(identity.projectPath, prospective, nestedState);
  if (args.command === "remote" && (args.policy || args.audit)) {
    try {
      await stat(prospective);
      await prepareStateDirectory(identity.projectPath, requestedState, identity, windowsDefault, nestedState);
      await assertProjectBinding(prospective, identity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await showRemoteLocalState(prospective, deviceDirectory!, args, write);
    return;
  }
  if (!startLike) {
    try { await stat(prospective); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (args.command === "stop") throw new Error("instance_not_running: No Runner is running for this project.");
      write("No Runner is running for this project.\n"); return;
    }
  }
  const stateDirectory = await prepareStateDirectory(identity.projectPath, requestedState, identity, windowsDefault, nestedState);
  let releaseDiscovery = await acquireDiscoveryLock(stateDirectory);
  let child: ChildProcess | undefined;
  let started = false;
  let remoteOnlyActive = roots?.nested === true;
  const freshChildren: ChildProcess[] = [];
  const freshKinds = new Set<RunnerKind>();
  /** The account runner a plain `aiboard` adds on its own (not one the user named). */
  let implicitAccounts: ChildProcess | undefined;
  /** Each fresh child's close, observed from spawn on: a close listener added later would miss an early exit. */
  const closedByChild = new Map<ChildProcess, Promise<{ code: number | null; signal: NodeJS.Signals | null }>>();
  const ownedKeys: Buffer[] = [];
  /** Set when the Runner reports a revoke it persisted; after a clean stop, the launcher runs again to pair a new key. */
  let rePairRequested = false;
  try {
    await assertProjectBinding(stateDirectory, identity);
    if (args.command === "recover" && args.recoverWindowsObservation && args.recoverSameWindowsInstallation && args.recoverRunId) {
      const { retireInterruptedWindowsObservation } = await import("./subprocess-runtime.js");
      const proof = await retireInterruptedWindowsObservation({
        stateDirectory, runId: args.recoverRunId, invocationId: args.recoverWindowsObservation, sameInstallationConfirmed: true,
      });
      write(`Windows full boot verified at ${proof.bootStartedAt} (System event ${proof.bootRecordId}). The interrupted command was retired with its exit outcome unknown. Start the Runner and resume the saved Build.\n`);
      return;
    }
    if (args.command === "remote") {
      const deviceStore = new RemoteDeviceStore(deviceDirectory!);
      const probe = deviceStore.acquireOwnerLock();
      if (probe) probe();
      else {
        const owner = deviceStore.activeOwnerProject();
        if (owner !== identity.projectPath) {
          throw new Error(`remote_already_active: Remote access is already active${owner ? ` for ${owner}` : ""}; stop that Runner first.`);
        }
      }
      if (!deviceStore.noticeAcknowledged()) {
        write(style.yellow(REMOTE_FIRST_RUN_NOTICE) + "\n");
        const accepted = args.acknowledgeRemote === true || (runtime.confirmNotice ? await runtime.confirmNotice() : false);
        if (!accepted) throw new Error("remote_notice_required: Review the notice above, then rerun with --acknowledge-remote-access to accept whole-machine remote access.");
        deviceStore.acknowledgeNotice();
      }
      if (!args.runnerFlags.includes("--remote")) args.runnerFlags.push("--remote", "--remote-device-dir", deviceDirectory!);
      // Without --relay-url, Remote uses the hosted AIBoard relay (pinned in remote-relay-roots.ts).
      if (!args.runnerFlags.includes("--relay-url")) args.runnerFlags.push("--relay-url", DEFAULT_REMOTE_RELAY_URL);
    }
    const recorded = await readInstance(stateDirectory);
    if (recorded) assertInstanceIdentity(recorded, identity);
    const peerRecords = await readPeerInstances(stateDirectory, identity);

    if (!startLike) {
      if (!recorded && peerRecords.length === 0) {
        const freeLifetime = tryAcquireLock(stateDirectory, "lifetime");
        if (freeLifetime) {
          freeLifetime();
          if (args.command === "status") { write("No Runner is running for this project.\n"); return; }
          throw new Error("instance_not_running: No Runner is running for this project.");
        }
        throw new Error("instance_unverified: A Runner may still be starting or closing; retry after it settles.");
      }
      const probe = tryAcquireLock(stateDirectory, "lifetime");
      const v2Stale = probe !== null;
      if (probe) probe();
      if (args.command === "status") {
        const lines: string[] = [];
        if (recorded && !v2Stale) {
          const key = await readControlKey(stateDirectory);
          ownedKeys.push(key);
          const status = await requestLauncherControl(recorded, key, "status").catch(() => {
            throw new Error("instance_unverified: The recorded Runner cannot be verified; no process was stopped.");
          });
          lines.push(describe(recorded, status.healthy ? "running" : "unhealthy", "runner", style));
          if (status.quarantinedBuilds && status.quarantinedBuilds.length > 0) {
            lines.push(formatQuarantinedBuildsWarning(status.quarantinedBuilds, style));
          }
        }
        for (const peer of peerRecords) {
          const key = await readPeerControlKey(stateDirectory, peer.kind).catch(() => undefined);
          if (!key) {
            if (pidAlive(peer.pid)) {
              throw new Error("instance_unverified: A recorded Runner cannot be verified; no process was stopped.");
            }
            continue;
          }
          ownedKeys.push(key);
          const status = await requestLauncherControl(peer, key, "status").catch(() => undefined);
          if (!status) {
            if (pidAlive(peer.pid)) {
              throw new Error("instance_unverified: A recorded Runner cannot be verified; no process was stopped.");
            }
            continue;
          }
          lines.push(describe(peer, status.healthy ? "running" : "unhealthy", peer.kind, style));
        }
        const remoteLine = await remoteStatusLine(stateDirectory);
        if (remoteLine) lines.push(remoteLine);
        write(lines.length > 0 ? lines.join("") : "No Runner is running for this project.\n");
        return;
      }
      if (args.command === "recover") {
        if (!recorded || v2Stale) {
          throw new Error("instance_not_running: No Runner is running for this project. Start `aiboard` first, then run `aiboard recover` (or recover directly in the AI Board UI).");
        }
        const key = await readControlKey(stateDirectory);
        ownedKeys.push(key);
        let targetRunId = args.recoverRunId;
        if (!targetRunId) {
          const listed = await requestLauncherOwnerRecovery(recorded, key, { action: "owner_recovery_list" });
          const runs = listed.quarantinedBuilds ?? [];
          if (runs.length === 0) {
            write("No paused Builds require owner process recovery.\n");
            return;
          }
          if (runs.length > 1) {
            write("Multiple paused Builds require owner process recovery. Specify one:\n");
            for (const entry of runs) {
              write(`  aiboard recover ${entry.runId}  (${entry.processCount} unverified process${entry.processCount === 1 ? "" : "es"})\n`);
            }
            return;
          }
          targetRunId = runs[0]!.runId;
        }
        const inspected = await requestLauncherOwnerRecovery(recorded, key, {
          action: "owner_recovery_inspect",
          runId: targetRunId,
        });
        const snapshot = inspected.ownerRecovery;
        if (!snapshot || (!snapshot.quarantined && snapshot.blockers.length === 0)) {
          write(`Build ${targetRunId} does not require owner process recovery.\n`);
          return;
        }
        write(`${style.yellow("Process Recovery Required:")} Build ${targetRunId}\n`);
        if (snapshot.reason) write(`${snapshot.reason}\n`);
        for (const blocker of snapshot.blockers) {
          const cmd = redactSensitiveText([blocker.command, ...blocker.args].join(" "), 300)
            .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
          const stateLabel = blocker.recoverableByOwner
            ? style.green("not running")
            : style.yellow("STILL RUNNING");
          write(`  - ${blocker.processId}: ${cmd}\n`);
          write(`    PID: ${blocker.pid ?? "n/a"} | Supervisor PID: ${blocker.supervisorPid ?? "n/a"} | Status: ${stateLabel}\n`);
          if (blocker.blockReason) {
            const safeReason = redactSensitiveText(blocker.blockReason, 300)
              .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
            write(`    Blocker: ${safeReason}\n`);
          }
        }
        const stillAlive = snapshot.blockers.filter((item) => !item.recoverableByOwner);
        if (stillAlive.length > 0) {
          throw new Error(
            `process_still_alive: ${stillAlive.length} process${stillAlive.length === 1 ? " is" : "es are"} still running on this machine. Stop ${stillAlive.map((item) => `PID ${item.supervisorAlive ? (item.supervisorPid ?? "unknown") : (item.pid ?? "unknown")}`).join(", ")} and rerun \`aiboard recover ${targetRunId}\`.`,
          );
        }
        const resumeAfter = args.recoverNoResume !== true;
        if (!args.recoverYes) {
          const prompt = `Confirm ${snapshot.blockers.length === 1 ? "this process is" : "these processes are"} stopped and ${resumeAfter ? "resume" : "unlock"} Build ${targetRunId}? [y/N] `;
          let confirmed = false;
          if (runtime.confirmRecover) {
            confirmed = await runtime.confirmRecover(prompt);
          } else if (process.stdin.isTTY) {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              const answer = (await rl.question(prompt)).trim().toLowerCase();
              confirmed = answer === "y" || answer === "yes";
            } finally {
              rl.close();
            }
          } else {
            throw new Error(`recovery_confirmation_required: Interactive confirmation is required, or rerun with: aiboard recover ${targetRunId} --yes${resumeAfter ? "" : " --no-resume"}`);
          }
          if (!confirmed) {
            write("Recovery cancelled. Build remains paused.\n");
            return;
          }
        }
        const ack = await requestLauncherOwnerRecovery(recorded, key, {
          action: "owner_recovery_acknowledge",
          runId: targetRunId,
          items: snapshot.blockers.map((item) => ({ processId: item.processId, fingerprint: item.fingerprint })),
          reason: "Owner confirmed dead supervisor process via aiboard recover CLI.",
          resume: resumeAfter,
        });
        const result = ack.ownerRecoveryResult;
        if (!result || !result.recovered) {
          throw new Error(`process_cleanup_unverified: Build ${targetRunId} still has ${result?.remaining.length ?? "unverified"} remaining process blocker(s).`);
        }
        write(
          `${style.green("Recovered:")} Build ${targetRunId} (${result.acknowledgedProcessIds.length} process${result.acknowledgedProcessIds.length === 1 ? "" : "es"} settled)${result.resumed ? " and resumed." : " (kept paused)."}\n`,
        );
        return;
      }
      // stop: verify every recorded runner before stopping any of them.
      if (recorded && v2Stale && peerRecords.length === 0) {
        throw new Error("instance_stale: The recorded Runner is no longer running; no process was stopped.");
      }
      let v2Key: Buffer | undefined;
      const peerKeys = new Map<RunnerKind, Buffer>();
      if (recorded && !v2Stale) {
        v2Key = await readControlKey(stateDirectory);
        ownedKeys.push(v2Key);
        await requestLauncherControl(recorded, v2Key, "status").catch(() => {
          throw new Error("instance_unverified: The recorded Runner cannot be verified; no process was stopped.");
        });
      }
      for (const peer of peerRecords) {
        const key = await readPeerControlKey(stateDirectory, peer.kind);
        ownedKeys.push(key);
        peerKeys.set(peer.kind, key);
        await requestLauncherControl(peer, key, "status").catch(() => {
          throw new Error("instance_unverified: A recorded Runner cannot be verified; no process was stopped.");
        });
      }
      if (recorded && !v2Stale && v2Key) {
        await requestLauncherControl(recorded, v2Key, "stop");
        const releasedLifetime = await waitForLifetimeRelease(stateDirectory);
        try { await clearStaleInstance(stateDirectory, identity); } finally { releasedLifetime(); }
      } else if (recorded && v2Stale) {
        await clearStaleInstance(stateDirectory, identity);
      }
      for (const peer of peerRecords) {
        await requestLauncherControl(peer, peerKeys.get(peer.kind)!, "stop").catch(() => undefined);
        await waitForControlDown(peer);
        await removePeerInstance(stateDirectory, peer, identity);
      }
      write("Runner stopped.\n");
      return;
    }

    // A plain `aiboard` also runs the account runner beside Runner V2: one command, one pairing, one Ctrl+C.
    // (A caller that injects only the Runner spawner, such as a test, keeps the Runner alone.)
    const withAccounts = args.defaultSelection === true && args.command === "start" &&
      (runtime.spawnPeer !== undefined || (runtime.spawnRunner === undefined && existsSync(peerEntries.accounts)));
    const selected: RunnerKind[] = withAccounts ? [...args.runners, "accounts"] : args.runners;
    const anchorKind: RunnerKind = selected.includes("runner") ? "runner" : selected[0]!;
    const instances = new Map<RunnerKind, LauncherInstance>();
    const tickets = new Map<RunnerKind, { code: string; digest: string }>();
    const freshPeerReadyAt = new Map<RunnerKind, number>();
    const reused = new Set<RunnerKind>();
    const diagnostics: string[] = [];
    let diagnosticBytes = 0;
    let diagnosticLineBuffer = "";
    let v2Token = "";
    const captureDiagnostics = (chunk: Buffer) => {
      const rawText = chunk.toString("utf8");
      if (diagnosticBytes < 262_144) {
        const text = rawText.slice(0, 262_144 - diagnosticBytes);
        diagnosticBytes += text.length;
        diagnostics.push(text);
      }
      // Surface live Runner 5xx diagnostics immediately (redacted) instead of hiding them until exit.
      diagnosticLineBuffer += rawText;
      const lines = diagnosticLineBuffer.split(/\r?\n/);
      diagnosticLineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (/^\[runner\] /.test(line) || /^  +- /.test(line)) {
          const safe = redact(line, [
            v2Token,
            ...[...tickets.values()].flatMap((ticket) => [ticket.code, ticket.digest]),
          ]);
          if (safe) process.stderr.write(`${safe}\n`);
        }
      }
    };

    // Non-V2 runners first (anchor last), so the anchor learns every peer.
    const peerOrder: RunnerKind[] = [
      ...selected.filter((entry) => entry !== "runner" && entry !== anchorKind),
      ...(anchorKind !== "runner" ? [anchorKind] : []),
    ];
    for (const kind of peerOrder) {
      const existing = peerRecords.find((peer) => peer.kind === kind);
      if (existing) {
        const key = await readPeerControlKey(stateDirectory, kind).catch(() => {
          throw new Error("instance_unverified: A recorded Runner cannot be verified; no process was stopped.");
        });
        ownedKeys.push(key);
        const healthy = await requestLauncherControl(existing, key, "status").then((value) => value.healthy).catch(() => false);
        if (healthy) {
          instances.set(kind, existing);
          tickets.set(kind, createLocalPairTicket(existing.instanceId));
          reused.add(kind);
          continue;
        }
        if (pidAlive(existing.pid)) throw new Error("instance_unverified: A recorded Runner cannot be verified; no process was stopped.");
        await removePeerInstance(stateDirectory, existing, identity, { stale: true });
      }
      const port = await freePort();
      const instanceId = randomBytes(16).toString("hex");
      const ticket = createLocalPairTicket(instanceId);
      tickets.set(kind, ticket);
      const key = await createPeerControlKey(stateDirectory, kind);
      ownedKeys.push(key);
      const spawned = spawnPeerRunner(kind as Exclude<RunnerKind, "runner">, {
        runtime, identity, stateDirectory, port, instanceId, ticket,
        controlKey: key.toString("hex"), version,
        peers: kind === anchorKind ? peerListFor(anchorKind, selected, instances, tickets) : [],
        captureDiagnostics,
      });
      closedByChild.set(spawned.child, spawned.closed);
      const optional = withAccounts && kind === "accounts";
      if (!optional) child ??= spawned.child;
      else implicitAccounts = spawned.child;
      freshChildren.push(spawned.child);
      freshKinds.add(kind);
      // A failed handshake of the optional account runner is an early exit too, never an aborted start.
      const instance = await Promise.race(optional ? [
        spawned.ready.catch(() => undefined),
        spawned.closed.then(() => undefined, () => undefined),
      ] : [
        spawned.ready,
        spawned.closed.then(() => undefined),
      ]);
      if (!instance && optional) {
        // The implicit account runner is a convenience: its early exit leaves Runner V2 starting alone.
        if (spawned.child.exitCode === null && spawned.child.signalCode === null) spawned.child.kill();
        freshChildren.splice(freshChildren.indexOf(spawned.child), 1);
        freshKinds.delete(kind);
        tickets.delete(kind);
        selected.splice(selected.indexOf(kind), 1);
        await removeOwnedControlKey(peerControlKeyPath(stateDirectory, kind), controlKeyHash(key));
        write(`${style.yellow("Warning:")} The account runner did not start, so ChatGPT, GitHub Copilot and NVIDIA accounts are unavailable. Run \`aiboard accounts\` to see why.\n`);
        continue;
      }
      if (!instance) throw new Error("runner_start_failed: A selected Runner exited before it became ready.");
      if (instance.instanceId !== instanceId || instance.pid !== spawned.child.pid || instance.port !== port) {
        throw new Error("instance_unverified: Runner startup identity does not match its child handle.");
      }
      instances.set(kind, { ...instance, controlKeyHash: controlKeyHash(key) });
      freshPeerReadyAt.set(kind, Date.now());
    }

    let v2Child: ChildProcess | undefined;
    let v2Closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
    /** Set when `aiboard remote` reuses a healthy Runner whose Remote is off: turn it on in that Runner. */
    let inPlaceRemote: RemoteEnableSettings | undefined;
    /** Reported by a freshly started Runner V2 that found no usable Git (Build and ToolBench are off). */
    let gitUnavailable: { code: GitUnavailableCode; reason?: string } | undefined;
    let buildPathProblem: string | undefined;
    let quarantinedBuilds: readonly OwnerProcessRecoverySummary[] = [];
    if (selected.includes("runner")) {
      let reuseV2 = false;
      const freeLifetime = tryAcquireLock(stateDirectory, "lifetime");
      if (!freeLifetime) {
        if (!recorded) throw new Error("instance_unverified: A Runner may still be starting or closing; retry after it settles.");
        const key = await readControlKey(stateDirectory);
        ownedKeys.push(key);
        try {
          const status = await requestLauncherControl(recorded, key, "status").catch(() => {
            throw new Error("instance_unverified: The recorded Runner cannot be verified; no process was stopped.");
          });
          if (status.healthy) {
            const restart = () => `Run \`${launcherCommand(["stop", ...locationArguments(args)])}\`, then run \`${launcherCommand(raw)}\` again.`;
            if (args.command === "remote" && args.policyFlags) {
              throw new Error(`remote_policy_requires_restart: A Runner is already running for this project and policy flags apply only when it starts. ${restart()}`);
            }
            if (args.command === "remote" && roots?.nested && !status.remoteOnly) {
              throw new Error(`remote_restart_required: This folder needs a remote-only Runner, and the running Runner is not one. ${restart()}`);
            }
            if (args.command === "remote" && status.remoteActive === undefined) {
              throw new Error(`remote_restart_required: The running Runner cannot turn Remote on in place. ${restart()}`);
            }
            if (args.command === "remote") remoteOnlyActive = status.remoteOnly === true;
            if (args.command === "remote" && status.remoteActive === false) {
              // Exactly the relay settings a spawned Runner would receive in its --remote flags.
              inPlaceRemote = {
                deviceDirectory: flagValue("--remote-device-dir")!,
                ...(flagValue("--relay-url") !== undefined ? { relayUrl: flagValue("--relay-url")! } : {}),
                relayRootKeys: args.runnerFlags.flatMap((flag, index) => flag === "--relay-root-key" ? [args.runnerFlags[index + 1]!] : []),
              };
            }
            reuseV2 = true;
            if (status.quarantinedBuilds && status.quarantinedBuilds.length > 0) {
              quarantinedBuilds = status.quarantinedBuilds;
            }
            instances.set("runner", recorded);
            if (args.command !== "mcp") tickets.set("runner", createLocalPairTicket(recorded.instanceId));
            reused.add("runner");
          } else {
            await requestLauncherControl(recorded, key, "stop");
            const releasedLifetime = await waitForLifetimeRelease(stateDirectory);
            try { await clearStaleInstance(stateDirectory, identity); } finally { releasedLifetime(); }
          }
        } finally { key.fill(0); }
      } else {
        try { await clearStaleInstance(stateDirectory, identity); } finally { freeLifetime(); }
      }
      if (!reuseV2) {
        const key = await createControlKey(stateDirectory);
        ownedKeys.push(key);
        v2Token = randomBytes(32).toString("hex");
        const instanceId = randomBytes(16).toString("hex");
        const ticket = args.command === "mcp" ? undefined : createLocalPairTicket(instanceId);
        if (ticket) tickets.set("runner", ticket);
        const handshake: LauncherHandshake = {
          type: "aiboard-launcher-init", token: v2Token, controlKey: key.toString("hex"), instanceId,
          ...(ticket ? { pairDigest: ticket.digest, peers: peerListFor("runner", selected, instances, tickets) } : {}), identity, stateDirectory, version,
        };
        const spawnRunner = runtime.spawnRunner ?? spawn;
        v2Child = spawnRunner(process.execPath, runnerSpawnArguments(identity, stateDirectory, args.runnerFlags), {
          stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
        });
        child = v2Child;
        freshChildren.push(v2Child);
        freshKinds.add("runner");
        v2Child.stderr?.on("data", captureDiagnostics);
        v2Child.stdout?.resume();
        v2Closed = childClose(v2Child);
        closedByChild.set(v2Child, v2Closed);
        let childReadyDetached = false;
        if (args.command === "remote") {
          // Lives for the whole session (childReady detaches at ready): lost / reconnected / revoked reach the terminal.
          const notices = createRemoteStateNotices();
          v2Child.on("message", (message: unknown) => {
            if (typeof message !== "object" || message === null) return;
            const { type, state, reasonCode, persisted } = message as Record<string, unknown>;
            // Until ready, childReady shows notices; afterwards only this listener can (a dashboard approval answer, say).
            if (type === "aiboard-remote-notice" && childReadyDetached) showRemoteMessage(message as Record<string, unknown>, write, undefined, style);
            if (type !== REMOTE_STATE_MESSAGE) return;
            if (state === "revoked" && persisted === true) {
              // The next start rotates the identity and pairs (tested path); stop this Runner cleanly, then run again.
              if (!rePairRequested) {
                rePairRequested = true;
                write(stampRemoteNotice(REMOTE_REPAIR_NOTICE));
                if (v2Child?.connected) v2Child.send({ type: "aiboard-launcher-stop" });
              }
              return;
            }
            const line = notices(state, reasonCode);
            if (line) write(stampRemoteNotice(line));
          });
        }
        const ready = childReady(v2Child, handshake, (message) => showRemoteMessage(message, write, args.noOpen ? undefined : remoteUrlOpener(runtime), style),
          (code, reason) => { gitUnavailable = { code, ...(reason ? { reason } : {}) }; }, (problem) => { buildPathProblem = problem; },
          (quarantined) => { quarantinedBuilds = quarantined; });
        void ready.then(() => { childReadyDetached = true; }, () => undefined);
        const instance = await Promise.race([
          ready.catch((error: unknown) => {
            const raw = error instanceof Error ? error.message : String(error);
            const safe = redact(raw, [v2Token, ...[...tickets.values()].flatMap((ticket) => [ticket.code, ticket.digest])]).slice(0, 4_000);
            throw new Error(safe);
          }),
          v2Closed.then(() => {
            // The Runner's own error is the only diagnosis of an early exit; show it with launcher secrets redacted.
            const detail = redact(diagnostics.join(""), [v2Token, ...[...tickets.values()].flatMap((ticket) => [ticket.code, ticket.digest])]).slice(-4_000);
            throw new Error(`runner_start_failed: Runner exited before it became ready.${detail ? `\n${detail}` : ""}`);
          }),
        ]);
        if (instance.instanceId !== instanceId || instance.pid !== v2Child.pid || instance.version !== version) {
          throw new Error("instance_unverified: Runner startup identity does not match its child handle.");
        }
        assertInstanceIdentity(instance, identity);
        const unexpectedlyFree = tryAcquireLock(stateDirectory, "lifetime");
        if (unexpectedlyFree) { unexpectedlyFree(); throw new Error("instance_unverified: Runner did not retain its lifetime lock."); }
        if (!(await requestLauncherControl(instance, key, "status")).healthy) throw new Error("runner_start_failed: Runner did not pass its health check.");
        const ownedInstance = { ...instance, controlKeyHash: controlKeyHash(key) };
        await writeInstance(stateDirectory, ownedInstance);
        instances.set("runner", ownedInstance);
      }
    }

    // Anchor peers are registered first, then the anchor with its peer list.
    // On slow starts (e.g. Windows cold boot of runner-v2), freshly spawned non-anchor
    // peers (like accounts) already began their 120s ticket lifetime before the anchor
    // finished booting. Refresh any aged fresh peer ticket and push the synchronized
    // peer list to the anchor so every peer gets a full pairing window from print time.
    const peerRefreshThresholdMs = runtime.peerTicketRefreshAfterMs ?? 10_000;
    let refreshedFreshPeer = false;
    if (args.command !== "mcp") {
      for (const kind of selected) {
        if (kind === anchorKind) continue;
        const freshReadyAt = freshPeerReadyAt.get(kind);
        const needsFreshRefresh =
          freshKinds.has(kind) &&
          freshReadyAt !== undefined &&
          Date.now() - freshReadyAt >= peerRefreshThresholdMs;
        if (!reused.has(kind) && !needsFreshRefresh) continue;
        const instance = instances.get(kind)!;
        if (needsFreshRefresh) {
          tickets.set(kind, createLocalPairTicket(instance.instanceId));
          refreshedFreshPeer = true;
        }
        const key = kind === "runner"
          ? await readControlKey(stateDirectory)
          : await readPeerControlKey(stateDirectory, kind);
        ownedKeys.push(key);
        try {
          await requestLauncherControl(instance, key, "pair", tickets.get(kind)!.digest);
        } finally { key.fill(0); }
      }
      const anchorPeers = peerListFor(anchorKind, selected, instances, tickets);
      if (reused.has(anchorKind) || refreshedFreshPeer) {
        const anchorInstance = instances.get(anchorKind)!;
        if (refreshedFreshPeer && !reused.has(anchorKind)) {
          tickets.set(anchorKind, createLocalPairTicket(anchorInstance.instanceId));
        }
        const key = anchorKind === "runner"
          ? await readControlKey(stateDirectory)
          : await readPeerControlKey(stateDirectory, anchorKind);
        ownedKeys.push(key);
        try {
          await requestLauncherControl(anchorInstance, key, "pair", tickets.get(anchorKind)!.digest, anchorPeers);
        } finally { key.fill(0); }
      }
    }
    if (inPlaceRemote) {
      // Still under the discovery lock: a refusal leaves the Runner running exactly as it was, without Remote.
      const key = await readControlKey(stateDirectory);
      ownedKeys.push(key);
      await requestLauncherRemote(instances.get("runner")!, key, { action: "remote_enable", settings: inPlaceRemote });
    }
    const remainingPeers = [
      ...peerRecords.filter((peer) => !selected.includes(peer.kind)),
      ...selected.filter((kind) => kind !== "runner").map((kind) => ({ ...(instances.get(kind)!), kind })),
    ];
    if (remainingPeers.length > 0) await writePeerInstances(stateDirectory, remainingPeers);
    else if (peerRecords.length > 0) await clearPeerInstances(stateDirectory);

    started = true;
    releaseDiscovery();
    releaseDiscovery = () => undefined;
    if (args.command === "mcp") {
      const instance = instances.get("runner")!;
      const key = await readControlKey(stateDirectory);
      let session: Awaited<ReturnType<typeof openLauncherMcpSession>>;
      try { session = await openLauncherMcpSession(instance, key, depth); } finally { key.fill(0); }
      const stop = () => session.close();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try { await serveLocalStdioMcp({ port: instance.port, token: session.token, closed: session.closed }); }
      finally {
        process.off("SIGINT", stop); process.off("SIGTERM", stop); session.close();
        for (const fresh of freshChildren) if (fresh.connected) fresh.send({ type: "aiboard-launcher-stop" });
      }
    } else {
      for (const kind of selected) {
        const state = freshKinds.has(kind) ? "running" : "already running";
        write(args.command === "remote" ? describeForRemote(instances.get(kind)!, state, kind, style) : describe(instances.get(kind)!, state, kind, style));
      }
      if (gitUnavailable) write(`${style.yellow("Warning:")} ${gitUnavailableNotice(gitUnavailable.code, runtime.platform ?? process.platform, gitUnavailable.reason)}\n`);
      if (buildPathProblem) write(`${style.yellow("Warning:")} ${buildPathProblem}\n`);
      if (quarantinedBuilds.length > 0) write(formatQuarantinedBuildsWarning(quarantinedBuilds, style));
      if (args.command === "remote" && remoteOnlyActive) write("Remote-only: Build and Chat are unavailable when started from a folder that contains AIBoard state.\n");
      const orderedPorts = [instances.get(anchorKind)!.port, ...selected.filter((kind) => kind !== anchorKind).map((kind) => instances.get(kind)!.port)];
      // `aiboard remote` is for ChatGPT/Claude: the local web UI link is offered but not opened, so the browser shows only the relay page.
      if (args.command !== "remote") showPairing(tickets.get(anchorKind)!.code, orderedPorts, args.noOpen === true, write, runtime, style);
      else if (!remoteOnlyActive) write(`${style.dim("Optional: to also use AI Board's Build mode in a browser on this computer, open:")}\n${style.cyan(connectUrl(tickets.get(anchorKind)!.code, orderedPorts))}\n`);
    }
    if (inPlaceRemote) {
      write("Remote: on in this Runner. Ctrl+C turns Remote off and leaves the Runner running.\n");
      await runInPlaceRemote({ instance: instances.get("runner")!, stateDirectory, settings: inPlaceRemote, noOpen: args.noOpen === true, write, runtime, style });
      return;
    }
    if (freshChildren.length === 0) return;

    let interrupted = false;
    const requestStop = () => {
      for (const fresh of freshChildren) if (fresh.connected) fresh.send({ type: "aiboard-launcher-stop" });
    };
    const onInterrupt = () => { interrupted = true; requestStop(); };
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", requestStop);
    const approvals = new AbortController();
    let approvalWork: Promise<void> | undefined;
    if (args.command === "remote" && process.stdin.isTTY) {
      const key = await readControlKey(stateDirectory);
      approvalWork = runTerminalApprovals(instances.get("runner")!, key, write, approvals.signal, onInterrupt)
        .finally(() => key.fill(0));
    }
    const closedPromises = freshChildren.map((fresh) => (closedByChild.get(fresh) ?? childClose(fresh)).catch(() => ({ code: null, signal: null })));
    let firstSettled = false;
    freshChildren.forEach((fresh, index) => {
      void closedPromises[index]!.then(() => {
        if (firstSettled) return;
        // The implicit account runner going away leaves Runner V2 running; any other exit ends the session.
        if (fresh === implicitAccounts) {
          write(`${style.yellow("Warning:")} The account runner stopped; ChatGPT, GitHub Copilot and NVIDIA accounts are unavailable until aiboard restarts.\n`);
          // Its record would otherwise make `aiboard status` / `aiboard stop` refuse an unverifiable peer.
          const mine = instances.get("accounts");
          void (async () => {
            const release = await acquireDiscoveryLock(stateDirectory);
            try {
              for (const record of await readPeerInstances(stateDirectory, identity)) {
                if (record.kind === "accounts" && record.instanceId === mine?.instanceId) await removePeerInstance(stateDirectory, record, identity);
              }
            } finally { release(); }
          })().catch(() => undefined);
          return;
        }
        firstSettled = true; requestStop();
      });
    });
    try {
      const results = await Promise.all(closedPromises);
      const v2Result = v2Child ? results[freshChildren.indexOf(v2Child)] : undefined;
      // Ctrl+C or an unclean Runner exit wins over the re-pair restart.
      if (interrupted || v2Result?.code || v2Result?.signal) rePairRequested = false;
      if (v2Result?.code) process.exitCode = v2Result.code;
      else if (interrupted) process.exitCode = 130;
      if (v2Result?.signal) process.exitCode = 1;
      if ((v2Result?.code && v2Result.code !== 130) || v2Result?.signal) {
        const detail = redact(diagnostics.join(""), [v2Token, ...[...tickets.values()].map((ticket) => ticket.code), ...[...tickets.values()].map((ticket) => ticket.digest)]);
        if (detail) process.stderr.write(`${detail}\n`);
      }
    } finally {
      approvals.abort();
      await approvalWork;
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", requestStop);
    }
    const release = await acquireDiscoveryLock(stateDirectory);
    try {
      if (freshKinds.has("runner")) {
        const free = tryAcquireLock(stateDirectory, "lifetime");
        if (free) {
          try {
            const current = await readInstance(stateDirectory);
            const mine = instances.get("runner");
            if (current && mine && current.instanceId === mine.instanceId) await clearStaleInstance(stateDirectory, identity);
          } finally { free(); }
        }
      }
      const currentPeers = await readPeerInstances(stateDirectory, identity);
      for (const peer of currentPeers) {
        if (freshKinds.has(peer.kind) && instances.get(peer.kind)?.instanceId === peer.instanceId) {
          await removePeerInstance(stateDirectory, peer, identity);
        }
      }
    } finally { release(); }
  } catch (error) {
    for (const fresh of freshChildren) if (fresh.connected) fresh.disconnect();
    const detail = redact(diagnosticsSafe(error), []);
    void detail;
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    for (const key of ownedKeys) key.fill(0);
    releaseDiscovery();
    if (child?.connected && !started) child.disconnect();
  }
  if (rePairRequested) await runLauncher(raw.includes("--no-open") ? raw : [...raw, "--no-open"], runtime);
}

async function readRunnerVersion(): Promise<string> {
  const metadata: unknown = JSON.parse(await readFile(packagePath, "utf8"));
  return typeof metadata === "object" && metadata !== null && "version" in metadata && typeof metadata.version === "string" ? metadata.version : "unknown";
}

async function runTerminalApprovals(instance: LauncherInstance, key: Buffer, write: (message: string) => void,
  signal: AbortSignal, interrupt: () => void): Promise<void> {
  const pause = () => new Promise<void>((resolve) => {
    const timer = setTimeout(done, 1_000);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
  while (!signal.aborted) {
    try {
      const request = (await requestLauncherApproval(instance, key)).approval;
      if (!request) { await pause(); continue; }
      const promptAbort = new AbortController();
      const abort = () => promptAbort.abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        const prompted = promptCommandApproval(request, process.stdin, write, promptAbort.signal, interrupt);
        let answer: boolean | undefined;
        while (!signal.aborted) {
          const result = await Promise.race([
            prompted.then((value) => ({ done: true as const, value })),
            pause().then(() => ({ done: false as const })),
          ]);
          if (result.done) { answer = result.value; break; }
          const current = (await requestLauncherApproval(instance, key)).approval;
          if (!current || current.summary.jobId !== request.summary.jobId || current.nonce !== request.nonce) {
            promptAbort.abort();
            await prompted;
            break;
          }
        }
        if (answer !== undefined && !signal.aborted) {
          const result = await requestLauncherApproval(instance, key, {
            jobId: request.summary.jobId, nonce: request.nonce, approved: answer,
          });
          if (!result.accepted) write("Approval is no longer pending.\n");
        }
      } finally {
        promptAbort.abort();
        signal.removeEventListener("abort", abort);
      }
    } catch {
      if (!signal.aborted) await pause();
    }
  }
}

/** Pairing, browser-open and session lines from a Runner's Remote messages (spawn IPC or in-place events alike). */
function showRemoteMessage(message: Record<string, unknown>, write: (message: string) => void, open: ((url: string) => void) | undefined,
  style: TerminalStyle = PLAIN_STYLE): void {
  if (message.type === "aiboard-remote-pairing" && typeof message.verificationUri === "string" && typeof message.userCode === "string" &&
    typeof message.expiresAt === "string" && /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(message.userCode)) {
    const minutes = Math.max(1, Math.ceil((Date.parse(message.expiresAt) - Date.now()) / 60_000));
    write(`Pair this computer: open ${message.verificationUri} and enter code ${style.green(style.bold(message.userCode))} (expires in ${minutes} min). Sign in with the account this computer should be on.\n`);
  } else if (message.type === "aiboard-remote-approvals") {
    const relayOrigin = typeof message.relayOrigin === "string" && /^https?:\/\/[A-Za-z0-9.:-]+$/.test(message.relayOrigin) ? message.relayOrigin : undefined;
    write(`${style.yellow("Note:")} ${commandApprovalsMessage(relayOrigin, process.stdin.isTTY === true)}\n`);
  } else if (message.type === "aiboard-remote-notice" && typeof message.message === "string") {
    write(`${style.yellow("Note:")} ${message.message.replace(/[^\x20-\x7e]/g, " ").slice(0, 500)}\n`);
  } else if (message.type === "aiboard-remote-open" && typeof message.url === "string" && open) {
    try { open(message.url); } catch { /* terminal instructions are the fallback */ }
  } else if (message.type === "aiboard-remote-session" && typeof message.deviceName === "string" && typeof message.accountId === "string") {
    const account = (typeof message.accountLabel === "string" ? cleanAccountLabel(message.accountLabel) : undefined) ?? message.accountId;
    write(`Remote device: ${message.deviceName}; account: ${account}. Return to ChatGPT/Claude; keep this running; Ctrl+C to disconnect.\n`);
  }
}

function remoteUrlOpener(runtime: LauncherRuntime): (url: string) => void {
  return (url) => (runtime.openUrl ?? ((target: string) => openPairUrl(target, runtime.platform ?? process.platform)))(url);
}

const REMOTE_EVENTS_POLL_MS = 500;

/**
 * The foreground half of a Remote enabled in a reused Runner: prints what a spawned remote session prints,
 * renews the Runner's lease by polling, and on Ctrl+C/SIGTERM turns Remote off while the Runner keeps running.
 */
async function runInPlaceRemote(input: { instance: LauncherInstance; stateDirectory: string; settings: RemoteEnableSettings;
  noOpen: boolean; write: (message: string) => void; runtime: LauncherRuntime; style?: TerminalStyle }): Promise<void> {
  const { instance, settings, write, runtime } = input;
  const key = await readControlKey(input.stateDirectory);
  const stop = new AbortController();
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; stop.abort(); };
  const onTerminate = () => stop.abort();
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  runtime.interrupt?.addEventListener("abort", onInterrupt, { once: true });
  if (runtime.interrupt?.aborted) onInterrupt();
  const approvals = process.stdin.isTTY ? runTerminalApprovals(instance, key, write, stop.signal, onInterrupt) : undefined;
  let notices = createRemoteStateNotices();
  let open = input.noOpen ? undefined : remoteUrlOpener(runtime);
  let cursor = 0;
  let failures = 0;
  try {
    while (!stop.signal.aborted) {
      let page: Awaited<ReturnType<typeof requestLauncherRemote>>;
      try {
        page = await requestLauncherRemote(instance, key, { action: "remote_events", cursor });
        failures = 0;
      } catch {
        if (++failures >= 5) throw new Error("remote_unavailable: The Runner stopped answering, so Remote is off. Run `aiboard remote` again.");
        await pauseFor(REMOTE_EVENTS_POLL_MS, stop.signal);
        continue;
      }
      cursor = page.cursor ?? cursor;
      let repaired = false;
      for (const event of page.events ?? []) {
        if (event.type === "aiboard-remote-pairing-error") throw new Error(`${String(event.code)}: ${String(event.message)}`);
        if (event.type !== REMOTE_STATE_MESSAGE) { showRemoteMessage(event, write, open, input.style); continue; }
        if (event.state === "revoked" && event.persisted === true) {
          // The in-place equivalent of the spawn path's restart: a fresh enable rotates the key and pairs, without opening the browser.
          if (repaired) continue;
          repaired = true;
          write(stampRemoteNotice(REMOTE_REPAIR_NOTICE));
          await requestLauncherRemote(instance, key, { action: "remote_disable" });
          await requestLauncherRemote(instance, key, { action: "remote_enable", settings });
          open = undefined;
          notices = createRemoteStateNotices();
          continue;
        }
        const line = notices(event.state, event.reasonCode);
        if (line) write(stampRemoteNotice(line));
      }
      if (!page.remoteActive && !repaired) throw new Error("remote_inactive: Remote turned off in the Runner. Run `aiboard remote` again.");
      await pauseFor(REMOTE_EVENTS_POLL_MS, stop.signal);
    }
    if (interrupted) process.exitCode = 130;
  } finally {
    stop.abort();
    await approvals;
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    runtime.interrupt?.removeEventListener("abort", onInterrupt);
    try {
      await requestLauncherRemote(instance, key, { action: "remote_disable" });
      write("Remote is off; the Runner keeps running.\n");
    } catch {
      write(`Remote could not be confirmed off; the Runner turns it off within ${REMOTE_IN_PLACE_LEASE_MS / 1_000} s.\n`);
    } finally { key.fill(0); }
  }
}

function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

function locationArguments(args: LauncherArguments): string[] {
  return [...(args.project ? ["--project", args.project] : []), ...(args.stateDirectory ? ["--state-dir", args.stateDirectory] : [])];
}

/** A copyable command line for refusal messages. */
function launcherCommand(argv: readonly string[]): string {
  return ["aiboard", ...argv].map((part) => /^[A-Za-z0-9_./:=@+,-]+$/.test(part) ? part : `"${part.replace(/"/g, '\\"')}"`).join(" ");
}

function diagnosticsSafe(_error: unknown): string { return ""; }

function peerListFor(anchorKind: RunnerKind, selected: readonly RunnerKind[], instances: ReadonlyMap<RunnerKind, LauncherInstance>, tickets: ReadonlyMap<RunnerKind, { code: string }>): LocalPairPeer[] {
  return selected.filter((kind) => kind !== anchorKind).map((kind) => {
    const instance = instances.get(kind)!;
    return { instanceId: instance.instanceId, kind, port: instance.port, code: tickets.get(kind)!.code };
  });
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) throw new Error("runner_start_failed: No local port is available.");
  return port;
}

function peerSpawnArguments(kind: Exclude<RunnerKind, "runner">, identity: LauncherIdentity, stateDirectory: string, port: number): string[] {
  if (kind === "accounts") return [peerEntries.accounts, "--port", String(port), "--host", "127.0.0.1"];
  if (kind === "legacy") return [peerEntries.legacy, identity.projectPath, "--port", String(port), "--host", "127.0.0.1"];
  return [peerEntries.bench, "--port", String(port), "--host", "127.0.0.1", "--root", join(stateDirectory, "bench-runs")];
}

function spawnPeerRunner(kind: Exclude<RunnerKind, "runner">, input: {
  runtime: LauncherRuntime; identity: LauncherIdentity; stateDirectory: string; port: number;
  instanceId: string; ticket: { digest: string }; controlKey: string; version: string;
  peers: LocalPairPeer[]; captureDiagnostics: (chunk: Buffer) => void;
}): { child: ChildProcess; ready: Promise<PeerInstance>; closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
  if (!input.runtime.spawnPeer && !existsSync(peerEntries[kind])) {
    throw new Error(`runner_not_installed: The ${kind} runner is not part of this AIBoard install; download it from https://aiboard.me/runner-guide.`);
  }
  const spawnPeer = input.runtime.spawnPeer ?? ((_kind, command, args, options) => spawn(command, args, options));
  const child = spawnPeer(kind, process.execPath, peerSpawnArguments(kind, input.identity, input.stateDirectory, input.port), {
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  child.stderr?.on("data", input.captureDiagnostics);
  child.stdout?.on("data", input.captureDiagnostics);
  const closed = childClose(child);
  const ready = new Promise<PeerInstance>((resolve, reject) => {
    let initialized = false;
    const onMessage = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message)) return;
      if (message.type === "aiboard-local-pair-awaiting-init" && !initialized) {
        initialized = true;
        child.send({
          type: "aiboard-local-pair-init", kind, instanceId: input.instanceId, pairDigest: input.ticket.digest,
          peers: input.peers, controlKey: input.controlKey, identity: input.identity, version: input.version, startedAt: Date.now(),
        }, (error) => { if (error) reject(new Error("launcher_ipc_unavailable: Cannot send the Runner handshake.")); });
        return;
      }
      if (message.type !== "aiboard-local-pair-ready" || !initialized || !("instance" in message)) return;
      child.off("message", onMessage);
      resolve(message.instance as PeerInstance);
    };
    child.on("message", onMessage);
    child.once("error", reject);
  });
  return { child, ready, closed };
}

async function readPeerInstances(stateDirectory: string, identity: LauncherIdentity): Promise<PeerInstance[]> {
  let raw: string;
  try { raw = await readFile(join(stateDirectory, "launcher-peers.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || !("peers" in value) || !Array.isArray(value.peers)) {
    throw new Error("instance_invalid: The launcher peer record is invalid; no process was stopped.");
  }
  const peers = value.peers as PeerInstance[];
  for (const peer of peers) {
    if (!RUNNER_KINDS.includes(peer.kind) || peer.kind === "runner" ||
        (peer.controlKeyHash !== undefined && (typeof peer.controlKeyHash !== "string" || !/^[0-9a-f]{64}$/.test(peer.controlKeyHash)))) {
      throw new Error("instance_invalid: The launcher peer record is invalid; no process was stopped.");
    }
    assertInstanceIdentity(peer, identity);
  }
  return peers;
}

async function writePeerInstances(stateDirectory: string, peers: readonly PeerInstance[]): Promise<void> {
  const target = join(stateDirectory, "launcher-peers.json");
  const temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporary, JSON.stringify({ schemaVersion: 1, peers }), { flag: "wx", mode: 0o600 });
  try { await rename(temporary, target); }
  catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
}

async function clearPeerInstances(stateDirectory: string): Promise<void> {
  await unlink(join(stateDirectory, "launcher-peers.json")).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
}

export async function removePeerInstance(stateDirectory: string, expected: PeerInstance, identity: LauncherIdentity, options: { stale?: boolean } = {}): Promise<void> {
  const peers = await readPeerInstances(stateDirectory, identity);
  const current = peers.find((peer) => peer.kind === expected.kind);
  if (!current || current.instanceId !== expected.instanceId || current.controlKeyHash !== expected.controlKeyHash) return;
  if (peers.filter((peer) => peer.kind === expected.kind).length !== 1) {
    throw new Error("instance_invalid: Duplicate launcher peer records.");
  }
  await removeOwnedControlKey(peerControlKeyPath(stateDirectory, current.kind), current.controlKeyHash, options);
  const kept = peers.filter((peer) => peer !== current);
  if (kept.length > 0) await writePeerInstances(stateDirectory, kept);
  else await clearPeerInstances(stateDirectory);
}

function peerControlKeyPath(stateDirectory: string, kind: RunnerKind): string {
  return join(stateDirectory, `launcher-control-${kind}.key`);
}

async function createPeerControlKey(stateDirectory: string, kind: RunnerKind): Promise<Buffer> {
  const key = randomBytes(32);
  // Reached only under the discovery lock when no record names this kind: any existing key is orphaned (a crash
  // between key creation and record publication) and would otherwise block every later start.
  await unlink(peerControlKeyPath(stateDirectory, kind)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  try { await writeFile(peerControlKeyPath(stateDirectory, kind), key, { flag: "wx", mode: 0o600 }); }
  catch (error) { key.fill(0); throw error; }
  return key;
}

async function readPeerControlKey(stateDirectory: string, kind: RunnerKind): Promise<Buffer> {
  const key = await readFile(peerControlKeyPath(stateDirectory, kind));
  if (key.length !== 32) { key.fill(0); throw new Error("instance_invalid: The launcher control key is invalid."); }
  return key;
}

async function waitForControlDown(instance: LauncherInstance): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!pidAlive(instance.pid)) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
}

function childReady(child: ChildProcess, handshake: LauncherHandshake, onRemoteMessage?: (message: Record<string, unknown>) => void,
  onGitUnavailable?: (code: GitUnavailableCode, reason?: string) => void,
  onBuildPathProblem?: (problem: string) => void,
  onQuarantinedBuilds?: (builds: readonly OwnerProcessRecoverySummary[]) => void): Promise<LauncherInstance> {
  return new Promise((resolve, reject) => {
    let initialized = false;
    const onMessage = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message)) return;
      if (message.type === "aiboard-remote-pairing-error" && "code" in message && "message" in message && typeof message.code === "string" && typeof message.message === "string") {
        child.off("message", onMessage); child.off("error", reject);
        reject(new Error(`${message.code}: ${message.message}`));
        return;
      }
      if (message.type === "aiboard-launcher-startup-error" && "error" in message && typeof message.error === "string") {
        child.off("message", onMessage); child.off("error", reject);
        const causes = "causes" in message && Array.isArray(message.causes)
          ? message.causes.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : [];
        const detail = causes.length > 0
          ? `${message.error}\n${causes.map((cause) => `  - ${cause}`).join("\n")}`
          : message.error;
        reject(new Error(`runner_start_failed: ${detail}`));
        return;
      }
      if (typeof message.type === "string" && message.type.startsWith("aiboard-remote-")) {
        onRemoteMessage?.(message as Record<string, unknown>);
        return;
      }
      if (message.type === "aiboard-launcher-awaiting-init" && !initialized) {
        initialized = true;
        child.send(handshake, (error) => { if (error) reject(new Error("launcher_ipc_unavailable: Cannot send the Runner handshake.")); });
        return;
      }
      if (message.type !== "aiboard-launcher-ready" || !initialized || !("instance" in message)) return;
      child.off("message", onMessage); child.off("error", reject);
      if ("git" in message && (message.git === "git_missing" || message.git === "git_too_old" || message.git === "git_unverified")) {
        onGitUnavailable?.(message.git, "gitReason" in message && typeof message.gitReason === "string" ? message.gitReason : undefined);
      }
      if ("buildPathProblem" in message && typeof message.buildPathProblem === "string") onBuildPathProblem?.(message.buildPathProblem);
      if ("quarantinedBuilds" in message && Array.isArray(message.quarantinedBuilds)) {
        onQuarantinedBuilds?.(message.quarantinedBuilds as readonly OwnerProcessRecoverySummary[]);
      }
      resolve(message.instance as LauncherInstance);
    };
    child.on("message", onMessage); child.once("error", reject);
  });
}

function childClose(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

async function waitForLifetimeRelease(stateDirectory: string): Promise<() => void> {
  const deadline = Date.now() + 60_000;
  do {
    const release = tryAcquireLock(stateDirectory, "lifetime");
    if (release) return release;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  } while (Date.now() < deadline);
  throw new Error("runner_shutdown_pending: Runner cleanup is still in progress; retry status later.");
}

function connectUrl(code: string, ports: readonly number[]): string {
  return `https://aiboard.me/connect#pair=${code}&runners=${ports.join(",")}`;
}

function showPairing(code: string, ports: readonly number[], noOpen: boolean, write: (message: string) => void, runtime: LauncherRuntime,
  style: TerminalStyle = PLAIN_STYLE): void {
  const url = connectUrl(code, ports);
  write(`${style.bold("Pairing code:")} ${code}\n${style.bold("Connect:")} ${style.cyan(url)}\n`);
  if (style.enabled) write(style.dim(noOpen ? "Open the link above in your browser to connect AI Board.\n" : "Opening AI Board in your browser; keep this terminal open. Ctrl+C stops the Runner.\n"));
  if (noOpen) return;
  try { (runtime.openUrl ?? ((target) => openPairUrl(target, runtime.platform ?? process.platform)))(url); }
  catch { /* The printed code and URL are the manual fallback. */ }
}

export function openPairUrl(url: string, platform: NodeJS.Platform): void {
  const base: SpawnOptions = { stdio: "ignore", windowsHide: true, detached: true };
  let command = "xdg-open";
  let args: string[] = [url];
  let options = base;
  if (platform === "win32") {
    command = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    args = ["/d", "/s", "/c", `start "" "${url}"`];
    options = { ...base, windowsVerbatimArguments: true };
  } else if (platform === "darwin") {
    command = "open";
  }
  const child = spawn(command, args, options);
  child.once("error", () => undefined);
  child.unref();
}

async function remoteStatusLine(stateDirectory: string): Promise<string | undefined> {
  let raw: string;
  try { raw = await readFile(join(stateDirectory, "remote-status.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || !("state" in value)) return "Remote: status unverified\n";
    const status = value as { state: string; deviceId?: string };
    return "Remote: " + status.state + (status.deviceId ? " (device " + status.deviceId + ")" : "") + "\n";
  } catch { return "Remote: status unverified\n"; }
}

async function showRemoteLocalState(stateDirectory: string, deviceDirectory: string, args: LauncherArguments, write: (message: string) => void): Promise<void> {
  const exists = async (path: string): Promise<boolean> => {
    try { await stat(path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  };
  if (args.policy) {
    const device = new RemoteDeviceStore(deviceDirectory);
    const identity = device.load();
    const session = device.loadSession();
    let status = { policy: DEFAULT_REMOTE_DEVICE_POLICY, fromDefaults: true };
    const path = join(stateDirectory, "remote-principals.sqlite");
    const devicePolicyPath = join(deviceDirectory, "remote-device-policy.sqlite");
    if (identity && session) {
      if (identity.accountId !== session.accountId) throw new Error("Remote device identity does not match its session.");
      const verified = { accountId: session.accountId, clientId: session.clientId, deviceId: identity.deviceId };
      if (await exists(path)) {
        const store = new RemotePrincipalStore(path, undefined, devicePolicyPath);
        try { status = store.policyStatus(verified); }
        finally { store.close(); }
      } else if (await exists(devicePolicyPath)) status = RemotePrincipalStore.readDevicePolicy(devicePolicyPath, verified);
    }
    write(`Remote policy (${status.fromDefaults ? "defaults" : "saved"}):\n` +
      `  shell: ${status.policy.shell ? "on" : "off"}\n  approvals: ${status.policy.approvals ? "on" : "off"}\n  desktop approval: ${desktopApprovalMode(status.policy)}\n` +
      `  read-only: ${status.policy.readOnly ? "on" : "off"}\n  only-here: ${status.policy.onlyHere ? "on" : "off"}\n  audit: ${status.policy.audit ? "on" : "off"}\n`);
    return;
  }
  const path = join(stateDirectory, "remote-audit.sqlite");
  if (!(await exists(path))) { write("No remote audit records.\n"); return; }
  const audit = new RemoteAuditStore(path);
  try {
    const rows = audit.list(args.auditLimit ?? 50);
    if (!rows.length) { write("No remote audit records.\n"); return; }
    const cell = (value: string | null, width: number) => (value ?? "-").replace(/[\r\n\t]/g, " ").padEnd(width);
    write(`${cell("UTC", 25)} ${cell("ROLE", 10)} ${cell("ACCOUNT", 14)} ${cell("CLIENT", 14)} ${cell("DEVICE", 14)} ${cell("TOOL", 20)} ${cell("DECISION", 9)} REASON CATEGORY JOB OUTCOME\n` +
      rows.map((row) => `${cell(row.occurredAt, 25)} ${cell(row.role, 10)} ${cell(row.accountId, 14)} ${cell(row.clientId, 14)} ${cell(row.deviceId, 14)} ${cell(row.toolName, 20)} ${cell(row.decision, 9)} ${cell(row.reasonCode, 1)} ${cell(row.pathCategory, 1)} ${cell(row.jobId, 1)} ${row.outcomeCode}${row.origin ? ` origin=${row.origin} before=${row.beforeFlags} after=${row.afterFlags}` : ""}`).join("\n") + "\n");
  } finally { audit.close(); }
}

const RUNNER_TITLES: Readonly<Record<RunnerKind, string>> = { runner: "Runner", accounts: "Account runner", legacy: "Legacy runner", bench: "Bench runner" };

/**
 * The version is the running instance's own, from its record: after `aiboard update`, a Runner started before it
 * still runs the old version, and this is how to tell.
 */
function describe(instance: LauncherInstance, state: string, kind: RunnerKind = "runner", style: TerminalStyle = PLAIN_STYLE): string {
  return `${style.green(style.bold(`${RUNNER_TITLES[kind]} ${state}`))}\n${style.dim("Project:")} ${instance.projectPath}\n` +
    `${style.dim("Version:")} ${instance.version}\n${style.dim("URL:")} http://127.0.0.1:${instance.port}\n${style.dim("PID:")} ${instance.pid}\n`;
}

/** `aiboard remote` users work from their AI app, so the local URL and PID stay in `aiboard status`. */
function describeForRemote(instance: LauncherInstance, state: string, kind: RunnerKind, style: TerminalStyle): string {
  return `${style.green(style.bold(`${RUNNER_TITLES[kind]} ${state}`))}\n${style.dim("Project:")} ${instance.projectPath}\n` +
    `${style.dim("Version:")} ${instance.version}\n`;
}

/** The bin entry points' error output: plain text unless the terminal takes color. */
export function reportLauncherError(error: unknown, stream: NodeJS.WriteStream = process.stderr): void {
  const message = error instanceof Error ? error.message : String(error);
  stream.write(`${formatCliError(message, styleFor(stream))}\n`);
}
function redact(value: string, secrets: (string | undefined)[]): string {
  return secrets.reduce<string>((result, secret) => secret ? result.replaceAll(secret, "[redacted]") : result, value).trim();
}
function formatQuarantinedBuildsWarning(builds: readonly OwnerProcessRecoverySummary[], style: TerminalStyle): string {
  const lines: string[] = [];
  for (const item of builds) {
    lines.push(
      `${style.yellow("Warning:")} Build ${item.runId} is paused: ${item.processCount} earlier background process${item.processCount === 1 ? " lost its supervisor" : "es lost their supervisors"} (e.g. PC restart or abrupt exit).\n` +
      `  Open AI Board in your browser to review and confirm recovery, or run:\n` +
      `    aiboard recover ${item.runId}\n`,
    );
  }
  return lines.join("");
}

function help(): string {
  return [
    "AIBoard Runner", "", "Usage: aiboard [runner|accounts|legacy|bench|all ...] [options]", "       aiboard [status|stop|recover|version|doctor] [options]",
    "       aiboard recover [runId] [--yes] [--no-resume]  Inspect and confirm dead-supervisor process recovery for a paused Build.",
    "       aiboard recover <runId> --after-windows-reboot <invocationId> --confirm-same-windows-installation",
    "           With the Runner stopped, verify a full Windows reboot and retire one interrupted Job observation.",
    "           Use this only for state kept on the same Windows installation since the command started.",
    "       aiboard update [--check | --rollback]  Install the newest signed release, or return to the previous one.",
    "       aiboard uninstall [--yes] [--keep-state | --remove-state]",
    "       aiboard config [--json] | config set defaults.reasoningEffort <effort>",
    "       aiboard keys set <provider> [--stdin] | keys remove <provider> | keys reset [--yes]",
    "       aiboard models [--json] | models enable <provider:model> | models disable <provider:model>",
    "       aiboard browser install  Download Playwright's Chromium for Builds that browse (Chrome or Edge is used first).",
    "  The AIBoard home (~/.aiboard, or AIBOARD_HOME) holds your settings and keys for every AI Board surface.",
    "  keys set prompts with your typing hidden, or reads one line from a pipe with --stdin; a key is never an argument.", "",
    "Runs the selected runners for the current directory in the foreground, or reuses healthy ones.",
    "With no selection Runner V2 runs with the account runner (ChatGPT, GitHub Copilot,",
    "NVIDIA); `aiboard runner` runs Runner V2 alone and `all` runs every runner. Runner V2",
    "is the pairing anchor whenever it is selected, otherwise the first listed runner is.",
    "  --no-open                 Do not open a browser (print the pairing code and URL).",
    "  --project <absolute-path> Override the current project directory.",
    "  --state-dir <path>        Use an absolute state directory outside the project.",
    "  --port <number>           Runner port (0 selects an available port).",
    "  --capabilities-config, --extensions-home, --mcp, --mcp-envelope,",
    "  --allow-origin, --set-aside-run  Pass existing Runner options through.",
    "  aiboard remote            Start Runner V2 connected to the AIBoard relay (mcp.aiboard.me); --logout signs this computer out, so it can pair again with any account.",
    "  remote --relay-url <wss-url> [--relay-root-key <base64url-spki> ...]",
    "  remote --only-here|--anywhere --read-only|--writable --no-shell|--shell",
    "  remote --approve-commands|--no-approve-commands  Set shell command approval.",
    "  remote --desktop-disabled|--desktop-always-ask|--desktop-session|--desktop-always-allow  Set independent desktop approval policy.",
    "  remote --no-audit|--audit-on  Set local device policy; --policy shows it.",
    "  remote --audit [--limit N]  Show recent local audit records.",
    "  aiboard mcp serve --stdio Serve local tools through this project's Runner (maximum MCP nesting depth: 2).",
    "  --help, -h                Show this help.", "",
  ].join("\n");
}
