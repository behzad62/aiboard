import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { NativeTool, ToolCallBlock } from "../src/agent-contracts.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { ToolBroker } from "../src/tool-broker.js";
import { externalEffectReferences } from "../src/worker-runtime.js";
import {
  toolInvocationFingerprint,
  toolInvocationKey,
} from "../src/tool-ledger.js";

test("completed side effects replay their durable result after broker restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-tool-ledger-replay-"));
  const database = join(root, "ledger.sqlite");
  let executions = 0;
  let recoveredLedger: SqliteToolLedger | undefined;
  try {
    const firstLedger = new SqliteToolLedger(database);
    const first = broker(root, firstLedger, () => executions++);
    const result = await first.invoke(call("write_1", "one"), context());
    assert.equal(result.isError, false);
    firstLedger.close();

    recoveredLedger = new SqliteToolLedger(database);
    const recovered = broker(root, recoveredLedger, () => executions++);
    const replay = await recovered.invoke(call("write_1", "one"), context());
    assert.deepEqual(replay, result);
    assert.equal(executions, 1);
    assert.deepEqual(
      recoveredLedger.events(toolInvocationKey(context(), "write_1")).map((event) => event.type),
      ["tool.started", "tool.completed"]
    );
    const runEvents = recoveredLedger.listRun("run_1");
    assert.equal(runEvents.length, 2);
    assert.equal(runEvents[0].sessionId, "session_1");
    assert.equal(runEvents[0].callId, "write_1");
    assert.equal(runEvents[0].toolName, "write_value");
    assert.equal(runEvents[0].effect, "external");
    assert.equal(runEvents[0].access?.capability, "external");
    assert.equal(runEvents[0].outsideWorkspace, false);
    assert.deepEqual(externalEffectReferences(runEvents, "session_1"), [
      {
        kind: "external",
        idempotencyKey: toolInvocationKey(context(), "write_1"),
      },
    ]);
  } finally {
    recoveredLedger?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("in-doubt mutation is not repeated and conflicting reuse is rejected", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-tool-ledger-doubt-"));
  const ledger = new SqliteToolLedger(join(root, "ledger.sqlite"));
  let executions = 0;
  try {
    const original = call("write_1", "one");
    ledger.begin({
      key: toolInvocationKey(context(), original.callId),
      fingerprint: toolInvocationFingerprint(original),
      callId: original.callId,
      toolName: original.name,
      runId: "run_1",
      sessionId: "session_1",
      replaySafe: false,
      effect: "workspace",
      access: { capability: "workspace" },
      outsideWorkspace: false,
      occurredAt: "2026-07-11T00:00:00.000Z",
    });
    const recovered = broker(root, ledger, () => executions++);
    const uncertain = await recovered.invoke(original, context());
    assert.equal(uncertain.error?.code, "reconciliation_required");
    const conflict = await recovered.invoke(call("write_1", "different"), context());
    assert.equal(conflict.error?.code, "idempotency_conflict");
    assert.equal(executions, 0);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function broker(
  workspacePath: string,
  ledger: SqliteToolLedger,
  onExecute: () => void
): ToolBroker {
  const valueTool: NativeTool<{ value: string }> = {
    definition: {
      name: "write_value",
      description: "Perform one side effect",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "external",
    },
    validate: (input) =>
      typeof input === "object" &&
      input !== null &&
      typeof (input as { value?: unknown }).value === "string"
        ? { ok: true, value: input as { value: string } }
        : { ok: false, issues: ["value required"] },
    execute: async (input) => {
      onExecute();
      return {
        content: [{ type: "json", value: { written: input.value } }],
        isError: false,
      };
    },
  };
  const result = new ToolBroker({
    permissionProfile: "full",
    workspacePath,
    ledger,
  });
  result.register(valueTool);
  return result;
}

function call(callId: string, value: string): ToolCallBlock {
  return {
    type: "tool_call",
    callId,
    name: "write_value",
    arguments: { value },
  };
}

function context() {
  return {
    runId: "run_1",
    sessionId: "session_1",
    actor: { role: "worker" as const, id: "worker_1" },
  };
}

test("desktop paste fingerprint is deterministic without persisting literal prompt text", () => {
  const privateText = "distinctive private desktop prompt\nline 2";
  const call = { type: "tool_call" as const, callId: "desktop-key", name: "desktop.paste_text",
    arguments: { target: { windowId: "42", processId: 7 }, text: privateText, submit: true } };
  const fingerprint = toolInvocationFingerprint(call);
  assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(fingerprint, toolInvocationFingerprint(call));
  assert.notEqual(fingerprint, toolInvocationFingerprint({ ...call, arguments: { ...call.arguments, text: "different" } }));
  const root = mkdtempSync(join(tmpdir(), "aiboard-desktop-ledger-"));
  const ledger = new SqliteToolLedger(join(root, "ledger.sqlite"));
  try {
    ledger.begin({ key: toolInvocationKey(context(), call.callId), fingerprint, callId: call.callId,
      toolName: call.name, runId: "run_1", sessionId: "session_1", replaySafe: false, effect: "external",
      access: { capability: call.name }, outsideWorkspace: false, occurredAt: "2026-12-14T00:00:00.000Z" });
    const events = ledger.events(toolInvocationKey(context(), call.callId));
    assert.equal(events[0]?.fingerprint, fingerprint);
    assert.ok(!JSON.stringify(events).includes(privateText));
  } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("private clipboard output bypasses plaintext artifacts and ledger, including replay after restart", async () => {
  const { ArtifactStore } = await import("../src/artifact-store.js");
  const { createDesktopTools } = await import("../src/desktop-tools.js");
  const root = mkdtempSync(join(tmpdir(), "aiboard-clipboard-private-"));
  const db = join(root, "ledger.sqlite");
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  let ledger = new SqliteToolLedger(db);
  let executions = 0;
  const text = "private-clipboard-canary-" + "X".repeat(12000);
  const makeBroker = () => {
    const b = new ToolBroker({ permissionProfile: "full", workspacePath: root, ledger, artifacts });
    const tool = createDesktopTools({ async execute() {
      executions++;
      return { operation: "clipboard_get", format: "text", sequence: 123, text };
    } }).find(t => t.definition.name === "desktop.clipboard_get")!;
    b.register(tool);
    return b;
  };
  const request = { type: "tool_call" as const, callId: "clipboard", name: "desktop.clipboard_get", arguments: {} };
  const ctx = { ...context(), desktop: { authorize: () => true } };
  try {
    const first = await makeBroker().invoke(request, ctx);
    assert.equal(first.isError, false);
    assert.ok(JSON.stringify(first).includes(text));
    assert.equal((await artifacts.listPayloadHashes()).size, 0);
    assert.ok(!JSON.stringify(ledger.listRun(ctx.runId)).includes("private-clipboard-canary"));
    ledger.close();
    ledger = new SqliteToolLedger(db);
    const replay = await makeBroker().invoke(request, ctx);
    assert.equal(replay.error?.code, "private_result_not_replayed");
    assert.equal(executions, 1);
    assert.ok(!JSON.stringify(replay).includes("private-clipboard-canary"));
    assert.equal((await artifacts.listPayloadHashes()).size, 0);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});