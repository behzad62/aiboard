import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWindowsDesktopBackend, windowsDesktopAvailable } from "../src/desktop-windows.js";
import { createRunnerInternalProcessKernel, type RunnerInternalOwnedProcess } from "../src/runner-internal-process-kernel.js";
import type { ExecutionHost } from "../src/execution-host.js";

const target = { windowId: "42", processId: 7 };
const testOptions = { skip: !windowsDesktopAvailable() };
function fakeHost(mode: "success" | "revoke-ready" | "revoke-effect" | "cancel-after" | "cleanup-fail") {
  let sink: ((metadata: { stream: string }, bytes: Uint8Array) => unknown) | undefined;
  let allowed = true, exited = false, inputClosed = false;
  const controller = new AbortController();
  const writes: string[] = [], stopEvidence: string[] = [];
  const emit = (line: string) => sink?.({ stream: "stdout" }, Buffer.from(line + "\r\n"));
  const child = {
    setOutputSink(callback: typeof sink) {
      sink = callback;
      if (mode === "revoke-ready") allowed = false;
      emit("AIBOARD_READY");
      return () => {};
    },
    async write(bytes: Uint8Array) {
      const value = Buffer.from(bytes).toString("utf8").trim();
      writes.push(value);
      if (writes.length === 1) {
        assert.equal(JSON.parse(Buffer.from(value, "base64").toString("utf8")).operation, "keypress");
        if (mode === "revoke-effect") allowed = false;
        emit("AIBOARD_EFFECT");
      } else {
        assert.equal(value, "ALLOW");
        if (mode === "cancel-after") controller.abort();
        else {
          emit(JSON.stringify({ operation: "keypress", dispatched: true }));
          exited = true;
        }
      }
    },
    async closeInput() { inputClosed = true; exited = true; },
    async reconcile() { return { state: exited ? "exited" : "running" }; },
    async closeVerified() {
      assert.ok(inputClosed);
      if (mode === "cleanup-fail") throw new Error("unverified cleanup");
      return { exitCode: writes.length === 2 && !controller.signal.aborted ? 0 : 1 };
    },
  } as unknown as RunnerInternalOwnedProcess;
  const host = { internalProcesses: { launch: async () => child }, filteredEnvironmentSource: () => ({}) } as unknown as ExecutionHost;
  return { host, writes, stopEvidence, controller, control: { authorize: () => allowed, stopped: (effect: string) => stopEvidence.push(effect) } };
}
for (const mode of ["success", "revoke-ready", "revoke-effect", "cancel-after", "cleanup-fail"] as const) {
  test("governed desktop protocol: " + mode, testOptions, async () => {
    const f = fakeHost(mode);
    const operation = createWindowsDesktopBackend(f.host).execute({ operation: "keypress", target, key: "Enter" }, f.control, f.controller.signal);
    if (mode === "success") {
      assert.deepEqual(await operation, { operation: "keypress", dispatched: true });
      assert.equal(f.writes.length, 2);
    } else {
      await assert.rejects(operation);
      if (mode === "revoke-ready") assert.equal(f.writes.length, 0);
      if (mode === "revoke-effect") assert.equal(f.writes.length, 1);
      if (mode === "cancel-after") assert.equal(f.writes.length, 2);
      assert.deepEqual(f.stopEvidence, mode === "cleanup-fail" ? [] : [
        mode === "cancel-after" ? "effect_outcome_unknown" : "no_effect",
      ]);
    }
  });
}

test("real owned Windows helper handshake lists windows", {
  skip: !windowsDesktopAvailable() || process.env.AIBOARD_LIVE_DESKTOP_TEST !== "1", timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aiboard-governed-desktop-"));
  const kernel = createRunnerInternalProcessKernel({ stateDirectory: root });
  try {
    const host = { internalProcesses: kernel, filteredEnvironmentSource: () => process.env } as unknown as ExecutionHost;
    const result = await createWindowsDesktopBackend(host).execute({ operation: "windows_list" }, { authorize: () => true });
    assert.equal(result.operation, "windows_list");
    if (result.operation === "windows_list") {
      assert.ok(result.windows.length > 0);
      assert.ok(result.windows.some((window) => window.foreground));
    }
  } finally { await kernel.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

for (const recoverySucceeds of [true, false]) {
  test("paste cancellation records stop only after independent recovery: " + recoverySucceeds, testOptions, async () => {
    const controller = new AbortController();
    const evidence: string[] = [];
    let launches = 0, recoveryClosed = false, primaryExited = false;
    let sink: ((metadata: { stream: string }, bytes: Uint8Array) => unknown) | undefined;
    const primary = {
      setOutputSink(callback: typeof sink) {
        sink = callback; sink?.({ stream: "stdout" }, Buffer.from("AIBOARD_READY\n")); return () => {};
      },
      async write(bytes: Uint8Array) {
        const text = Buffer.from(bytes).toString().trim();
        if (text === "ALLOW") controller.abort();
        else sink?.({ stream: "stdout" }, Buffer.from("AIBOARD_EFFECT\n"));
      },
      async closeInput() { primaryExited = true; },
      async reconcile() { return { state: primaryExited ? "exited" : "running" }; },
      async closeVerified() { return { exitCode: 1 }; },
    } as unknown as RunnerInternalOwnedProcess;
    const recovery = {
      setOutputSink(callback: typeof sink) {
        callback?.({ stream: "stdout" }, Buffer.from(recoverySucceeds ? "restored\n" : "recovery_uncertain\n")); return () => {};
      },
      async reconcile() { return { state: "exited" }; },
      async closeVerified() { recoveryClosed = true; return { exitCode: recoverySucceeds ? 0 : 3 }; },
    } as unknown as RunnerInternalOwnedProcess;
    const host = {
      internalProcesses: { launch: async () => ++launches === 1 ? primary : recovery },
      filteredEnvironmentSource: () => ({}),
    } as unknown as ExecutionHost;
    await assert.rejects(createWindowsDesktopBackend(host).execute(
      { operation: "paste_text", target, text: "fixture", submit: false },
      { authorize: () => true, stopped: (effect) => { assert.equal(recoveryClosed, true); evidence.push(effect); } },
      controller.signal,
    ));
    assert.equal(launches, 2);
    assert.equal(recoveryClosed, true);
    assert.deepEqual(evidence, recoverySucceeds ? ["effect_outcome_unknown"] : []);
  });
}
