import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionHost } from "../src/execution-host.js";
import { desktopRequestSchema, desktopResultSchema } from "../src/desktop-contracts.js";
import { createWindowsDesktopBackend, desktopFailure } from "../src/desktop-windows.js";

const target = { windowId: "593968", processId: 41644 };

test("paste preserves a multiline Unicode prompt and defaults to no submission", () => {
  const text = "First line\n\t{ second line }\r\nسلام 🌍";
  assert.deepEqual(desktopRequestSchema.parse({ operation: "paste_text", target, text }),
    { operation: "paste_text", target, text, submit: false, focus: false });
  assert.equal(desktopRequestSchema.parse({ operation: "paste_text", target, text, submit: true }).operation, "paste_text");
  assert.deepEqual(desktopRequestSchema.parse({ operation: "paste_text", target, text, focus: true, submit: true }), { operation: "paste_text", target, text, focus: true, submit: true });
  assert.equal(desktopRequestSchema.safeParse({ operation: "paste_text", target, text, focus: "true" }).success, false);
});

test("deep inspection remains bounded and native failures have stable codes", () => {
  assert.equal(desktopRequestSchema.safeParse({ operation: "inspect", target, maxDepth: 24 }).success, true);
  assert.equal(desktopRequestSchema.safeParse({ operation: "inspect", target, maxDepth: 25 }).success, false);
  assert.equal(desktopFailure(undefined).code, "desktop_execution_failed");
  assert.equal(desktopFailure("Snapshot requires a bounded window fully inside the virtual desktop.").code, "desktop_capture_bounds");
  assert.equal(desktopFailure("Target is not the foreground window. No further input was sent.").code, "desktop_focus_lost");
  assert.equal(desktopFailure("Snapshot has no capturable visible area or exceeds the bounded capture size.").code, "desktop_capture_bounds");
  assert.equal(desktopFailure("Paste was dispatched but exact insertion could not be verified; submission withheld.").code, "desktop_verification_failed");
});

test("rejects fuzzy targets, malformed identities, invalid text and additional arguments", () => {
  for (const input of [
    { operation: "window_focus", target: { windowTitle: "Antigravity" } },
    { operation: "window_focus", target: { windowId: " ", processId: 1 } },
    { operation: "window_focus", target: { windowId: "12", processId: 0 } },
    { operation: "window_focus", target: { windowId: "12", processId: 1.5 } },
    { operation: "paste_text", target, text: "" },
    { operation: "paste_text", target, text: "a\0b" },
    { operation: "paste_text", target, text: "a".repeat(262145) },
    { operation: "paste_text", target, text: "a", submit: "true" },
    { operation: "paste_text", target, text: "a", authorize: true },
    { operation: "windows_list", target },
    { operation: "shell", command: "anything" },
  ]) assert.equal(desktopRequestSchema.safeParse(input).success, false);
});

test("result reports input dispatch, not a fabricated successful content readback", () => {
  assert.deepEqual(desktopResultSchema.parse({ operation: "paste_text", dispatched: true,
    submitted: false, clipboard: "changed_externally" }), { operation: "paste_text",
    dispatched: true, submitted: false, clipboard: "changed_externally" });
  assert.equal(desktopResultSchema.safeParse({ operation: "paste_text", dispatched: true, submitted: true,
    clipboard: "restored", inserted: true }).success, false);
  assert.equal(desktopResultSchema.safeParse({ operation: "windows_list",
    windows: [{ ...target, title: "Test", foreground: true }] }).success, true);
});

test("extended inspection carries bounded provider identity and native focus without text or values", () => {
  const bounds = { x: 1, y: 2, width: 100, height: 30 };
  const element = { index: 0, parent: null, depth: 0, name: "", controlType: "ControlType.Pane",
    enabled: true, focused: true, offscreen: false, bounds, elementId: "control:" + "b".repeat(64),
    nativeClass: "Edit", nativeEditKind: "editable", nativeFocused: true, exactFocus: true,
    capabilities: { editable: true, focusable: true, invoke: false, select: false, scroll: false,
      scrollIntoView: false, toggle: false, expandCollapse: false } };
  const snapshot = { operation: "inspect", view: "control", truncated: false, elements: [element],
    nativeFocus: { windowId: "123", className: "Edit", editKind: "editable", bounds } };
  assert.equal(desktopResultSchema.safeParse(snapshot).success, true);
  assert.equal(desktopResultSchema.safeParse({ ...snapshot, elements: [{ ...element, value: "secret" }] }).success, false);
  assert.equal(desktopResultSchema.safeParse({ ...snapshot, elements: [{ ...element, elementId: "invalid" }] }).success, false);
  assert.equal(desktopResultSchema.safeParse({ ...snapshot, elements: Array(301).fill(element) }).success, false);
});

test("Windows backend fails closed without authorization and on unsupported platforms", async () => {
  const host = new Proxy({}, { get() { throw new Error("Unexpected host access"); } }) as ExecutionHost;
  const backend = createWindowsDesktopBackend(host);
  await assert.rejects(() => backend.execute({ operation: "paste_text", target, text: "never send" },
    { authorize: () => false }), process.platform === "win32" ? /not authorized/ : /unavailable/);
});

test("Windows backend rejects a cancelled request before starting a helper", async () => {
  const host = new Proxy({}, { get() { throw new Error("Unexpected host access"); } }) as ExecutionHost;
  const backend = createWindowsDesktopBackend(host);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => backend.execute({ operation: "windows_list" }, { authorize: () => true },
    controller.signal), process.platform === "win32" ? { name: "AbortError" } : /unavailable/);
});
