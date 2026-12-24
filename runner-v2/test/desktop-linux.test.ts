import assert from "node:assert/strict";
import { test } from "node:test";
import { createLinuxDesktopBackend, isLinuxWindowId, linuxDesktopConfigured, runLinuxDesktopHelper } from "../src/desktop-linux.js";
import type { ExecutionHost } from "../src/execution-host.js";
import type { RunnerInternalOwnedProcess } from "../src/runner-internal-process-kernel.js";

const target = { windowId: "x11:800003:4405169", processId: 42 };
const environment = { DISPLAY: ":8", XDG_SESSION_TYPE: "x11", DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/test" };
const linux = { skip: !linuxDesktopConfigured(environment) };

test("Linux desktop discovery refuses headless, forwarded, and Wayland sessions", () => {
  assert.equal(linuxDesktopConfigured({}), false);
  assert.equal(linuxDesktopConfigured({ ...environment, DISPLAY: "localhost:10.0" }), false);
  assert.equal(linuxDesktopConfigured({ ...environment, WAYLAND_DISPLAY: "wayland-0" }), false);
  assert.equal(linuxDesktopConfigured({ ...environment, XDG_SESSION_TYPE: "wayland" }), false);
  assert.equal(isLinuxWindowId(target.windowId), true);
  for (const id of ["42", "x11:0:1", "x11:123456789:1", "x11:ff:0", "x11:FF:1"]) assert.equal(isLinuxWindowId(id), false);
});

function fakeHelper(mode: "ok" | "withdraw" | "cancel" | "unverified") {
  const controller = new AbortController();
  const writes: string[] = [];
  const stopped: string[] = [];
  let authorized = true;
  const control = { authorize: () => authorized, stopped: (effect: string) => stopped.push(effect) };
  const host = {
    filteredEnvironmentSource: () => ({ ...environment, PYTHONPATH: "/model-controlled", SOME_TOKEN: "private" }),
    internalProcesses: {
      launch: async ({ environment: launched, executable, arguments: args }: {
        environment: Record<string, string>; executable: string; arguments: string[];
      }) => {
        assert.equal(executable, "/usr/bin/python3");
        assert.equal(args[0], "-IB");
        assert.equal(args.length, 2);
        assert.equal(launched.PYTHONPATH, undefined);
        assert.equal(launched.SOME_TOKEN, undefined);
        let sink: (metadata: { stream: string }, chunk: Uint8Array) => void;
        let request: Record<string, unknown>, exited = false, closed = false;
        const emit = (message: string) => sink({ stream: "stdout" }, Buffer.from(message));
        const element = { index: 0, parent: null, depth: 0, name: "Fixture", controlType: "push button",
          elementId: "raw:" + "a".repeat(64), enabled: true, focused: false, offscreen: false, bounds: null };
        return {
          setOutputSink(callback: typeof sink) {
            sink = callback;
            emit("AIBOARD_");
            emit("READY\n");
          },
          async write(bytes: Uint8Array) {
            const data = Buffer.from(bytes).toString("utf8").trim();
            writes.push(data);
            if (data !== "ALLOW") {
              request = JSON.parse(data);
              if (mode === "withdraw") authorized = false;
              emit("AIBOARD_EFFECT\n");
              return;
            }
            if (mode === "cancel") controller.abort();
            const result = request.operation === "inspect" ? { truncated: false, elements: [element] }
              : request.operation === "clipboard_get" ? { version: "b".repeat(64), format: "empty", text: null }
              : request.operation === "clipboard_set" ? { version: "c".repeat(64), written: true }
              : request.operation === "click" ? { dispatched: true, count: 1 } : { dispatched: true };
            emit(JSON.stringify({ operation: request.operation, ...result }) + "\n");
            exited = true;
          },
          async closeInput() { closed = true; },
          async reconcile() { return { state: exited ? "exited" : "running" }; },
          async closeVerified() {
            assert.equal(closed, true);
            if (mode === "unverified") throw new Error("stop unverified");
            return { exitCode: exited ? 0 : 1 };
          },
        } as unknown as RunnerInternalOwnedProcess;
      },
    },
  } as unknown as ExecutionHost;
  return { host, control, writes, stopped, signal: controller.signal };
}

for (const mode of ["ok", "withdraw", "cancel", "unverified"] as const) {
  test("Linux helper requires fresh authorization and verified process retirement: " + mode, linux, async () => {
    const f = fakeHelper(mode);
    const request = { operation: "keypress", target, key: "Enter" };
    const result = runLinuxDesktopHelper(f.host, request, f.control, f.signal, true);
    if (mode === "ok") assert.deepEqual(await result, { operation: "keypress", dispatched: true });
    else await assert.rejects(result);
    assert.equal(f.writes.length, mode === "withdraw" ? 1 : 2);
    assert.deepEqual(f.stopped, mode === "unverified" ? [] :
      [mode === "withdraw" ? "no_effect" : "effect_outcome_unknown"]);
    if (mode === "unverified") {
      await assert.rejects(runLinuxDesktopHelper(f.host, request, f.control, undefined, true), /stop unverified/);
      assert.equal(f.writes.length, 2, "a second request cannot start while the first stop is unproved");
      assert.deepEqual(f.stopped, ["no_effect"]);
    }
  });
}

test("Linux accessibility tickets and clipboard generations are scoped and consumed", linux, async () => {
  const f = fakeHelper("ok");
  const backend = createLinuxDesktopBackend(f.host);
  const result = await backend.execute({ operation: "inspect", view: "raw", target }, f.control);
  assert.equal(result.operation, "inspect");
  if (result.operation !== "inspect") return;
  const ticket = result.elements[0]!.elementId!;
  assert.notEqual(ticket, "raw:" + "a".repeat(64));
  const click = { operation: "click", target, elementId: ticket } as const;
  await backend.execute(click, f.control);
  assert.equal(JSON.parse(f.writes[2]!).elementId, "raw:" + "a".repeat(64));
  await assert.rejects(backend.execute(click, f.control), { code: "desktop_observation_stale" });
  const clip = await backend.execute({ operation: "clipboard_get" }, f.control);
  assert.equal(clip.operation, "clipboard_get");
  if (clip.operation !== "clipboard_get") return;
  assert.equal("version" in clip, false);
  const set = { operation: "clipboard_set", expectedSequence: clip.sequence, text: "literal é\n🙂" } as const;
  await backend.execute(set, f.control);
  assert.equal(JSON.parse(f.writes[6]!).expectedVersion, "b".repeat(64));
  await assert.rejects(backend.execute(set, f.control), { code: "desktop_clipboard_changed" });
});

test("Linux desktop tools run through the managed helper on an isolated GTK session", {
  skip: process.env.AIBOARD_LINUX_DESKTOP_LIVE !== "1",
}, async (t) => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createRunnerInternalProcessKernel } = await import("../src/runner-internal-process-kernel.js");
  const { probeLinuxDesktop } = await import("../src/desktop-linux.js");
  const { captureDesktopScreenshot } = await import("../src/screenshot-capture.js");
  const { probeImage } = await import("../src/image-inspection.js");
  const { createDesktopTools } = await import("../src/desktop-tools.js");
  const directory = await mkdtemp(join(tmpdir(), "aiboard-linux-desktop-"));
  const kernel = createRunnerInternalProcessKernel({ stateDirectory: directory });
  t.after(async () => { await kernel.close(); await rm(directory, { recursive: true, force: true }); });
  const host = { internalProcesses: kernel, filteredEnvironmentSource: () => process.env } as unknown as ExecutionHost;
  const control = { authorize: () => true, stopped: () => {} };
  const backend = createLinuxDesktopBackend(host);
  const execute = (input: Parameters<typeof backend.execute>[0]) => backend.execute(input, control);
  assert.equal(await probeLinuxDesktop(host), true);
  const listed = await execute({ operation: "windows_list" });
  assert.equal(listed.operation, "windows_list");
  if (listed.operation !== "windows_list") return;
  const fixture = listed.windows.find(window => window.title === "AIBoard Linux desktop fixture");
  assert.ok(fixture);
  const target = { windowId: fixture.windowId, processId: fixture.processId };
  const waitFor = async (name: string) => {
    const result = await execute({ operation: "wait_for", target, condition: "text_exists", selector: { name } });
    assert.ok(result.operation === "wait_for" && result.matched, JSON.stringify(result));
  };
  assert.deepEqual(await execute({ operation: "window_focus", target }), { operation: "window_focus", focused: true });
  const first = await execute({ operation: "clipboard_get" });
  assert.equal(first.operation, "clipboard_get");
  if (first.operation !== "clipboard_get") return;
  await execute({ operation: "clipboard_set", expectedSequence: first.sequence, text: "clipboard é 🙂" });
  await execute({ operation: "paste_text", target, text: "ASCII é 🙂", submit: true, focus: true });
  await waitFor("Submission verified");
  const snapshot = await execute({ operation: "snapshot", target, view: "raw" });
  assert.equal(snapshot.operation, "snapshot");
  if (snapshot.operation !== "snapshot" || !snapshot.image) assert.fail("Missing snapshot.");
  assert.equal(probeImage(Buffer.from(snapshot.image.data, "base64")).mediaType, "image/jpeg");
  const editor = snapshot.elements.find(element => element.controlType === "text" && !element.focused && element.nativeEditKind === "editable");
  assert.ok(editor?.elementId);
  await execute({ operation: "click", target, elementId: editor.elementId });
  await execute({ operation: "paste_text", target, text: "line one\nline two\t{braces} 🙂" });
  await waitFor("Multiline insertion verified");
  const clipboard = await execute({ operation: "clipboard_get" });
  assert.ok(clipboard.operation === "clipboard_get" && clipboard.text === "clipboard é 🙂");
  const inspected = await execute({ operation: "inspect", target });
  if (inspected.operation !== "inspect") assert.fail("Missing accessibility tree.");
  const button = inspected.elements.find(element => element.name === "Fixture button");
  assert.ok(button?.elementId && button.bounds);
  await execute({ operation: "move", target, elementId: button.elementId });
  await assert.rejects(execute({ operation: "click", target, elementId: button.elementId }), { code: "desktop_observation_stale" });
  const x = button.bounds.x + 30, y = button.bounds.y + 15;
  const batch = createDesktopTools(backend).find(tool => tool.definition.name === "desktop.batch")!;
  const batchInput = batch.validate({ target, actions: [{ operation: "click", x, y }, { operation: "keypress", key: "Tab" }] });
  assert.ok(batchInput.ok);
  const result = await batch.execute(batchInput.value, {
    runId: "test-run", sessionId: "test-session", actor: { id: "test", role: "remote" }, desktop: control,
  });
  assert.equal(result.isError, false, JSON.stringify(result));
  await waitFor("Fixture clicked");
  await execute({ operation: "scroll", target, x, y, axis: "vertical", steps: -1 });
  await execute({ operation: "drag", target, from: { x, y }, to: { x: x + 35, y } });
  await execute({ operation: "window_resize", target, mode: "maximize" });
  const resized = await execute({ operation: "window_resize", target, mode: "bounds", x: 120, y: 145, width: 450, height: 350 });
  assert.ok(resized.operation === "window_resize" && resized.bounds.width === 450);
  const image = await captureDesktopScreenshot(host, { target: "monitor" }, undefined, control);
  assert.equal(probeImage(image).width, 1000);
  const window = await captureDesktopScreenshot(host, { target: "window", windowTitle: fixture.title }, undefined, control);
  assert.equal(probeImage(window).mediaType, "image/png");
  const region = await captureDesktopScreenshot(host, { target: "region", x: 20, y: 30, width: 90, height: 75 }, undefined, control);
  assert.equal(probeImage(region).height, 75);
  const lock = join(process.env.XDG_RUNTIME_DIR!, "locked");
  await writeFile(lock, "");
  await assert.rejects(execute({ operation: "keypress", target, key: "Enter" }), { code: "desktop_unavailable" });
  await assert.rejects(captureDesktopScreenshot(host, { target: "monitor" }, undefined, control), { code: "desktop_unavailable" });
  assert.equal(kernel.activeCount(), 0);
});
