import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesktopTools, desktopApprovalDescription, parseDesktopToolInput } from "../src/desktop-tools.js";
import { desktopOperations, desktopRequestSchema, type DesktopBackend } from "../src/desktop-contracts.js";
import type { ToolExecutionContext } from "../src/agent-contracts.js";

const target = { windowId: "42", processId: 7 };
const context = { runId: "test", sessionId: "test", actor: { role: "local_mcp", id: "test" } } as ToolExecutionContext;

test("all eight named desktop tools use strict operation-specific arguments", () => {
  const backend = { execute: async () => { throw new Error("must not execute"); } } satisfies DesktopBackend;
  const tools = createDesktopTools(backend);
  assert.deepEqual(tools.map((t) => t.definition.name), desktopOperations.map((o) => "desktop." + o));
  for (const tool of tools) {
    assert.equal(tool.validate({ operation: "windows_list" }).ok, false);
    const read = ["desktop.windows_list", "desktop.inspect"].includes(tool.definition.name);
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
