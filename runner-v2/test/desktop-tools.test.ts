import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "../src/artifact-store.js";
import { RUNNER_VISUAL_TOOLS } from "../src/image-tools.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesktopTools, desktopApprovalDescription, parseDesktopToolInput } from "../src/desktop-tools.js";
import { desktopOperations, desktopRequestSchema, type DesktopBackend } from "../src/desktop-contracts.js";
import type { ToolExecutionContext } from "../src/agent-contracts.js";

const target = { windowId: "42", processId: 7 };
const context = { runId: "test", sessionId: "test", actor: { role: "local_mcp", id: "test" } } as ToolExecutionContext;

test("all fifteen named desktop tools use strict operation-specific arguments", () => {
  const backend = { execute: async () => { throw new Error("must not execute"); } } satisfies DesktopBackend;
  const tools = createDesktopTools(backend);
  assert.deepEqual(tools.map((t) => t.definition.name), desktopOperations.map((o) => "desktop." + o));
  for (const tool of tools) {
    assert.equal(tool.validate({ operation: "windows_list" }).ok, false);
    const read = ["desktop.windows_list", "desktop.inspect", "desktop.wait_for", "desktop.snapshot", "desktop.clipboard_get"].includes(tool.definition.name);
    assert.equal(tool.definition.readOnly, read);
    assert.equal(tool.definition.effect, read ? "none" : "external");
  }
  assert.deepEqual(parseDesktopToolInput("click", { target, x: -300, y: 15 }), {
    ok: true, value: { target, x: -300, y: 15, button: "left", count: 1, operation: "click" },
  });
  assert.equal(parseDesktopToolInput("click", { target, x: 1, y: 2, count: 3 }).ok, false);
  assert.equal(parseDesktopToolInput("keypress", { target, key: "{ENTER}{ENTER}" }).ok, false);
  assert.equal(parseDesktopToolInput("keypress", { target, key: "V", modifiers: ["Control", "Control"] }).ok, false);
  assert.equal(parseDesktopToolInput("scroll", { target, x: 0, y: 0, axis: "vertical", steps: 0 }).ok, false);
  assert.equal(parseDesktopToolInput("window_resize", { target, mode: "maximize", x: 1 }).ok, false);
  assert.equal(parseDesktopToolInput("window_resize", { target, mode: "bounds", x: 1, y: 2, width: 600, height: 400 }).ok, true);
  assert.equal(parseDesktopToolInput("window_resize", { target, mode: "bounds", x: 1, y: 2, width: 0, height: 400 }).ok, false);
  assert.equal(parseDesktopToolInput("inspect", { target, maxElements: 301 }).ok, false);
  assert.equal(desktopRequestSchema.safeParse({ operation: "inspect", target }).success, true);
});

test("element clicks and accessibility view are strict, approved, and preserve legacy coordinate calls", () => {
  const elementId = "raw:" + "a".repeat(64);
  assert.deepEqual(parseDesktopToolInput("click", { target, elementId }), {
    ok: true, value: { target, elementId, button: "left", count: 1, operation: "click" },
  });
  for (const input of [{ target }, { target, x: 1 }, { target, y: 1 }, { target, elementId, x: 1, y: 2 },
    { target, elementId: "raw:not-an-identity" }]) {
    assert.equal(parseDesktopToolInput("click", input).ok, false);
  }
  assert.match(desktopApprovalDescription("desktop.click", { target, elementId }), /element raw:/);
  assert.equal(parseDesktopToolInput("inspect", { target, view: "raw" }).ok, true);
  assert.equal(parseDesktopToolInput("inspect", { target, view: "unbounded" }).ok, false);
  assert.match(desktopApprovalDescription("desktop.inspect", { target, view: "raw" }), /view=raw/);
});

test("authorization is required before dispatch, including for inspection", async () => {
  let dispatched = 0;
  const backend: DesktopBackend = { execute: async () => { dispatched++; return { operation: "windows_list", windows: [] }; } };
  const tool = createDesktopTools(backend).find((t) => t.definition.name === "desktop.windows_list")!;
  const input = tool.validate({});
  assert.equal(input.ok, true);
  if (!input.ok) throw new Error("invalid fixture");
  await assert.rejects(tool.execute(input.value, context), /not authorized/);
  await assert.rejects(tool.execute(input.value, { ...context, desktop: { authorize: () => false } }), /not authorized/);
  assert.equal(dispatched, 0);
  const result = await tool.execute(input.value, { ...context, desktop: { authorize: () => true } });
  assert.equal(result.isError, false);
  assert.equal(dispatched, 1);
});

test("approval summaries identify target and submission without leaking paste payload", () => {
  const text = "private line\n{literal}";
  const summary = desktopApprovalDescription("desktop.paste_text", { target, text, submit: true });
  assert.match(summary, /window 42 \(PID 7\)/);
  assert.match(summary, /submit=true/);
  assert.ok(!summary.includes(text));
  assert.match(desktopApprovalDescription("desktop.keypress", { target, key: "V", modifiers: ["Control"] }), /Control\+V/);
  assert.throws(() => desktopApprovalDescription("desktop.paste_text", { target, text, submit: "true" }), /Invalid/);
});

test("interaction V3 validates exact location alternatives, bounded waits, drag and keys", () => {
  const elementId = "raw:" + "a".repeat(64);
  for (const op of ["move", "scroll"] as const) {
    const extra = op === "scroll" ? { axis: "vertical", steps: -1 } : {};
    assert.equal(parseDesktopToolInput(op, { target, elementId, ...extra }).ok, true);
    assert.equal(parseDesktopToolInput(op, { target, x: 1, y: 2, ...extra }).ok, true);
    for (const location of [{}, { x: 1 }, { elementId, x: 1, y: 2 }])
      assert.equal(parseDesktopToolInput(op, { target, ...location, ...extra }).ok, false);
  }
  assert.equal(parseDesktopToolInput("drag", { target, from: { x: 1, y: 2 }, to: { x: 101, y: 102 } }).ok, true);
  assert.equal(parseDesktopToolInput("drag", { target, from: { x: 1, y: 2 }, to: { x: 2, y: 2 } }).ok, false);
  assert.equal(parseDesktopToolInput("drag", { target, from: { x: 1, y: 2 }, to: { x: 3000, y: 2 } }).ok, false);
  assert.equal(parseDesktopToolInput("keypress", { target, key: "F24", modifiers: ["Win"] }).ok, true);
  assert.equal(parseDesktopToolInput("keypress", { target, key: "Win", modifiers: ["Win"] }).ok, false);
  assert.equal(parseDesktopToolInput("keypress", { target, key: "F25" }).ok, false);
  assert.equal(parseDesktopToolInput("wait_for", { target, condition: "active_window" }).ok, true);
  assert.equal(parseDesktopToolInput("wait_for", { target, condition: "active_window", selector: { name: "x" } }).ok, false);
  assert.equal(parseDesktopToolInput("wait_for", { target, condition: "text_exists", selector: { controlType: "ControlType.Button" } }).ok, false);
  assert.equal(parseDesktopToolInput("wait_for", { target, condition: "focused_element", selector: { controlType: "ControlType.Edit" } }).ok, true);
  assert.equal(parseDesktopToolInput("wait_for", { target, condition: "element_exists", selector: { name: "x" }, timeoutMs: 4001 }).ok, false);
  const label = "private fixture label";
  assert.ok(!desktopApprovalDescription("desktop.wait_for", { target, condition: "text_exists", selector: { name: label } }).includes(label));
});
test("efficiency V4 bounds snapshot and clipboard schemas and disallows arbitrary batch actions", () => {
  const actions = [{ operation: "move", x: 10, y: 20 }, { operation: "keypress", key: "F13" }];
  assert.equal(parseDesktopToolInput("batch", { target, actions }).ok, true);
  assert.equal(parseDesktopToolInput("batch", { target, actions: [] }).ok, false);
  assert.equal(parseDesktopToolInput("batch", { target, actions: Array(5).fill(actions[0]) }).ok, false);
  assert.equal(parseDesktopToolInput("batch", { target, actions: [{ operation: "clipboard_set", expectedSequence: 1, text: "x" }] }).ok, false);
  assert.equal(parseDesktopToolInput("batch", { target, actions: [{ ...actions[0], target }] }).ok, false);
  assert.equal(parseDesktopToolInput("batch", { target, actions: [{ operation: "click", x: 1 }] }).ok, false);
  assert.equal(parseDesktopToolInput("snapshot", { target, maxElements: 51 }).ok, false);
  assert.equal(parseDesktopToolInput("snapshot", { target, annotated: false }).ok, true);
  assert.equal(parseDesktopToolInput("clipboard_get", { text: "x" }).ok, false);
  assert.equal(parseDesktopToolInput("clipboard_set", { expectedSequence: 123, text: "safe fixture" }).ok, true);
  assert.equal(parseDesktopToolInput("clipboard_set", { text: "no CAS" }).ok, false);
  assert.equal(parseDesktopToolInput("clipboard_set", { expectedSequence: -1, text: "x" }).ok, false);
  assert.equal(parseDesktopToolInput("clipboard_set", { expectedSequence: 1, text: "x\0y" }).ok, false);
  assert.equal(parseDesktopToolInput("clipboard_set", { expectedSequence: 1, text: "x".repeat(16385) }).ok, false);
  assert.ok(!desktopApprovalDescription("desktop.clipboard_set", { expectedSequence: 4, text: "secret canary" }).includes("secret canary"));
  assert.match(desktopApprovalDescription("desktop.batch", { target, actions }), /Move.*Key/);
});

test("batch stops after failure or withdrawn approval, validates each action on the shared target, and never replays", async () => {
  for (const mode of ["success", "failure", "revocation", "cancel", "missing-stop"] as const) {
    const calls: unknown[] = [];
    let allowed = true;
    const abort = new AbortController();
    const stop: string[] = [];
    const progress: number[] = [];
    const backend: DesktopBackend = {
      async execute(request, control) {
        assert.ok(control.authorize());
        calls.push(request);
        if (mode === "failure" && calls.length === 2) { control.stopped?.("effect_outcome_unknown"); throw new Error("fixture refused"); }
        if (mode === "revocation") allowed = false;
        if (mode === "cancel") abort.abort();
        if (mode !== "missing-stop") control.stopped?.("effect_outcome_unknown");
        return { operation: "keypress", dispatched: true };
      },
    };
    const tool = createDesktopTools(backend).find(t => t.definition.name === "desktop.batch")!;
    const input = tool.validate({ target, actions: [{ operation: "keypress", key: "F13" },
      { operation: "keypress", key: "F14" }, { operation: "keypress", key: "F15" }] });
    assert.ok(input.ok);
    if (!input.ok) throw new Error("invalid fixture");
    const ctx = { ...context, signal: abort.signal, desktop: { authorize: () => allowed, stopped: (effect: string) => stop.push(effect), batchProgress: (completed: number) => progress.push(completed) } };
    if (mode === "success") {
      const r = await tool.execute(input.value, ctx);
      assert.equal(r.isError, false);
      assert.equal(calls.length, 3);
      assert.deepEqual(stop, ["effect_outcome_unknown"]);
    } else {
      const r = await tool.execute(input.value, ctx);
      assert.equal(r.isError, true);
      assert.match(r.error?.message ?? "", mode === "missing-stop" ? /Batch stopped after 0 of 3/ : /Batch stopped after 1 of 3/);
      assert.equal(calls.length, mode === "failure" ? 2 : 1);
      const evidence = r.content.find(b => b.type === "json");
      assert.equal(evidence?.type === "json" && (evidence.value as { completed: number }).completed, mode === "missing-stop" ? 0 : 1);
      assert.deepEqual(stop, mode === "missing-stop" ? [] : ["effect_outcome_unknown"]);
    }
    assert.deepEqual(progress, mode === "success" ? [1, 2, 3] : mode === "missing-stop" ? [] : [1]);
    for (const call of calls) assert.deepEqual((call as {target: unknown}).target, target);
  }
});
test("snapshot returns verified JPEG artifact and matching tree, never base64 in text metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desktop-v4-artifact-"));
  const artifacts = new ArtifactStore(directory);
  const data = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAMABQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDQooor648MKKKKAP/Z";
  let width = 20;
  const backend: DesktopBackend = {
    async execute() {
      return { operation: "snapshot", truncated: false, elements: [], image: {
        data, mimeType: "image/jpeg", width, height: 12,
        source: { x: 10, y: 20, width: 40, height: 24 }, annotated: false, markers: [],
      } };
    },
  };
  try {
    const tool = createDesktopTools(backend, artifacts).find(t => t.definition.name === "desktop.snapshot")!;
    const input = tool.validate({ target, annotated: false });
    assert.ok(input.ok);
    if (!input.ok) throw new Error("invalid fixture");
    const ctx = { ...context, desktop: { authorize: () => true } };
    const output = await tool.execute(input.value, ctx);
    assert.equal(output.isError, false);
    assert.ok(RUNNER_VISUAL_TOOLS.has("desktop.snapshot"));
    assert.equal(output.content[0]?.type, "text");
    const text = output.content[0]?.type === "text" ? output.content[0].text : "";
    assert.ok(!text.includes(data));
    assert.equal(JSON.parse(text).image.width, 20);
    const original = output.content.find(b => b.type === "artifact" && !b.visual);
    assert.ok(original && original.type === "artifact");
    if (!original || original.type !== "artifact") throw new Error("missing artifact");
    assert.deepEqual(await artifacts.get(original.hash), Buffer.from(data, "base64"));
    assert.ok(output.content.some(b => b.type === "artifact" && !!b.visual));
    width = 19;
    await assert.rejects(tool.execute(input.value, ctx), /metadata did not match/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});