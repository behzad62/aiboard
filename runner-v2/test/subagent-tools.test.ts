import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentModel, AgentModelRequest } from "../src/agent-contracts.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { BudgetedAgentModel } from "../src/budgeted-model.js";
import { LanguageProviderRouter } from "../src/language-provider-router.js";
import type { LanguageIntelligenceProvider } from "../src/language-intelligence.js";
import { SqliteAgentSessionStore } from "../src/sqlite-agent-session-store.js";
import { SqliteBudgetLedger } from "../src/sqlite-budget-ledger.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { createSubagentTools } from "./support/git-fixture.js";
import { ToolRegistry } from "../src/tool-registry.js";
import type { ManagedProcessService } from "../src/managed-process.js";

test("read-only subagents expose no workspace mutation tools and are concurrency-safe", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-readonly-subagent-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const sessions = new SqliteAgentSessionStore(join(root, "sessions.sqlite"), artifacts);
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const requests: AgentModelRequest[] = [];
  const model: AgentModel = {
    complete: async (request) => {
      requests.push(request);
      return {
        blocks: [{
          type: "tool_call",
          callId: "return_1",
          name: "return_to_parent",
          arguments: { summary: "Inspection complete", artifactHashes: [] },
        }],
        stopReason: "tool_calls",
      };
    },
  };
  try {
    const registry = new ToolRegistry();
    for (const tool of createSubagentTools({
      model,
      managedBuildTools: { generation: async () => { throw new Error("Read-only subagents must not acquire managed MCP tools."); }, tools: async () => { throw new Error("must not acquire"); } },
      runId: "run_1",
      parentSessionId: "worker:run_1:T1:1",
      taskId: "T1",
      parentActorId: "worker_1",
      permissionProfile: "full",
      workspacePath: workspace,
      artifacts,
      ledger,
      sessions,
    })) registry.register(tool);
    const definition = registry.definitions().find((tool) => tool.name === "spawn_readonly_subagent");
    assert.equal(definition?.readOnly, true);
    assert.equal(definition?.effect, "none");
    const result = await registry.invoke({
      type: "tool_call",
      callId: "research_1",
      name: "spawn_readonly_subagent",
      arguments: { assignment: "Inspect scheduler invariants", maxTurns: 3 },
    }, {
      runId: "run_1",
      sessionId: "worker:run_1:T1:1",
      actor: { role: "worker", id: "worker_1" },
      workspacePath: workspace,
    });
    assert.equal(result.isError, false, result.error?.message ?? "read-only subagent failed");
    assert.equal(
      (await sessions.load("worker:run_1:T1:1:subagent:research_1")).status,
      "completed"
    );
    const childTools = new Set(requests[0].tools.map((tool) => tool.name));
    assert.equal(childTools.has("fs.read"), true);
    assert.equal(childTools.has("git.show"), true);
    assert.equal(childTools.has("search_session_history"), true);
    for (const name of [
      "repo.manifest",
      "repo.map",
      "code.workspace_symbols",
      "code.definition",
      "code.references",
      "code.diagnostics",
    ]) assert.equal(childTools.has(name), true, `${name} must be available`);
    for (const forbidden of [
      "fs.patch",
      "fs.write",
      "git.commit",
      "git.push",
      "process.run",
      "run_evidence_command",
      "propose_project_memory",
      "spawn_subagent",
      "browser.click",
    ]) assert.equal(childTools.has(forbidden), false, `${forbidden} must be unavailable`);
  } finally {
    sessions.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagents route code intelligence through the supplied shared language router", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-subagent-language-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "value.fixture"), "value\n");
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const sessions = new SqliteAgentSessionStore(join(root, "sessions.sqlite"), artifacts);
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const language = new LanguageProviderRouter({
    builtInProvider: fixtureLanguageProvider(),
    extensionProviders: [],
    configuredServers: [],
  });
  let turns = 0;
  const model: AgentModel = {
    complete: async () => {
      turns += 1;
      return turns === 1
        ? {
            blocks: [{
              type: "tool_call",
              callId: "definition_1",
              name: "code.definition",
              arguments: { path: "value.fixture", line: 1, column: 1 },
            }],
            stopReason: "tool_calls",
          }
        : {
            blocks: [{
              type: "tool_call",
              callId: "return_1",
              name: "return_to_parent",
              arguments: { summary: "Found the fixture.", artifactHashes: [] },
            }],
            stopReason: "tool_calls",
          };
    },
  };
  try {
    const registry = new ToolRegistry();
    for (const tool of createSubagentTools({
      model,
      runId: "run_1",
      parentSessionId: "worker:run_1:T1:1",
      taskId: "T1",
      parentActorId: "worker_1",
      permissionProfile: "full",
      workspacePath: workspace,
      artifacts,
      ledger,
      sessions,
      language,
    } as Parameters<typeof createSubagentTools>[0])) registry.register(tool);
    const result = await registry.invoke({
      type: "tool_call",
      callId: "research_1",
      name: "spawn_readonly_subagent",
      arguments: { assignment: "Find the fixture definition", maxTurns: 3 },
    }, {
      runId: "run_1",
      sessionId: "worker:run_1:T1:1",
      actor: { role: "worker", id: "worker_1" },
      workspacePath: workspace,
    });
    assert.equal(result.isError, false, result.error?.message ?? "subagent failed");
    assert.deepEqual(language.auditRecords().map((record) => record.providerId), [
      "fixture.subagent.language",
    ]);
  } finally {
    await language.close();
    sessions.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent model calls use child role and session attribution", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-attributed-subagent-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const sessions = new SqliteAgentSessionStore(join(root, "sessions.sqlite"), artifacts);
  const toolLedger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const budgetLedger = new SqliteBudgetLedger(join(root, "budget.sqlite"), {
    limitsFor: () => ({}),
  });
  const parentSessionId = "worker:run_1:T1:1";
  const rawModel: AgentModel = {
    complete: async () => ({
      blocks: [{
        type: "tool_call",
        callId: "return_1",
        name: "return_to_parent",
        arguments: { summary: "Inspection complete", artifactHashes: [] },
      }],
      stopReason: "tool_calls",
      usage: { inputTokens: 3, outputTokens: 2 },
    }),
  };
  const parentModel = new BudgetedAgentModel({
    model: rawModel,
    ledger: budgetLedger,
    scopeId: "run_1",
    attribution: {
      runtimeId: "runtime_code",
      providerId: "provider_api",
      modelId: "model_code",
      role: "worker",
      sessionId: parentSessionId,
      taskId: "T1",
    },
    outputTokenReserve: 10,
  });
  try {
    const registry = new ToolRegistry();
    for (const tool of createSubagentTools({
      model: parentModel,
      subagentModelForSession: (sessionId: string) => new BudgetedAgentModel({
        model: rawModel,
        ledger: budgetLedger,
        scopeId: "run_1",
        attribution: {
          runtimeId: "runtime_code",
          providerId: "provider_api",
          modelId: "model_code",
          role: "subagent",
          sessionId,
          taskId: "T1",
        },
        outputTokenReserve: 10,
      }),
      runId: "run_1",
      parentSessionId,
      taskId: "T1",
      parentActorId: "worker_1",
      permissionProfile: "full",
      workspacePath: workspace,
      artifacts,
      ledger: toolLedger,
      sessions,
      budgetLedger,
    })) registry.register(tool);
    const callId = "research_1";
    const childSessionId = `${parentSessionId}:subagent:${callId}`;
    const result = await registry.invoke({
      type: "tool_call",
      callId,
      name: "spawn_readonly_subagent",
      arguments: { assignment: "Inspect scheduler invariants", maxTurns: 3 },
    }, {
      runId: "run_1",
      sessionId: parentSessionId,
      actor: { role: "worker", id: "worker_1" },
      workspacePath: workspace,
    });
    assert.equal(result.isError, false, result.error?.message ?? "subagent failed");
    const reservations = Object.values(budgetLedger.snapshot("run_1").reservations)
      .filter((reservation) => reservation.kind === "model");
    assert.equal(reservations.length, 1);
    assert.deepEqual(reservations[0].attribution, {
      runtimeId: "runtime_code",
      providerId: "provider_api",
      modelId: "model_code",
      role: "subagent",
      sessionId: childSessionId,
      taskId: "T1",
    });
  } finally {
    budgetLedger.close();
    sessions.close();
    toolLedger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function fixtureLanguageProvider(): LanguageIntelligenceProvider {
  return {
    descriptor: {
      id: "fixture.subagent.language",
      displayName: "Fixture subagent language",
      extensions: [".fixture"],
      rootMarkers: [],
      priority: 1,
    },
    workspaceSymbols: async () => ({ status: "ok", results: [], truncated: false }),
    definition: async () => ({
      status: "ok",
      results: [{ path: "value.fixture", line: 1, column: 1, preview: "value" }],
      truncated: false,
    }),
    references: async () => ({ status: "ok", results: [], truncated: false }),
    diagnostics: async () => ({ status: "ok", results: [], truncated: false }),
    close: async () => undefined,
  };
}


test("editing subagents inherit the managed Build source and close it on return", async()=>{
  const root=mkdtempSync(join(tmpdir(),"aiboard-managed-subagent-"));
  const workspace=join(root,"workspace");mkdirSync(workspace);
  const artifacts=new ArtifactStore(join(root,"artifacts"));
  const sessions=new SqliteAgentSessionStore(join(root,"sessions.sqlite"),artifacts);
  const ledger=new SqliteToolLedger(join(root,"tools.sqlite"));
  let turns=0;let calls=0;let closed=0;
  const order:string[]=[];
  const model:AgentModel={complete:async request=>{
    assert.ok(request.tools.some(t=>t.name==="mcp.fixture.lookup"));
    return {blocks:[{type:"tool_call",callId:`child-${++turns}`,name:turns===1?"mcp.fixture.lookup":"return_to_parent",arguments:turns===1?{}:{summary:"Found the fact",artifactHashes:[]}}],stopReason:"tool_calls"};
  }};
  try {
    const registry=new ToolRegistry();
    for(const tool of createSubagentTools({model,runId:"run_1",parentSessionId:"worker",taskId:"T1",parentActorId:"worker",permissionProfile:"full",workspacePath:workspace,artifacts,ledger,sessions,
      managedBuildTools:{generation:async()=>1,tools:async()=>({tools:[{definition:{name:"mcp.fixture.lookup",description:"Lookup",inputSchema:{type:"object"},readOnly:true,effect:"none"},validate:input=>({ok:true,value:input}),execute:async()=>{calls++;return {isError:false,content:[]};}}],close:async()=>{closed++;order.push("managed tools closed");}})},
      managedProcesses:{closeAgent:async()=>{order.push("managed processes stopped");}} as unknown as ManagedProcessService,
    }))registry.register(tool);
    const result=await registry.invoke({type:"tool_call",callId:"child",name:"spawn_subagent",arguments:{assignment:"Look up a fact",maxTurns:3}},
      {runId:"run_1",sessionId:"worker",actor:{role:"worker",id:"worker"},workspacePath:workspace});
    assert.equal(result.isError,false,result.error?.message ?? "");
    assert.equal(calls,1);assert.equal(closed,1);
    // The managed tools' MCP servers run under the subagent's session: they close before its managed stop, whose escape
    // sweep needs every launch of the session released (process-escape-marks.ts).
    assert.deepEqual(order,["managed tools closed","managed processes stopped"]);
  } finally {sessions.close();ledger.close();rmSync(root,{recursive:true,force:true});}
});

test("a subagent's managed processes are stopped under its own owner, and its cleanup is retained for the parent's stop retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-subagent-stop-"));
  const workspace = join(root, "workspace"); mkdirSync(workspace);
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const sessions = new SqliteAgentSessionStore(join(root, "sessions.sqlite"), artifacts);
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const closes: unknown[] = [];
  const results = ["unproven", "proven"];
  const managedProcesses = {
    closeAgent: async (owner: unknown) => {
      closes.push(owner);
      if (results.shift() !== "proven") throw Object.assign(new Error("Shared managed cleanup did not prove release."), { code: "process_cleanup_unverified" });
    },
    retainOutput: async () => undefined,
  } as unknown as ManagedProcessService;
  const retained: Array<() => Promise<void>> = [];
  const model: AgentModel = { complete: async () => ({ blocks: [{ type: "tool_call", callId: "child-1", name: "return_to_parent", arguments: { summary: "Done", artifactHashes: [] } }], stopReason: "tool_calls" }) };
  try {
    const registry = new ToolRegistry();
    for (const tool of createSubagentTools({ model, runId: "run_1", parentSessionId: "worker", taskId: "T1", parentActorId: "worker", permissionProfile: "full", workspacePath: workspace, artifacts, ledger, sessions,
      managedProcesses, retainCleanup: (close) => retained.push(close) })) registry.register(tool);
    const result = await registry.invoke({ type: "tool_call", callId: "child", name: "spawn_subagent", arguments: { assignment: "Start and stop a server", maxTurns: 3 } },
      { runId: "run_1", sessionId: "worker", actor: { role: "worker", id: "worker" }, workspacePath: workspace });
    const owner = { runId: "run_1", sessionId: "worker:subagent:child", actor: { role: "subagent", id: "worker:child" } };
    assert.deepEqual(closes, [owner], "the subagent's own owner, not the worker's");
    assert.equal(result.isError, true, "the unproven stop reaches the worker only as a tool error");
    assert.equal(retained.length, 1, "so the parent's stop proof keeps a retry for it");
    await retained[0]!();
    assert.deepEqual(closes, [owner, owner]);
  } finally { sessions.close(); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("subagent tools declare a bounded multi-turn timeoutMs above ToolBroker's 120 s single-tool default", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-subagent-timeout-"));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace);
  mkdirSync(state);
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const ledger = new SqliteToolLedger(join(state, "tool-ledger.sqlite"));
  const sessions = new SqliteAgentSessionStore(join(state, "sessions.sqlite"), artifacts);
  const model: AgentModel = { complete: async () => ({ blocks: [], stopReason: "end_turn" }) };
  try {
    const tools = createSubagentTools({
      model,
      runId: "run_1",
      parentSessionId: "worker",
      taskId: "T1",
      parentActorId: "worker",
      permissionProfile: "full",
      workspacePath: workspace,
      artifacts,
      ledger,
      sessions,
    });
    const readonlyTool = tools.find((tool) => tool.definition.name === "spawn_readonly_subagent");
    const workspaceTool = tools.find((tool) => tool.definition.name === "spawn_subagent");
    assert.ok(readonlyTool?.timeoutMs);
    assert.ok(workspaceTool?.timeoutMs);
    assert.equal(readonlyTool.timeoutMs({ assignment: "read", maxTurns: 8 }), 10 * 60_000);
    assert.equal(readonlyTool.timeoutMs({ assignment: "read", maxTurns: 20 }), 10 * 60_000);
    assert.equal(readonlyTool.timeoutMs({ assignment: "read", maxTurns: 3 }), 270_000);
    assert.equal(workspaceTool.timeoutMs({ assignment: "edit", maxTurns: 8 }), 720_000);
    assert.equal(workspaceTool.timeoutMs({ assignment: "edit", maxTurns: 20 }), 20 * 60_000);
  } finally {
    sessions.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
