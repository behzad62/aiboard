import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PlaywrightCliSessions } from "../src/playwright-cli.js";

import {
  closeRunnerResources,
  reconcileRunnerStartup,
  RunnerCleanupBlockedError,
  startupFailureWithCleanup,
  type RunnerResources,
} from "../src/runner-resource-cleanup.js";
import { formatStartupError } from "../src/runner-start.js";

test("Runner resource cleanup unwinds every acquired resource in reverse order after failures", async () => {
  const events: string[] = [];
  const resources: RunnerResources = {
    supervisor: closeable("supervisor", events),
    providerConfigs: closeable("provider-configs", events),
    mcpManager: closeable("mcp", events),
    permissions: closeable("permissions", events),
    buildFactory: closeable("factory", events, true),
    builds: closeable("builds", events),
    server: closeable("server", events, true),
  };

  const outcome = await closeRunnerResources(resources).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  assert.equal(outcome.ok, false);
  assert.deepEqual(events, [
    "server",
    "builds",
    "factory",
    "permissions",
    "mcp",
    "provider-configs",
    "supervisor",
  ]);
  assert.ok(outcome.error instanceof AggregateError);
  assert.equal(outcome.error.errors.length, 2);
});

test("Runner resource cleanup closes partial startup ownership including untransferred provider configuration", async () => {
  const events: string[] = [];
  await closeRunnerResources({
    supervisor: closeable("supervisor", events),
    providerConfigs: closeable("provider-configs", events),
    mcpManager: closeable("mcp", events),
  });
  assert.deepEqual(events, ["mcp", "provider-configs", "supervisor"]);
});

test("Runner startup failure retains both the original failure and cleanup aggregate", () => {
  const startup = new Error("extension startup failed");
  const cleanup = new AggregateError([new Error("MCP close failed")], "Cleanup failed");
  const combined = startupFailureWithCleanup(startup, cleanup);

  assert.ok(combined instanceof AggregateError);
  assert.equal(combined.errors[0], startup);
  assert.equal(combined.errors[1], cleanup);
  assert.match(combined.message, /extension startup failed/i);
  assert.match(combined.message, /cleanup failed/i);
});

function closeable(name: string, events: string[], fail = false): { close(): Promise<void> } {
  return {
    close: async () => {
      events.push(name);
      if (fail) throw new Error(`${name} close failed`);
    },
  };
}
test("Runner startup reconciliation covers every owned external resource class before accepting work", async () => {
  const events: string[] = [];
  await reconcileRunnerStartup([
    reconciler("processes", events, ["processes"]),
    reconciler("backends", events, ["backends"]),
    reconciler("isolation", events, ["isolation"]),
    reconciler("grants", events, ["grants"]),
    reconciler("spills", events, ["spills"]),
    reconciler("temp-roots", events, ["tempRoots"]),
  ]);
  assert.deepEqual(events, ["processes", "backends", "isolation", "grants", "spills", "temp-roots"]);
});

test("Runner startup reconciliation fails closed with a typed blocker and does not accept later resources", async () => {
  const events: string[] = [];
  await assert.rejects(
    reconcileRunnerStartup([
      reconciler("processes", events, ["processes"]),
      reconciler("backends", events, ["backends"], true),
      reconciler("isolation", events, ["isolation"]),
      reconciler("grants", events, ["grants"]),
      reconciler("spills", events, ["spills"]),
      reconciler("temp-roots", events, ["tempRoots"]),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof RunnerCleanupBlockedError);
      assert.equal(error.code, "runner_startup_reconciliation_blocked");
      assert.deepEqual(error.blockers.map((blocker) => blocker.resource), ["backends"]);
      return true;
    },
  );
  assert.deepEqual(events, ["processes", "backends"]);
});

test("Runner shutdown cleanup is retryable and idempotent after a typed blocker", async () => {
  const events: string[] = [];
  let factoryAttempts = 0;
  const resources: RunnerResources = {
    supervisor: closeable("supervisor", events),
    buildFactory: {
      close: async () => {
        factoryAttempts += 1;
        events.push(`factory:${factoryAttempts}`);
        if (factoryAttempts === 1) throw new Error("factory still owns a process");
      },
    },
    server: closeable("server", events),
  };

  await assert.rejects(
    closeRunnerResources(resources),
    (error: unknown) => {
      assert.ok(error instanceof RunnerCleanupBlockedError);
      assert.equal(error.code, "runner_shutdown_cleanup_blocked");
      assert.deepEqual(error.blockers.map((blocker) => blocker.resource), ["buildFactory"]);
      return true;
    },
  );
  await closeRunnerResources(resources);
  await closeRunnerResources(resources);
  assert.deepEqual(events, ["server", "factory:1", "supervisor", "factory:2"]);
});

function reconciler(name: string, events: string[], covers: readonly ("processes" | "backends" | "isolation" | "grants" | "spills" | "tempRoots")[], fail = false): { resource: string; covers: readonly ("processes" | "backends" | "isolation" | "grants" | "spills" | "tempRoots")[]; reconcile(): Promise<void> } {
  return {
    resource: name,
    covers,
    reconcile: async () => {
      events.push(name);
      if (fail) throw new Error(`${name} reconciliation failed`);
    },
  };
}

test("VF7b startup removes the Playwright CLI state a crashed Runner left, keeps a folder whose browser still runs, and never throws", { skip: process.platform === "win32" ? "profiles are read through Chrome's SingletonLock symlink (POSIX)" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-pw-reconcile-"));
  try {
    const stale = join(root, "r-aaaaaaaaaaaa");
    const live = join(root, "r-bbbbbbbbbbbb");
    const other = join(root, "bin");
    const staleProfile = join(stale, "t-00000001", "tmp", "playwright_chromiumdev_profile-x");
    const liveProfile = join(live, "t-00000002", "tmp", "playwright_chromiumdev_profile-y");
    for (const folder of [staleProfile, liveProfile, other]) mkdirSync(folder, { recursive: true });
    symlinkSync("box-40", join(staleProfile, "SingletonLock"));
    symlinkSync("box-41", join(liveProfile, "SingletonLock"));
    let readable = true;
    const sessions = (platform: NodeJS.Platform) => new PlaywrightCliSessions({
      stateRoot: root,
      binDirectory: other,
      platform,
      processes: {
        inspect: (pids) => new Map(pids.map((pid) => [pid, !readable ? { state: "unknown" as const } : pid === 41
          ? { state: "present" as const, value: { pid, groupId: 41, birth: "b41" } } : { state: "absent" as const }])),
        commandLine: (pid) => (pid === 41 ? `/usr/bin/chrome --user-data-dir=${liveProfile}` : undefined),
        groupAlive: () => { throw new Error("startup only reads the profiles' browsers"); },
        hostname: () => "box",
      },
    });
    const result = sessions("linux").reconcileStartup();
    assert.deepEqual(result.removed, [stale]);
    assert.deepEqual(result.kept, [live]);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(live), true, "its browser still runs");
    assert.equal(existsSync(other), true, "only the Runner's own r-<hex> run folders are touched");
    // A browser that cannot be read keeps its folder.
    readable = false;
    assert.deepEqual(sessions("linux").reconcileStartup(), { removed: [], kept: [live] });
    // A missing state root is nothing to do.
    assert.deepEqual(new PlaywrightCliSessions({ stateRoot: join(root, "absent"), binDirectory: other }).reconcileStartup(), { removed: [], kept: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CW8: the run's removal checks a CLI worker's session folder like any owner's: the escape its attempt found blocks it until the browser is gone", { skip: process.platform === "win32" ? "profiles are read through Chrome's SingletonLock symlink (POSIX)" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-pw-cli-removal-"));
  try {
    const alive = new Set([900]);
    // The CLI worker's owner: the worker session the CLI and the session the Runner started for it share.
    const owner = { runId: "run_1", sessionId: "worker:run_1:task_a:1" };
    let profile = "";
    const sessions = new PlaywrightCliSessions({
      stateRoot: join(root, "pw"), binDirectory: join(root, "bin"), platform: "linux", graceMs: 20, sleep: async () => undefined,
      processes: {
        inspect: (pids) => new Map(pids.map((pid) => [pid, alive.has(pid)
          ? { state: "present" as const, value: { pid, groupId: pid, birth: `b${pid}` } } : { state: "absent" as const }])),
        commandLine: (pid) => (alive.has(pid) ? `/chrome --user-data-dir=${profile}` : undefined),
        groupAlive: (groupId) => alive.has(groupId),
        hostname: () => "box",
      },
    });
    sessions.configureRun(owner.runId, { browser: "chromium" });
    profile = join(sessions.ownerFolder(owner), "tmp", "playwright_chromiumdev_profile-cli");
    mkdirSync(profile, { recursive: true });
    symlinkSync("box-900", join(profile, "SingletonLock"));
    // The attempt's own check after its owner's stop: an escape, recorded and never signalled.
    assert.equal(await sessions.checkOwnerBrowsers(owner), "escaped");
    rmSync(join(profile, "SingletonLock"));
    // The run's removal finds it through the owner folder's known escape, and keeps the folder.
    await assert.rejects(sessions.removeRun(owner.runId), (error: unknown) =>
      (error as { code?: string }).code === "process_cleanup_unverified" && /PIDs 900/.test(String((error as Error).message)));
    assert.equal(existsSync(sessions.ownerFolder(owner)), true);
    assert.equal(alive.has(900), true, "never signalled");
    alive.delete(900);
    await sessions.removeRun(owner.runId);
    assert.equal(existsSync(sessions.runFolder(owner.runId)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatStartupError preserves nested AggregateError causes including --set-aside-run and tolerates cycles", () => {
  const leaf = new Error("Managed process cleanup remains unverified.");
  const buildRecovery = new AggregateError(
    [leaf],
    "Native Build startup recovery left 1 unresolved owned resource failure(s): run-1:quiescence. The run stays paused; a fixed runner recovers it, or start with --set-aside-run run-1 to leave it untouched.",
  );
  const startup = new RunnerCleanupBlockedError(
    "runner_startup_reconciliation_blocked",
    [{ resource: "nativeBuildRuntime", cause: buildRecovery }],
    "Runner startup reconciliation is blocked by nativeBuildRuntime.",
  );
  const cleanup = new RunnerCleanupBlockedError(
    "runner_shutdown_cleanup_blocked",
    [{ resource: "executionHost", cause: leaf }],
    "Runner resource cleanup is blocked by one or more owned resources.",
  );
  const combined = startupFailureWithCleanup(startup, cleanup);

  const formatted = formatStartupError(combined);
  assert.match(formatted.error, /Runner startup failed/);
  assert.ok(formatted.causes && formatted.causes.length >= 3);
  assert.ok(formatted.causes.some((cause) => cause.includes("--set-aside-run run-1")));
  assert.ok(formatted.causes.some((cause) => cause.includes("Managed process cleanup remains unverified.")));
  assert.equal(
    formatted.causes.filter((cause) => cause === "Managed process cleanup remains unverified.").length,
    1,
    "duplicate nested causes are deduplicated",
  );

  // Cyclic cause graphs terminate cleanly.
  const cyclic = new Error("outer cycle") as Error & { cause?: unknown };
  cyclic.cause = cyclic;
  assert.deepEqual(formatStartupError(cyclic), { error: "outer cycle" });
});
