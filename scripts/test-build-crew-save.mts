/** Regression checks for pushing saved Build crew settings on launcher-paired sessions. */
import assert from "node:assert/strict";
import {
  clearLauncherSession,
  storeLauncherSession,
} from "../lib/client/local-runner-handoff";
import { buildCrewFromDiscussion, selectBuildCrewRuntimes } from "../lib/client/build-crew";
import { syncSavedBuildCrewIfPaused } from "../lib/client/native-build-engine";
import type { Discussion } from "../lib/db/schema";

function installMemorySessionStorage(): () => void {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const map = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  (globalThis as { window?: unknown }).window = { sessionStorage };
  return () => {
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  };
}

const persistedLauncherDiscussion: Discussion = {
  id: "runner-build-native-crew-test",
  topic: "Test crew save",
  mode: "build",
  effort: "high",
  status: "stopped",
  modelIds: JSON.stringify([
    "anthropic:claude-opus-5-5",
    "chatgpt:gpt-6.2-sol",
    "deepseek:deepseek-flash",
  ]),
  judgeModelId: "anthropic:claude-opus-5-5",
  reviewerModelId: "chatgpt:gpt-6.2-sol",
  buildArchitectReasoningEffort: "high",
  buildReviewerReasoningEffort: "xhigh",
  buildWorkers: JSON.stringify([
    { modelId: "deepseek:deepseek-flash", reasoningEffort: "default" },
  ]),
  attachmentIds: null,
  projectFolderName: null,
  runnerUrl: "http://127.0.0.1:61894",
  // Launcher-paired records intentionally persist runnerToken as null.
  runnerToken: null,
  runnerAccess: "full",
  nativeBuildRunId: "native-crew-test",
  nativeBuildRequestedAt: null,
  nativeBuildPassStartedAt: "2026-12-01T00:00:00.000Z",
  buildRunPolicy: "finish",
  buildStopReason: "blocked",
  buildStoppedAt: "2026-12-01T00:00:00.000Z",
  currentRound: 0,
  maxRounds: 0,
  convergenceScore: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const restoreWindow = installMemorySessionStorage();
try {
  // 1. Launcher-paired Build with runnerToken: null resolves tab session token and applies crew when paused.
  storeLauncherSession({
    instanceId: "inst-crew-test",
    port: 61894,
    sessionToken: "launcher-secret-token",
    pairedAt: "2026-12-01T00:00:00.000Z",
    kind: "runner",
  });

  const appliedCalls: Array<{ url: string; token: string; runId: string; reviewer: string | null }> = [];
  const appliedWhenPaused = await syncSavedBuildCrewIfPaused(persistedLauncherDiscussion, {
    getRun: async (connection, runId) => {
      assert.equal(connection.url, "http://127.0.0.1:61894");
      assert.equal(connection.token, "launcher-secret-token");
      assert.equal(runId, "native-crew-test");
      return { state: "paused" };
    },
    applyCrew: async (connection, discussion, runId) => {
      const crew = buildCrewFromDiscussion(discussion);
      assert.ok(crew);
      const selected = selectBuildCrewRuntimes(crew!);
      assert.equal(selected.reviewerRuntimeId, "chatgpt:gpt-6.2-sol");
      assert.ok(selected.verifierRuntimeIds.includes("chatgpt:gpt-6.2-sol"));
      appliedCalls.push({
        url: connection.url,
        token: connection.token,
        runId,
        reviewer: selected.reviewerRuntimeId,
      });
    },
  });

  assert.equal(appliedWhenPaused, true, "launcher-paired paused Build must push saved crew changes");
  assert.deepEqual(appliedCalls, [
    {
      url: "http://127.0.0.1:61894",
      token: "launcher-secret-token",
      runId: "native-crew-test",
      reviewer: "chatgpt:gpt-6.2-sol",
    },
  ]);

  // 2. Running Build defers crew push until Resume.
  let applyCalledWhileRunning = false;
  const appliedWhenRunning = await syncSavedBuildCrewIfPaused(persistedLauncherDiscussion, {
    getRun: async () => ({ state: "running" }),
    applyCrew: async () => {
      applyCalledWhileRunning = true;
    },
  });
  assert.equal(appliedWhenRunning, false);
  assert.equal(applyCalledWhileRunning, false);

  // 3. Disconnected session (no launcher token and runnerToken: null) is a safe no-op.
  clearLauncherSession();
  let getRunCalledWithoutToken = false;
  const appliedWhenDisconnected = await syncSavedBuildCrewIfPaused(persistedLauncherDiscussion, {
    getRun: async () => {
      getRunCalledWithoutToken = true;
      return { state: "paused" };
    },
    applyCrew: async () => {
      throw new Error("should not apply without a resolved connection");
    },
  });
  assert.equal(appliedWhenDisconnected, false);
  assert.equal(getRunCalledWithoutToken, false);

  console.log("PASS build crew save: resolves launcher session token for paused Builds and defers when running");
} finally {
  clearLauncherSession();
  restoreWindow();
}
