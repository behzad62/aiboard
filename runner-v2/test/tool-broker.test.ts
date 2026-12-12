import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { aiboardHomeDenyEntries } from "../src/aiboard-home-paths.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { createFilesystemTools } from "../src/filesystem-tools.js";
import { FixedPathDeny } from "../src/remote-path-guard.js";
import type {
  NativeTool,
  ToolCallBlock,
  ToolExecutionContext,
} from "../src/agent-contracts.js";
import { createExecutionGrantAuthority } from "../src/execution-grants.js";
import { ToolBroker } from "../src/tool-broker.js";
import { SqliteBudgetLedger } from "../src/sqlite-budget-ledger.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";

test("failed read-only calls settle durably while uncertain side effects remain in doubt", async () => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-read-error-")));
  const ledger = new SqliteToolLedger(join(workspace, "tools.sqlite"));
  let reads = 0;
  const register = (broker: ToolBroker) => {
    for (const readOnly of [true, false]) broker.register({
      definition: { name: readOnly ? "fixture.read_error" : "fixture.write_error", description: "Throws", inputSchema: { type: "object" }, readOnly, effect: readOnly ? "none" : "workspace" },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => { if (readOnly) reads++; throw new Error("fixture I/O error"); },
    });
  };
  try {
    const broker = new ToolBroker({ permissionProfile: "full", workspacePath: workspace, ledger });
    register(broker);
    const read = { type: "tool_call" as const, callId: "read-error", name: "fixture.read_error", arguments: {} };
    const write = { ...read, callId: "write-error", name: "fixture.write_error" };
    assert.equal((await broker.invoke(read, context())).error?.code, "tool_execution_failed");
    assert.equal((await broker.invoke(write, context())).error?.code, "tool_execution_failed");
    const restarted = new ToolBroker({ permissionProfile: "full", workspacePath: workspace, ledger });
    register(restarted);
    assert.equal((await restarted.invoke(read, context())).error?.code, "tool_execution_failed");
    assert.equal(reads, 1, "durable error is replayed without retrying the read");
    assert.equal((await restarted.invoke(write, context())).error?.code, "reconciliation_required");
    const events = ledger.listRun(context().runId);
    assert.equal(events.filter(e => e.callId === read.callId && e.type === "tool.completed").length, 1);
    assert.equal(events.filter(e => e.callId === write.callId && e.type === "tool.completed").length, 0);
  } finally { ledger.close(); rmSync(workspace, { recursive: true, force: true }); }
});

test("project profile allows contained writes but blocks traversal and symlink escape", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-paths-")));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  mkdirSync(workspace);
  mkdirSync(outside);
  symlinkSync(outside, join(workspace, "escape"), "junction");
  let executions = 0;
  const broker = new ToolBroker({
    permissionProfile: "project",
    workspacePath: workspace,
  });
  broker.register(pathTool(() => executions++));
  try {
    const inside = await broker.invoke(call("inside", join(workspace, "new.txt")), context());
    assert.equal(inside.isError, false);
    const traversal = await broker.invoke(call("traversal", join(workspace, "..", "outside.txt")), context());
    assert.equal(traversal.error?.code, "approval_required");
    const symlink = await broker.invoke(call("symlink", join(workspace, "escape", "file.txt")), context());
    assert.equal(symlink.error?.code, "approval_required");
    assert.equal(executions, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("guarded approvals and full access follow the configured permission ceiling", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-permission-")));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let executions = 0;
  let approvals = 0;
  const guarded = new ToolBroker({
    permissionProfile: "guarded",
    workspacePath: workspace,
    approve: async (request) => {
      approvals += 1;
      return request.callId === "approved";
    },
  });
  guarded.register(pathTool(() => executions++));
  const denied = await guarded.invoke(call("denied", join(workspace, "a.txt")), context());
  const approved = await guarded.invoke(call("approved", join(workspace, "b.txt")), context());
  assert.equal(denied.error?.code, "permission_denied");
  assert.equal(approved.isError, false);
  assert.equal(approvals, 2);
  assert.equal(executions, 1);

  const full = new ToolBroker({ permissionProfile: "full", workspacePath: workspace });
  full.register(pathTool(() => executions++));
  const outside = await full.invoke(call("full", join(root, "outside.txt")), context());
  assert.equal(outside.isError, false);
  assert.equal(executions, 2);
  assert.equal(Object.isFrozen(full.auditRecords()[0]), true);
  rmSync(root, { recursive: true, force: true });
});

test("project profile never treats an external effect as an ordinary workspace action", async () => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-external-")));
  let executions = 0;
  const broker = new ToolBroker({
    permissionProfile: "project",
    workspacePath: workspace,
  });
  broker.register({
    definition: {
      name: "deploy",
      description: "Affect an external system",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "external",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async () => {
      executions += 1;
      return { content: [], isError: false };
    },
  });
  try {
    const result = await broker.invoke(
      { type: "tool_call", callId: "deploy_1", name: "deploy", arguments: {} },
      context()
    );
    assert.equal(result.error?.code, "approval_required");
    assert.equal(executions, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("call identity prevents duplicate or conflicting side effects", async () => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-idempotency-")));
  let executions = 0;
  const broker = new ToolBroker({ permissionProfile: "project", workspacePath: workspace });
  broker.register(pathTool(() => executions++));
  try {
    const first = await broker.invoke(call("same", join(workspace, "a.txt")), context());
    const repeated = await broker.invoke(call("same", join(workspace, "a.txt")), context());
    const conflict = await broker.invoke(call("same", join(workspace, "b.txt")), context());
    assert.deepEqual(repeated, first);
    assert.equal(conflict.error?.code, "idempotency_conflict");
    assert.equal(executions, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("tool execution reserves the hard tool-call budget before side effects", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-budget-")));
  const budget = new SqliteBudgetLedger(join(root, "budget.sqlite"), {
    limitsFor: () => ({ maxToolCalls: 1 }),
  });
  let executions = 0;
  const broker = new ToolBroker({
    permissionProfile: "project",
    workspacePath: root,
    budget,
    budgetScopeId: "run_1",
  });
  broker.register(pathTool(() => executions++));
  try {
    const first = await broker.invoke(call("first", join(root, "a.txt")), context());
    const blocked = await broker.invoke(call("second", join(root, "b.txt")), context());
    assert.equal(first.isError, false);
    assert.equal(blocked.error?.code, "budget_exhausted");
    assert.equal(executions, 1);
    assert.equal(budget.snapshot("run_1").effective.toolCalls, 1);
  } finally {
    budget.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("large outputs become artifacts and timeouts abort the tool", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-output-")));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const broker = new ToolBroker({
    permissionProfile: "project",
    workspacePath: root,
    artifacts,
    maxInlineOutputBytes: 16,
    toolTimeoutMs: 30,
  });
  broker.register({
    definition: {
      name: "large_read",
      description: "Return large text",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async () => ({
      content: [
        { type: "json", value: { exitCode: 0 } },
        { type: "text", text: `START-${"x".repeat(88)}-END` },
      ],
      isError: false,
    }),
  });
  let observedAbort = false;
  broker.register({
    definition: {
      name: "slow_read",
      description: "Wait for cancellation",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async (_input, toolContext) =>
      await new Promise((resolve) => {
        toolContext.signal?.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            resolve({ content: [], isError: false });
          },
          { once: true }
        );
      }),
  });
  try {
    const large = await broker.invoke(
      { type: "tool_call", callId: "large", name: "large_read", arguments: {} },
      context()
    );
    const artifact = large.content.find((block) => block.type === "artifact");
    assert.ok(artifact && artifact.type === "artifact");
    assert.equal(
      (await artifacts.get(artifact.hash)).toString(),
      `START-${"x".repeat(88)}-END`
    );
    assert.deepEqual(
      large.content.find((block) => block.type === "json"),
      { type: "json", value: { exitCode: 0 } }
    );
    const preview = large.content.find((block) => block.type === "text");
    assert.ok(preview && preview.type === "text");
    assert.match(preview.text, /START-/);
    assert.match(preview.text, /-END/);
    assert.match(preview.text, /stored as an artifact/i);

    const defaultBroker = new ToolBroker({
      permissionProfile: "project",
      workspacePath: root,
      artifacts,
    });
    defaultBroker.register({
      definition: {
        name: "default_large_read",
        description: "Return output above the default inline budget",
        inputSchema: { type: "object" },
        readOnly: true,
        effect: "none",
      },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => ({
        content: [{ type: "text", text: "y".repeat(9 * 1024) }],
        isError: false,
      }),
    });
    const boundedByDefault = await defaultBroker.invoke(
      {
        type: "tool_call",
        callId: "default-large",
        name: "default_large_read",
        arguments: {},
      },
      context()
    );
    assert.equal(
      boundedByDefault.content.some((block) => block.type === "artifact"),
      true
    );

    // When a large-context model allows a high inline budget (e.g. 512 KB) and a tool output
    // still exceeds it, the artifact-spill preview stays bounded at 16 KB instead of echoing
    // 512 KB of preview text into every later turn.
    broker.register({
      definition: {
        name: "huge_diff_read",
        description: "Return huge diff exceeding high inline budget",
        inputSchema: { type: "object" },
        readOnly: true,
        effect: "none",
      },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => ({
        content: [{ type: "text", text: `HEAD-${"z".repeat(600 * 1024)}-TAIL` }],
        isError: false,
      }),
    });
    const spilledHighBudget = await broker.invoke(
      { type: "tool_call", callId: "huge-diff", name: "huge_diff_read", arguments: {} },
      { ...context(), inlineOutputBytes: 512 * 1024 }
    );
    const spilledArtifact = spilledHighBudget.content.find((block) => block.type === "artifact");
    const spilledPreview = spilledHighBudget.content.find((block) => block.type === "text");
    assert.ok(spilledArtifact && spilledArtifact.type === "artifact");
    assert.ok(spilledPreview && spilledPreview.type === "text");
    assert.ok(
      Buffer.byteLength(spilledPreview.text) < 20 * 1024,
      `spilled preview should be capped near 16 KB, got ${Buffer.byteLength(spilledPreview.text)} bytes`
    );
    assert.match(spilledPreview.text, /HEAD-/);
    assert.match(spilledPreview.text, /-TAIL/);
    assert.ok(spilledPreview.text.includes(spilledArtifact.hash));

    broker.register({
      definition: {
        name: "large_json_read",
        description: "Return large structured output",
        inputSchema: { type: "object" },
        readOnly: true,
        effect: "none",
      },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => ({
        content: [{
          type: "json",
          value: { matches: Array.from({ length: 20 }, (_, index) => ({ index })) },
        }],
        isError: false,
      }),
    });
    const largeJson = await broker.invoke(
      {
        type: "tool_call",
        callId: "large-json",
        name: "large_json_read",
        arguments: {},
      },
      context()
    );
    assert.equal(
      largeJson.content.some((block) => block.type === "json"),
      false,
      "oversized structured output must not remain inline"
    );
    const jsonArtifact = largeJson.content.find(
      (block) => block.type === "artifact"
    );
    assert.ok(jsonArtifact && jsonArtifact.type === "artifact");
    assert.deepEqual(
      JSON.parse((await artifacts.get(jsonArtifact.hash)).toString()),
      { matches: Array.from({ length: 20 }, (_, index) => ({ index })) }
    );
    const jsonPreview = largeJson.content.find((block) => block.type === "text");
    assert.ok(jsonPreview && jsonPreview.type === "text");
    assert.match(jsonPreview.text, /structured output exceeded/i);

    const slow = await broker.invoke(
      { type: "tool_call", callId: "slow", name: "slow_read", arguments: {} },
      context()
    );
    assert.equal(slow.error?.code, "tool_timeout");
    assert.equal(observedAbort, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authorization attaches one Runner-created call-bound grant and revokes leftovers", async () => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-grant-")));
  const authority = createExecutionGrantAuthority({ ttlMs: 5_000 });
  const broker = new ToolBroker({
    permissionProfile: "project",
    workspacePath: workspace,
    executionGrants: authority,
    toolTimeoutMs: 100,
  });
  let canonicalPath = "";
  broker.register({
    definition: {
      name: "process.run",
      description: "Run",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "workspace",
    },
    validate: () => ({ ok: true, value: {} }),
    assessAccess: () => ({
      capability: "process.run",
      paths: [{ path: "generated", access: "write" }],
    }),
    execute: async (_input, toolContext) => {
      assert.ok(toolContext.executionGrant);
      const claims = authority.consume(toolContext.executionGrant, {
        runId: toolContext.runId,
        sessionId: toolContext.sessionId,
        actor: toolContext.actor,
        toolName: "process.run",
        callId: toolContext.callId!,
        permissionProfile: "project",
      });
      canonicalPath = claims.access[0]!.canonicalPath;
      return { content: [], isError: false };
    },
  });
  for (const name of ["fixture.consume_then_throw", "fixture.consume_then_cancel"] as const) {
    broker.register({
      definition: { name, description: name, inputSchema: { type: "object" }, readOnly: true, effect: "none" },
      validate: () => ({ ok: true, value: {} }),
      execute: async (_input, toolContext) => {
        assert.ok(toolContext.executionGrant);
        authority.consume(toolContext.executionGrant, {
          runId: toolContext.runId, sessionId: toolContext.sessionId, actor: toolContext.actor,
          toolName: name, callId: toolContext.callId!, permissionProfile: "project",
        });
        if (name === "fixture.consume_then_throw") throw new Error("fixture throw after consume");
        if (toolContext.signal?.aborted) throw new Error("aborted");
        await new Promise<void>((_resolve, reject) => toolContext.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        return { content: [], isError: false };
      },
    });
  }
  broker.register({
    definition: {
      name: "fixture.ignore_grant",
      description: "Ignore the issued grant until timeout",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async (_input, toolContext) => {
      assert.ok(toolContext.executionGrant);
      authority.consume(toolContext.executionGrant, {
        runId: toolContext.runId, sessionId: toolContext.sessionId, actor: toolContext.actor,
        toolName: "fixture.ignore_grant", callId: toolContext.callId!, permissionProfile: "project",
      });
      await new Promise<void>(() => undefined);
      return { content: [], isError: false };
    },
  });
  try {
    const output = await broker.invoke({
      type: "tool_call",
      callId: "grant-call",
      name: "process.run",
      arguments: {},
    }, context());
    assert.equal(output.isError, false);
    assert.equal(canonicalPath, join(workspace, "generated"));
    assert.equal(authority.activeSnapshots().length, 0);

    const timedOut = await broker.invoke({
      type: "tool_call",
      callId: "ignored-grant",
      name: "fixture.ignore_grant",
      arguments: {},
    }, context());
    assert.equal(timedOut.error?.code, "tool_timeout");
    assert.equal(authority.activeSnapshots().length, 0);

    const thrown = await broker.invoke({ type: "tool_call", callId: "throw-grant", name: "fixture.consume_then_throw", arguments: {} }, context());
    assert.equal(thrown.isError, true);
    assert.equal(authority.activeSnapshots().length, 0);

    const cancellation = new AbortController();
    const cancelling = broker.invoke({ type: "tool_call", callId: "cancel-grant", name: "fixture.consume_then_cancel", arguments: {} }, { ...context(), signal: cancellation.signal });
    await new Promise((resolve) => setImmediate(resolve));
    cancellation.abort();
    assert.equal((await cancelling).error?.code, "tool_cancelled");
    assert.equal(authority.activeSnapshots().length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function pathTool(onExecute: () => void): NativeTool<{ path: string }> {
  return {
    definition: {
      name: "write_path",
      description: "Write a path",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "workspace",
    },
    validate: (input) =>
      typeof input === "object" &&
      input !== null &&
      typeof (input as { path?: unknown }).path === "string"
        ? { ok: true, value: input as { path: string } }
        : { ok: false, issues: ["path required"] },
    assessAccess: (input) => ({
      capability: "filesystem.write",
      paths: [{ path: input.path, access: "write" }],
    }),
    execute: async () => {
      onExecute();
      return { content: [{ type: "text", text: "written" }], isError: false };
    },
  };
}

function call(callId: string, path: string): ToolCallBlock {
  return { type: "tool_call", callId, name: "write_path", arguments: { path } };
}

test("a tool may raise the broker time limit for its input, never lower it", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-broker-timeout-")));
  const broker = new ToolBroker({ permissionProfile: "project", workspacePath: root, toolTimeoutMs: 30 });
  const slow = (name: string, timeoutMs?: (input: { waitMs: number }) => number) => broker.register({
    definition: { name, description: "Wait", inputSchema: { type: "object" }, readOnly: true, effect: "none" },
    validate: (input) => ({ ok: true, value: input as { waitMs: number } }),
    ...(timeoutMs ? { timeoutMs } : {}),
    execute: async (input) => {
      await new Promise((resolve) => setTimeout(resolve, input.waitMs));
      return { content: [{ type: "text", text: "done" }], isError: false };
    },
  });
  slow("long_command", (input) => input.waitMs + 200);
  slow("lowering_command", () => 1);
  slow("default_command");
  try {
    const long = await broker.invoke({ type: "tool_call", callId: "long", name: "long_command", arguments: { waitMs: 80 } }, context());
    assert.equal(long.isError, false, "the tool's own limit applies");
    const lowered = await broker.invoke({ type: "tool_call", callId: "low", name: "lowering_command", arguments: { waitMs: 5 } }, context());
    assert.equal(lowered.isError, false, "a smaller tool limit never undercuts the broker's");
    const capped = await broker.invoke({ type: "tool_call", callId: "cap", name: "default_command", arguments: { waitMs: 80 } }, context());
    assert.equal(capped.error?.code, "tool_timeout");
    assert.match(capped.error?.message ?? "", /exceeded 30 ms/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function context(): ToolExecutionContext {
  return {
    runId: "run_1",
    sessionId: "session_1",
    actor: { role: "worker", id: "worker_1" },
  };
}

test("every broker denies the AIBoard home's credentials and key to every actor, and config.json writes, through links", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aiboard-home-broker-")));
  const project = join(root, "project"), home = join(root, "home"), local = join(root, "local");
  for (const dir of [project, home, join(local, "AIBoard")]) mkdirSync(dir, { recursive: true });
  const previous = process.env.AIBOARD_HOME;
  try {
    writeFileSync(join(home, "credentials.json"), "{\"stub\":\"envelope\"}");
    writeFileSync(join(home, "config.json"), "{\"contractVersion\":\"aiboard.home.v1\"}");
    writeFileSync(join(local, "AIBoard", "home-key"), Buffer.alloc(32, 3));
    writeFileSync(join(project, "readme.txt"), "project file\n");
    const linkType = process.platform === "win32" ? "junction" as const : "dir" as const;
    symlinkSync(home, join(project, "home-link"), linkType);
    linkSync(join(local, "AIBoard", "home-key"), join(project, "key-alias"));
    const environment = { AIBOARD_HOME: home, LOCALAPPDATA: local, XDG_DATA_HOME: local };
    const entries = aiboardHomeDenyEntries({ platform: process.platform, environment, home: join(root, "user") })
      .map((entry) => entry.category === "aiboard_home_key" ? { ...entry, path: join(local, "AIBoard", "home-key") } : entry);
    const broker = new ToolBroker({ permissionProfile: "full", workspacePath: project, fixedPathDeny: new FixedPathDeny(entries) });
    for (const tool of createFilesystemTools({})) broker.register(tool);
    const call = (callId: string, name: string, args: Record<string, unknown>, role: ToolExecutionContext["actor"]["role"]) =>
      broker.invoke({ type: "tool_call", callId, name, arguments: args }, { runId: "run_1", sessionId: "s", actor: { role, id: `${role}_1` }, workspacePath: project });
    for (const role of ["worker", "architect", "remote", "local_mcp"] as const) {
      for (const path of [join(home, "credentials.json"), "home-link/credentials.json", join(local, "AIBoard", "home-key"), "key-alias"]) {
        const read = await call(`${role}-read-${path}`, "fs.read", { path }, role);
        assert.equal(read.error?.code, "path_denied", `${role} read of ${path}: ${JSON.stringify(read)}`);
        assert.ok(!JSON.stringify(read).includes("stub"), "no byte of the file is returned");
      }
      const write = await call(`${role}-write`, "fs.write", { path: "home-link/config.json", content: "{}" }, role);
      assert.equal(write.error?.code, "path_denied", `${role} write of config.json: ${JSON.stringify(write)}`);
      const search = await call(`${role}-search`, "fs.search", { path: "home-link", pattern: "stub" }, role);
      assert.equal(search.error?.code, "path_denied", `${role} search of the home: ${JSON.stringify(search)}`);
    }
    const config = await call("worker-config-read", "fs.read", { path: "home-link/config.json" }, "worker");
    assert.equal(config.isError, false, JSON.stringify(config));
    const ordinary = await call("worker-project-read", "fs.read", { path: "readme.txt" }, "worker");
    assert.equal(ordinary.isError, false, JSON.stringify(ordinary));
    assert.ok(broker.auditRecords().some((record) => record.decision === "denied" && record.pathCategory === "aiboard_home_credentials" && record.actor.role === "worker"));

    // A broker built without the option still denies this process's own home.
    process.env.AIBOARD_HOME = home;
    const defaulted = new ToolBroker({ permissionProfile: "full", workspacePath: project });
    for (const tool of createFilesystemTools({})) defaulted.register(tool);
    const denied = await defaulted.invoke({ type: "tool_call", callId: "default-read", name: "fs.read", arguments: { path: join(home, "credentials.json") } }, context());
    assert.equal(denied.error?.code, "path_denied", JSON.stringify(denied));
  } finally {
    if (previous === undefined) delete process.env.AIBOARD_HOME; else process.env.AIBOARD_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
