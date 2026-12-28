import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import {
  assertCgroupMatchesUnit,
  isLinuxCgroupEmpty,
  parseLinuxProcCgroupPath,
  probeLinuxCgroupContainment,
  resolveLinuxCgroupDirectory,
  signalLinuxCgroup,
  systemdRunSpawnEnvironment,
} from "../src/linux-cgroup-containment.mjs";
import { createLinuxCgroupProcessBackend } from "../src/linux-cgroup-process-backend.js";
import { createExecutionHost } from "../src/execution-host.js";
import { LocalMcpSessions } from "../src/local-stdio-mcp.js";
import { CONTAINED_STOP_CONFIRMATION, PROCESS_GROUP_STOP_CONFIRMATION } from "../src/managed-process-tools.js";
import { snapshotNativeBuildAmbientEnvironment } from "../src/native-build-factory.js";
import { emptyRunnerCapabilitiesConfig } from "../src/runner-capabilities-config.js";
import type { RunnerCapabilityContract } from "../src/runner-capability-contract.js";
import {
  createManagedCliProcessLauncher,
  runCliWorkerAttempt,
  type CliWorkerHostFacts,
} from "../src/cli-worker-runtime.js";
import { FAKE_CLI_SCENARIO_ENV, fakeGrandchildAlive, type FakeCliRecord } from "./support/fake-cli.js";
import { RUN, claudeStream, done, harness } from "./support/cli-worker-runtime-harness.js";

type Block = { type: string; text?: string; value?: Record<string, unknown> };
type Result = { content: Block[]; isError?: boolean; error?: { code: string; message: string } };
const metadata = (result: Result): Record<string, unknown> => {
  const block = result.content.find((entry) => entry.type === "json");
  assert.ok(block?.value, JSON.stringify(result));
  return block.value;
};

const DETACH = `import { spawn } from "node:child_process";
const [marker, mode] = process.argv.slice(2);
const child = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)", marker], { detached: true, stdio: "ignore" });
child.unref();
if (mode === "stay") { process.stdout.write("ready\\n"); setInterval(() => {}, 1000); }
`;

function pidAliveNonZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return true;
    const state = stat.slice(close + 1).trim().split(/\s+/u)[0];
    return state !== "Z";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ENOENT" && (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function waitForPidFile(marker: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (existsSync(marker)) {
      const pid = Number(readFileSync(marker, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${marker}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("linux cgroup helpers strictly validate paths, units, and emptiness", () => {
  assert.equal(
    parseLinuxProcCgroupPath("0::/user.slice/user-1000.slice/user@1000.service/app.slice/aiboard-workload-0123456789abcdef01234567.scope\n"),
    "/user.slice/user-1000.slice/user@1000.service/app.slice/aiboard-workload-0123456789abcdef01234567.scope",
  );
  assert.equal(parseLinuxProcCgroupPath("1:name=systemd:/foo\n"), undefined);
  assert.equal(parseLinuxProcCgroupPath("0::relative/path\n"), undefined);
  assert.equal(parseLinuxProcCgroupPath("0::/user.slice/../escape.scope\n"), undefined);
  assert.equal(parseLinuxProcCgroupPath("0::/a\n0::/b\n"), undefined);
  assert.equal(parseLinuxProcCgroupPath(""), undefined);

  assert.equal(resolveLinuxCgroupDirectory("/user.slice/a.scope"), "/sys/fs/cgroup/user.slice/a.scope");
  assert.equal(resolveLinuxCgroupDirectory("/"), undefined);
  assert.equal(resolveLinuxCgroupDirectory("/user.slice/../bad"), undefined);
  assert.equal(resolveLinuxCgroupDirectory("/user.slice/bad path"), undefined);

  const unit = "aiboard-workload-0123456789abcdef01234567";
  assert.equal(assertCgroupMatchesUnit(`/user.slice/${unit}.scope`, unit), true);
  assert.equal(assertCgroupMatchesUnit(`/user.slice/${unit}.service`, unit), false);
  assert.equal(assertCgroupMatchesUnit("/user.slice/other.scope", unit), false);
  assert.equal(assertCgroupMatchesUnit("/user.slice/aiboard-bad.scope", "aiboard-bad"), false);

  assert.equal(isLinuxCgroupEmpty({ state: "absent" }), true);
  assert.equal(isLinuxCgroupEmpty({ state: "present", ino: "1", populated: false, pids: [], hasSubcgroups: false }), true);
  assert.equal(isLinuxCgroupEmpty({ state: "present", ino: "1", populated: true, pids: [], hasSubcgroups: false }), false);
  assert.equal(isLinuxCgroupEmpty({ state: "present", ino: "1", populated: false, pids: [42], hasSubcgroups: false }), false);
  assert.equal(isLinuxCgroupEmpty({ state: "present", ino: "1", populated: false, pids: [], hasSubcgroups: true }), false);
  assert.equal(isLinuxCgroupEmpty({ state: "unknown" }), false);
  assert.equal(isLinuxCgroupEmpty({ state: "identity_mismatch" }), false);

  assert.deepEqual(
    signalLinuxCgroup("/user.slice/user-1000.slice/session-1.scope", "1", "force_terminate"),
    { state: "identity_mismatch" },
  );
  assert.deepEqual(
    signalLinuxCgroup("/user.slice/aiboard-other-0123456789abcdef.scope", "1", "force_terminate"),
    { state: "identity_mismatch" },
  );
  assert.deepEqual(
    systemdRunSpawnEnvironment({
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      LD_PRELOAD: "/tmp/evil.so",
      NODE_OPTIONS: "--require=/tmp/evil.js",
      PATH: "/tmp/evil",
    }),
    {
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    },
  );
});

test("LinuxCgroupProcessBackend.probe() refuses when containment is not verified", async () => {
  const root = await mkdtemp(join(process.cwd(), "runner-v2", "test", ".linux-cg-unit-"));
  try {
    const backend = createLinuxCgroupProcessBackend({
      stateDirectory: join(root, "backend"),
      linuxCgroupContainment: "unavailable",
    });
    await assert.rejects(() => backend.probe(), /unavailable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ExecutionHost falls back to process_group when linuxCgroupContainment is unavailable", {
  skip: process.platform !== "linux" && "Linux execution-host selection test.",
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(process.cwd(), "runner-v2", "test", ".linux-cg-fallback-"));
  const project = join(root, "project"), state = join(root, "state");
  await mkdir(project);
  await mkdir(state);
  const host = createExecutionHost({
    projectRoot: project,
    stateDirectory: state,
    artifacts: new ArtifactStore(join(state, "artifacts")),
    ambientEnvironment: snapshotNativeBuildAmbientEnvironment(),
    linuxCgroupContainment: "unavailable",
  });
  const sessions = new LocalMcpSessions({
    host,
    workspacePath: project,
    statePath: join(state, "owners.sqlite"),
    permissionProfile: "full",
    capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
  });
  await sessions.recover();
  const owner = sessions.mint(0);
  try {
    const started = await sessions.perform(owner.token, {
      operation: "call",
      name: "process_start",
      arguments: {
        command: process.execPath,
        args: ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
        until: { pattern: "ready" },
        waitMs: 15_000,
        idempotencyKey: "k1",
      },
    }) as Result;
    assert.equal(started.isError, false, JSON.stringify(started));
    const stopped = await sessions.perform(owner.token, {
      operation: "call",
      name: "process_signal",
      arguments: { processId: metadata(started).processId, signal: "SIGTERM", idempotencyKey: "k2" },
    }) as Result;
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
    assert.equal(metadata(stopped).confirmed, PROCESS_GROUP_STOP_CONFIRMATION);
  } finally {
    owner.revoke();
    await sessions.close();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

const liveCgroupAvailable = process.platform === "linux" && (await probeLinuxCgroupContainment()) === "verified";

test("Linux cgroup v2 live: process_start/process_signal and process_run timeout stop detached setsid grandchildren", {
  skip: !liveCgroupAvailable && "Requires Linux with verified systemd-run --user --scope cgroup v2 containment.",
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(process.cwd(), "runner-v2", "test", ".linux-cg-live-"));
  const project = join(root, "project"), state = join(root, "state");
  await mkdir(project);
  await mkdir(state);
  await writeFile(join(project, "detach.mjs"), DETACH);
  const startMarker = join(project, "start.pid");
  const runMarker = join(project, "run.pid");
  const host = createExecutionHost({
    projectRoot: project,
    stateDirectory: state,
    artifacts: new ArtifactStore(join(state, "artifacts")),
    ambientEnvironment: snapshotNativeBuildAmbientEnvironment(),
  });
  const sessions = new LocalMcpSessions({
    host,
    workspacePath: project,
    statePath: join(state, "owners.sqlite"),
    permissionProfile: "full",
    capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
  });
  await sessions.recover();
  const owner = sessions.mint(0);
  let key = 0;
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> =>
    await sessions.perform(owner.token, {
      operation: "call",
      name,
      arguments: { ...args, ...(["process_run", "process_start", "process_signal"].includes(name) ? { idempotencyKey: `cg-${++key}` } : {}) },
    }) as Result;
  const spawnedPids: number[] = [];
  try {
    // 1. Managed process spawns detached grandchild; process_signal must stop it and return CONTAINED_STOP_CONFIRMATION.
    const started = await call("process_start", {
      command: process.execPath,
      args: ["detach.mjs", startMarker, "stay"],
      until: { pattern: "ready" },
      waitMs: 20_000,
    });
    assert.equal(started.isError, false, JSON.stringify(started));
    const startPid = await waitForPidFile(startMarker);
    spawnedPids.push(startPid);
    assert.equal(pidAliveNonZombie(startPid), true);

    const stopped = await call("process_signal", { processId: metadata(started).processId, signal: "SIGTERM" });
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
    assert.equal(metadata(stopped).status, "stopped");
    assert.equal(metadata(stopped).confirmed, CONTAINED_STOP_CONFIRMATION);
    assert.equal(pidAliveNonZombie(startPid), false, "detached setsid grandchild must be dead after cgroup stop");

    // 2. process_run spawns detached grandchild and parent exits quickly; timeout must terminate the detached grandchild.
    const timed = await call("process_run", {
      command: process.execPath,
      args: ["detach.mjs", runMarker],
      timeoutMs: 2_500,
    });
    assert.ok(timed, "process_run returned after timeout");
    const runPid = await waitForPidFile(runMarker);
    spawnedPids.push(runPid);
    assert.equal(pidAliveNonZombie(runPid), false, "detached setsid grandchild must be dead after cgroup timeout");
  } finally {
    for (const pid of spawnedPids) {
      if (pidAliveNonZombie(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    owner.revoke();
    await sessions.close();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Linux cgroup v2 live: CLI worker runs without platformRefusal override and stops detached grandchild", {
  skip: !liveCgroupAvailable && "Requires Linux with verified systemd-run --user --scope cgroup v2 containment.",
  timeout: 60_000,
}, async (t) => {
  const h = await harness(t, "linux-cgroup-cli");
  const record = join(h.root, "fake", "linux-cgroup-cli.json");
  const scenarioPath = h.scenario({
    cli: "claude-code",
    stdout: claudeStream(h, done()),
    record,
    recordMcpDepth: true,
    grandchildMs: 60_000,
    grandchildDetached: true,
    actions: [{ write: "value.txt", content: "two\n" }],
  });
  const ambient = { ...snapshotNativeBuildAmbientEnvironment(), [FAKE_CLI_SCENARIO_ENV]: scenarioPath };
  const managedHost = createExecutionHost({
    projectRoot: h.project,
    stateDirectory: h.state,
    artifacts: h.artifacts,
    ambientEnvironment: ambient,
  });
  const run = await managedHost.bindRun({
    runId: RUN,
    permissionProfile: "full",
    capabilityContract: { digest: "d".repeat(64) } as RunnerCapabilityContract,
    capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
    processEnvironment: h.owners.environmentFor,
  });
  try {
    const linuxCgroupContainment = await managedHost.linuxCgroupContainment?.();
    assert.equal(linuxCgroupContainment, "verified");
    const launcher = createManagedCliProcessLauncher({
      managedProcesses: run.managedProcesses,
      executionGrants: run.executionGrants,
      permissionProfile: "full",
    });
    const host: CliWorkerHostFacts = { platform: "linux", isRoot: false, linuxCgroupContainment };
    // NO platformRefusal seam: production rules allow Linux CLI workers with verified cgroup v2 containment.
    const result = await runCliWorkerAttempt(h.deps(launcher, { rerunChecks: h.rerun, host }), h.input());
    assert.equal(result.type, "submitted", JSON.stringify(result));
    const ran = JSON.parse(readFileSync(record, "utf8")) as FakeCliRecord;
    assert.equal(ran.mcpDepth, "2");
    assert.equal(await fakeGrandchildAlive(ran), false, "detached grandchild must be dead after cgroup stop");
  } finally {
    try {
      await run.close();
    } finally {
      await managedHost.close();
    }
  }
});
