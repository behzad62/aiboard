import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  ModelTurn,
  NativeTool,
} from "../src/agent-contracts.js";
import { compactAgentMessages, compactMessagesToSummary, isReadOnlyProcessCommand, runAgentLoop } from "../src/agent-loop.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { createRecordVerificationExpectationsTool } from "../src/verifier-tools.js";
import type {
  RecordVerifierExpectationsInput,
  VerifierVerdictAuthority,
} from "../src/verifier-verdict-authority.js";
import type { VerifierReviewProjection } from "../src/verifier-contracts.js";
import { BudgetExceededError } from "../src/budget-ledger.js";
import { BudgetedAgentModel } from "../src/budgeted-model.js";
import {
  AccountRunnerModel,
  ProviderTransportError,
} from "../src/account-runner-model.js";
import { classifyProviderFailure } from "../src/provider-health.js";
import { SqliteBudgetLedger } from "../src/sqlite-budget-ledger.js";

class ScriptedModel implements AgentModel {
  readonly requests: AgentModelRequest[] = [];
  constructor(private readonly turns: Array<ModelTurn | Error>) {}
  async complete(request: AgentModelRequest): Promise<ModelTurn> {
    this.requests.push(request);
    const turn = this.turns.shift();
    if (!turn) throw new Error("script exhausted");
    if (turn instanceof Error) throw turn;
    return turn;
  }
}

const initialMessages: AgentMessage[] = [
  { id: "system_1", role: "system", content: "Use tools." },
  { id: "user_1", role: "user", content: "Implement the task." },
];

test("prose completion and model EOF never complete a task", async () => {
  const model = new ScriptedModel([
    {
      blocks: [{ type: "text", text: "Done. Everything is complete." }],
      stopReason: "end_turn",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry: new ToolRegistry(),
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "model_ended_without_lifecycle");
  assert.equal(result.turns, 1);
});

test("model budget exhaustion is a typed budget suspension, not a provider failure", async () => {
  let sleeps = 0;
  const model = new ScriptedModel([
    new BudgetExceededError("run_1", "modelCalls", 201, 200),
  ]);
  const result = await runAgentLoop({
    model,
    registry: new ToolRegistry(),
    context: context(),
    initialMessages,
    providerRetry: {
      runtimeId: "runtime_1",
      providerId: "provider_1",
      modelId: "model_1",
      classify: classifyProviderFailure,
      sleep: async () => {
        sleeps += 1;
      },
    },
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "budget_exhausted");
  assert.match(result.error ?? "", /modelCalls/);
  assert.equal(model.requests.length, 1);
  assert.equal(sleeps, 0);
});

test("a plan_critique_submitted lifecycle tool ends the loop with the typed critique result", async () => {
  const registry = new ToolRegistry();
  registry.register(submitPlanCritiqueTool({
    critiqueId: "critique-1",
    blockingFindingCount: 1,
  }));
  const model = new ScriptedModel([
    {
      blocks: [{
        type: "tool_call",
        callId: "critique_1",
        name: "submit_plan_critique",
        arguments: { findings: [{ findingId: "F-1" }] },
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: {
      ...context(),
      actor: { role: "verifier", id: "critic_1" },
    },
    initialMessages,
  });
  assert.equal(result.status, "plan_critique_submitted");
  assert.equal(result.critiqueId, "critique-1");
  assert.equal(result.blockingFindingCount, 1);
  assert.equal(result.turns, 1);
});

test("record_verification_expectations ends the loop and records expectations through the tool", async () => {
  const recorded: RecordVerifierExpectationsInput[] = [];
  const authority: VerifierVerdictAuthority = {
    requestReview: () => { throw new Error("unused"); },
    currentReview: () => undefined,
    recordExpectations: (input) => {
      recorded.push(input);
      return expectationsReview(input);
    },
    submitVerdict: () => { throw new Error("unused"); },
  };
  const criteria = [{ taskId: "task_ui", criterionId: "criterion_ui" }];
  const tool = createRecordVerificationExpectationsTool({
    authority,
    runId: "run_1",
    reviewId: "review-1",
    targetRevision: "a".repeat(40),
    baselineRevision: "b".repeat(40),
    runtimeId: "google:verifier",
    sessionId: "session_expectations",
    criteria,
    clock: () => "2026-08-27T00:00:00.000Z",
  });
  assert.equal(tool.validate({
    expectations: [{
      taskId: "task_ui",
      criterionId: "criterion_ui",
      expectedBehaviors: ["renders"],
      edgeCases: [],
      regressionSurfaces: [],
      requiredTests: [],
    }],
  }).ok, false);
  const registry = new ToolRegistry();
  registry.register(tool);
  const model = new ScriptedModel([
    {
      blocks: [{
        type: "tool_call",
        callId: "exp_1",
        name: "record_verification_expectations",
        arguments: {
          expectations: [{
            taskId: "task_ui",
            criterionId: "criterion_ui",
            expectedBehaviors: ["The card renders the organization name."],
            edgeCases: ["No memberships"],
            regressionSurfaces: ["src/app.ts"],
            requiredTests: ["MembershipCardRendersOrganization"],
          }],
        },
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: {
      runId: "run_1",
      sessionId: "session_expectations",
      actor: { role: "verifier", id: "google:verifier" },
    },
    initialMessages,
  });
  assert.equal(result.status, "verifier_expectations_recorded");
  assert.equal(result.reviewId, "review-1");
  assert.equal(result.turns, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.sessionId, "session_expectations");
  assert.equal(recorded[0]?.baselineRevision, "b".repeat(40));
  assert.equal(recorded[0]?.expectations[0]?.edgeCases[0], "No memberships");
});

test("a plan_critique_submitted lifecycle with no blocking findings still ends the loop", async () => {
  const registry = new ToolRegistry();
  registry.register(submitPlanCritiqueTool({
    critiqueId: "critique-advisory",
    blockingFindingCount: 0,
  }));
  const model = new ScriptedModel([
    {
      blocks: [{
        type: "tool_call",
        callId: "critique_advisory",
        name: "submit_plan_critique",
        arguments: { findings: [] },
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: {
      ...context(),
      actor: { role: "verifier", id: "critic_1" },
    },
    initialMessages,
  });
  assert.equal(result.status, "plan_critique_submitted");
  assert.equal(result.critiqueId, "critique-advisory");
  assert.equal(result.blockingFindingCount, 0);
  assert.equal(result.turns, 1);
});

test("native tool results feed the next turn and only submit_task submits work", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "file contents"));
  registry.register(submitTool());
  const model = new ScriptedModel([
    {
      blocks: [
        { type: "text", text: "I will inspect first." },
        { type: "tool_call", callId: "read_1", name: "read_file", arguments: {} },
      ],
      stopReason: "tool_calls",
    },
    {
      blocks: [
        {
          type: "tool_call",
          callId: "submit_1",
          name: "submit_task",
          arguments: { changeSetId: "changeset_1" },
        },
      ],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "submitted");
  assert.equal(result.changeSetId, "changeset_1");
  assert.equal(model.requests.length, 2);
  const secondRequest = model.requests[1];
  const toolMessage = secondRequest.messages.find(
    (message) => message.role === "tool"
  );
  assert.equal(
    typeof toolMessage?.content === "object" &&
      !Array.isArray(toolMessage.content) &&
      toolMessage.content.content[0].type === "text"
      ? toolMessage.content.content[0].text
      : null,
    "file contents"
  );
});

test("provider call retry repeats only the exact completion and never replays ledgered tools", async () => {
  let readExecutions = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "file contents", () => readExecutions++));
  registry.register(submitTool());
  const model = new ScriptedModel([
    {
      blocks: [
        { type: "tool_call", callId: "read_once", name: "read_file", arguments: {} },
      ],
      stopReason: "tool_calls",
    },
    new ProviderTransportError("temporary outage", 503),
    {
      blocks: [
        {
          type: "tool_call",
          callId: "submit_after_retry",
          name: "submit_task",
          arguments: { changeSetId: "changeset_retry" },
        },
      ],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    providerRetry: {
      runtimeId: "runtime_1",
      providerId: "provider_1",
      modelId: "model_1",
      classify: classifyProviderFailure,
      random: () => 0.5,
      sleep: async () => undefined,
    },
  });

  assert.equal(result.status, "submitted");
  assert.equal(readExecutions, 1);
  assert.equal(model.requests.length, 3);
  assert.deepEqual(model.requests[1], model.requests[2]);
});

test("provider call retry accounts for every physical budgeted completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-agent-retry-budget-"));
  const ledger = new SqliteBudgetLedger(join(root, "budget.sqlite"), {
    limitsFor: () => ({ maxModelCalls: 6 }),
  });
  try {
    const model = new BudgetedAgentModel({
      model: new ScriptedModel([
        new ProviderTransportError("temporary outage", 503),
        {
          blocks: [
            {
              type: "tool_call",
              callId: "submit_budgeted_retry",
              name: "submit_task",
              arguments: { changeSetId: "changeset_budgeted_retry" },
            },
          ],
          stopReason: "tool_calls",
          usage: { inputTokens: 20, outputTokens: 8 },
        },
      ]),
      ledger,
      scopeId: "run_retry_budget",
      attribution: {
        runtimeId: "runtime_1",
        providerId: "provider_1",
        modelId: "model_1",
        role: "worker",
        sessionId: "session_1",
      },
      outputTokenReserve: 32,
    });
    const registry = new ToolRegistry();
    registry.register(submitTool());
    const result = await runAgentLoop({
      model,
      registry,
      context: context(),
      initialMessages,
      providerRetry: {
        runtimeId: "runtime_1",
        providerId: "provider_1",
        modelId: "model_1",
        classify: classifyProviderFailure,
        random: () => 0.5,
        sleep: async () => undefined,
      },
    });

    assert.equal(result.status, "submitted", JSON.stringify(result));
    const budget = ledger.snapshot("run_retry_budget");
    assert.equal(budget.effective.modelCalls, 2);
    assert.equal(Object.keys(budget.reservations).length, 2);
    assert.ok(Object.values(budget.reservations).every(
      (reservation) => reservation.status === "settled"
    ));
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("account-runner textual tool records execute through the agent loop", async () => {
  let requestCount = 0;
  let readExecutions = 0;
  const server = createServer((_request, response) => {
    requestCount += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = requestCount === 1
      ? {
          type: "token",
          content: 'TOOL_CALL {"id":"read_text","name":"read_file","arguments":{}}',
        }
      : {
          type: "tool_call",
          toolCall: {
            id: "submit_native",
            name: "submit_task",
            arguments: { changeSetId: "changeset_textual_recovery" },
          },
        };
    response.end(`data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify({ type: "done" })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const registry = new ToolRegistry();
    registry.register(textTool("read_file", "file contents", () => readExecutions++));
    registry.register(submitTool());
    const result = await runAgentLoop({
      model: new AccountRunnerModel({
        baseUrl: `http://127.0.0.1:${address.port}`,
        runnerPath: "chatgpt",
        runnerToken: "local-token",
        modelId: "gpt-5.4",
      }),
      registry,
      context: context(),
      initialMessages,
    });

    assert.equal(result.status, "submitted");
    assert.equal(result.changeSetId, "changeset_textual_recovery");
    assert.equal(readExecutions, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("independent read-only tool calls execute concurrently and preserve result order", async () => {
  let active = 0;
  let maxActive = 0;
  const registry = new ToolRegistry();
  for (const name of ["read_alpha", "read_beta"]) {
    registry.register({
      definition: {
        name,
        description: `Run ${name}`,
        inputSchema: { type: "object" },
        readOnly: true,
        effect: "none",
      },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active -= 1;
        return { content: [{ type: "text" as const, text: name }], isError: false };
      },
    });
  }
  const model = new ScriptedModel([
    {
      blocks: [
        { type: "tool_call", callId: "alpha", name: "read_alpha", arguments: {} },
        { type: "tool_call", callId: "beta", name: "read_beta", arguments: {} },
      ],
      stopReason: "tool_calls",
    },
    { blocks: [{ type: "text", text: "Observed." }], stopReason: "end_turn" },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "suspended");
  assert.equal(maxActive, 2);
  const toolIds = result.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "object" && !Array.isArray(message.content)
        ? message.content.callId
        : ""
    );
  assert.deepEqual(toolIds, ["alpha", "beta"]);
});

test("duplicate call IDs suspend before the repeated tool executes", async () => {
  let executions = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => executions++));
  const duplicateTurn: ModelTurn = {
    blocks: [
      { type: "tool_call", callId: "same", name: "read_file", arguments: {} },
    ],
    stopReason: "tool_calls",
  };
  const model = new ScriptedModel([duplicateTurn, duplicateTurn]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "protocol_error");
  if (result.status === "suspended") assert.equal(result.errorCode, "duplicate_call_id");
  assert.equal(executions, 1);
});

test("provider errors and hard turn limits suspend with resumable messages", async () => {
  const providerError = Object.assign(new Error("provider unavailable"), {
    status: 429,
    code: "usage_limit_reached",
    retryAfterMs: 60_000,
  });
  const providerFailure = await runAgentLoop({
    model: new ScriptedModel([providerError]),
    registry: new ToolRegistry(),
    context: context(),
    initialMessages,
  });
  assert.equal(providerFailure.status, "suspended");
  assert.equal(providerFailure.reason, "provider_error");
  assert.match(providerFailure.error ?? "", /provider unavailable/);
  assert.deepEqual(providerFailure.providerError, {
    name: "Error",
    status: 429,
    code: "usage_limit_reached",
    retryAfterMs: 60_000,
  });

  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  const limited = await runAgentLoop({
    model: new ScriptedModel([
      {
        blocks: [
          { type: "tool_call", callId: "one", name: "read_file", arguments: {} },
        ],
        stopReason: "tool_calls",
      },
    ]),
    registry,
    context: context(),
    initialMessages,
    maxTurns: 1,
  });
  assert.equal(limited.status, "suspended");
  assert.equal(limited.reason, "turn_limit");
});

test("a resumed checkpoint receives a fresh per-invocation turn allowance", async () => {
  const registry = new ToolRegistry();
  registry.register(submitTool());
  const history: AgentMessage[] = [
    ...initialMessages,
    ...Array.from({ length: 50 }, (_, index): AgentMessage => ({
      id: `assistant_history_${index}`,
      role: "assistant",
      content: [{ type: "text", text: `Prior turn ${index}` }],
    })),
  ];
  const model = new ScriptedModel([{
    blocks: [{
      type: "tool_call",
      callId: "submit_after_resume",
      name: "submit_task",
      arguments: { changeSetId: "changeset_resumed" },
    }],
    stopReason: "tool_calls",
  }]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages: history,
    maxTurns: 1,
  });
  assert.equal(result.status, "submitted");
  assert.equal(model.requests.length, 1);
});

test("solo read-only turns warn without an Architect and suspend without a further model call", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  const model = new ScriptedModel(Array.from({ length: 5 }, (_, index) => ({
    blocks: [{
      type: "tool_call" as const,
      callId: `read_stall_${index}`,
      name: "read_file",
      arguments: {},
    }],
    stopReason: "tool_calls" as const,
  })));
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    readOnlyStall: { warnTurns: 3, suspendTurns: 5 },
    coordination: "solo",
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "read_only_stall");
  assert.equal(model.requests.length, 5);
  const soloReminder = String(model.requests[3].messages.find(message => message.id.startsWith("progress-reminder:"))?.content);
  assert.match(soloReminder, /only model/);
  assert.doesNotMatch(soloReminder, /Architect/);
  assert.match(
    String(model.requests[3].messages.find((message) =>
      message.id.startsWith("progress-reminder:")
    )?.content ?? ""),
    /does not decide whether the task is complete/i
  );
});

test("the default worker guard warns after eight unproductive turns", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  registry.register(mutationTool());
  registry.register(submitTool());
  const model = new ScriptedModel([
    ...Array.from({ length: 8 }, (_, index) => ({
      blocks: [{
        type: "tool_call" as const,
        callId: `default_read_${index}`,
        name: "read_file",
        arguments: {},
      }],
      stopReason: "tool_calls" as const,
    })),
    {
      blocks: [{ type: "tool_call", callId: "default_mutate", name: "write_file", arguments: {} }],
      stopReason: "tool_calls" as const,
    },
    {
      blocks: [{
        type: "tool_call",
        callId: "default_submit",
        name: "submit_task",
        arguments: { changeSetId: "changeset_default_guard" },
      }],
      stopReason: "tool_calls" as const,
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "submitted");
  assert.match(
    String(model.requests[8].messages.find((message) =>
      message.id.startsWith("progress-reminder:")
    )?.content ?? ""),
    /last 8 model turns/i
  );
});

test("a workspace mutation resets the mechanical read-only streak", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  registry.register(mutationTool());
  registry.register(submitTool());
  const readTurns = (prefix: string) => Array.from({ length: 3 }, (_, index) => ({
    blocks: [{
      type: "tool_call" as const,
      callId: `${prefix}_${index}`,
      name: "read_file",
      arguments: {},
    }],
    stopReason: "tool_calls" as const,
  }));
  const model = new ScriptedModel([
    ...readTurns("before"),
    {
      blocks: [{ type: "tool_call", callId: "mutate", name: "write_file", arguments: {} }],
      stopReason: "tool_calls",
    },
    ...readTurns("after"),
    {
      blocks: [{
        type: "tool_call",
        callId: "submit_after_reset",
        name: "submit_task",
        arguments: { changeSetId: "changeset_after_reset" },
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    readOnlyStall: { warnTurns: 3, suspendTurns: 5 },
  });
  assert.equal(result.status, "submitted");
  assert.equal(result.changeSetId, "changeset_after_reset");
});

test("the default read-only stall guard does not constrain the Architect", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  const model = new ScriptedModel([
    ...Array.from({ length: 20 }, (_, index) => ({
      blocks: [{
        type: "tool_call" as const,
        callId: `architect_read_${index}`,
        name: "read_file",
        arguments: {},
      }],
      stopReason: "tool_calls" as const,
    })),
    { blocks: [{ type: "text", text: "still reasoning" }], stopReason: "end_turn" },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: {
      ...context(),
      actor: { role: "architect", id: "architect_1" },
    },
    initialMessages,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "model_ended_without_lifecycle");
  assert.equal(model.requests.length, 21);
});

test("a recovered pending read suspends at the durable threshold before another model call", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  const resumedMessages: AgentMessage[] = [...initialMessages];
  for (let index = 0; index < 4; index += 1) {
    const callId = `completed_read_${index}`;
    resumedMessages.push({
      id: `assistant_completed_${index}`,
      role: "assistant",
      content: [{ type: "tool_call", callId, name: "read_file", arguments: {} }],
    });
    resumedMessages.push({
      id: `tool_completed_${index}`,
      role: "tool",
      content: {
        callId,
        toolName: "read_file",
        content: [{ type: "text", text: "content" }],
        isError: false,
      },
    });
  }
  resumedMessages.push({
    id: "assistant_pending_threshold",
    role: "assistant",
    content: [{
      type: "tool_call",
      callId: "pending_threshold_read",
      name: "read_file",
      arguments: {},
    }],
  });
  const model = new ScriptedModel([]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages: resumedMessages,
    readOnlyStall: { warnTurns: 3, suspendTurns: 5 },
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "read_only_stall");
  assert.equal(model.requests.length, 0);
});

test("a failed mutation does not reset the mechanical no-progress streak", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  registry.register(failingMutationTool());
  const read = (callId: string) => ({
    blocks: [{ type: "tool_call" as const, callId, name: "read_file", arguments: {} }],
    stopReason: "tool_calls" as const,
  });
  const model = new ScriptedModel([
    read("read_1"), read("read_2"), read("read_3"),
    {
      blocks: [{
        type: "tool_call",
        callId: "failed_mutation",
        name: "write_file",
        arguments: {},
      }],
      stopReason: "tool_calls",
    },
    read("read_4"), read("read_5"),
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    readOnlyStall: { warnTurns: 3, suspendTurns: 5 },
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "read_only_stall");
  assert.equal(model.requests.length, 5);
});

for (const coordination of ["architect", "solo"] as const) {
test(`repeated evidence failures give ${coordination} coordination guidance`, async () => {
  const registry = new ToolRegistry();
  registry.register(failingEvidenceTool());
  registry.register(submitTool());
  const model = new ScriptedModel([
    ...Array.from({ length: 4 }, (_, index) => ({
      blocks: [{
        type: "tool_call" as const,
        callId: `failed_evidence_${index}`,
        name: "run_evidence_command",
        arguments: {
          label: `renderer-rerun-${index}`,
          command: "node",
          args: ["--test", "tests/renderer.test.mjs"],
          cwd: "C:\\project",
        },
      }],
      stopReason: "tool_calls" as const,
    })),
    {
      blocks: [{
        type: "tool_call",
        callId: "submit_after_failure_advice",
        name: "submit_task",
        arguments: { changeSetId: "changeset_after_failure_advice" },
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    coordination,
  });
  assert.equal(result.status, "submitted");
  const reminder = model.requests[3].messages.find((message) =>
    message.id.startsWith("evidence-failure-reminder:")
  );
  assert.match(String(reminder?.content ?? ""), /failed 3 times/i);
  if (coordination === "solo") assert.doesNotMatch(String(reminder?.content ?? ""), /Architect/i);
  else assert.match(String(reminder?.content ?? ""), /ask the Architect/i);
  assert.match(String(reminder?.content ?? ""), /does not decide/i);
  const refreshedReminder = model.requests[4].messages.find((message) =>
    message.id.startsWith("evidence-failure-reminder:")
  );
  assert.match(String(refreshedReminder?.content ?? ""), /failed 4 times/i);
});

test(`eight equivalent evidence failures suspend ${coordination} without extra model calls`, async () => {
  const registry = new ToolRegistry();
  registry.register(failingEvidenceTool());
  const model = new ScriptedModel(Array.from({ length: 8 }, (_, index) => ({
    blocks: [{
      type: "tool_call" as const,
      callId: `exhausted_evidence_${index}`,
      name: "run_evidence_command",
      arguments: {
        label: `same-check-${index}`,
        command: "node",
        args: ["--test", "tests/renderer.test.mjs"],
        cwd: "C:\\project",
      },
    }],
    stopReason: "tool_calls" as const,
  })));
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    coordination,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "repeated_evidence_failure");
  assert.match(result.error ?? "", /failed 8 times/i);
  if (coordination === "solo") assert.doesNotMatch(result.error ?? "", /Architect/i);
  assert.equal(model.requests.length, 8);
});
}

test("restart still escalates when the eighth-failure reminder is already durable", async () => {
  const signature = createHash("sha256").update(JSON.stringify({
    command: "node",
    args: ["--test", "tests/renderer.test.mjs"],
    cwd: "C:\\project",
  })).digest("hex").slice(0, 16);
  const history: AgentMessage[] = [...initialMessages];
  for (let index = 0; index < 8; index += 1) {
    const callId = `recovered_failed_evidence_${index}`;
    history.push({
      id: `assistant_${callId}`,
      role: "assistant",
      content: [{
        type: "tool_call",
        callId,
        name: "run_evidence_command",
        arguments: {},
      }],
    });
    history.push({
      id: `tool_${callId}`,
      role: "tool",
      content: {
        callId,
        toolName: "run_evidence_command",
        content: [{
          type: "json",
          value: {
            fact: {
              kind: "command",
              command: "node",
              args: ["--test", "tests/renderer.test.mjs"],
              cwd: "C:\\project",
              exitCode: 1,
            },
          },
        }],
        isError: false,
      },
    });
  }
  history.push({
    id: `evidence-failure-reminder:${signature}:8`,
    role: "user",
    content: "The same command failed 8 times.",
  });
  const model = new ScriptedModel([]);
  const result = await runAgentLoop({
    model,
    registry: new ToolRegistry(),
    context: context(),
    initialMessages: history,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "repeated_evidence_failure");
  assert.equal(model.requests.length, 0);
});

test("a hard tool budget error suspends before another model call", async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: {
      name: "budgeted_tool",
      description: "Exercise the hard tool budget",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async () => ({
      content: [{ type: "text", text: "Tool-call budget reached." }],
      isError: true,
      error: { code: "budget_exhausted", message: "Tool-call budget reached." },
    }),
  });
  const model = new ScriptedModel([
    {
      blocks: [{
        type: "tool_call",
        callId: "budget_1",
        name: "budgeted_tool",
        arguments: {},
      }],
      stopReason: "tool_calls",
    },
    {
      blocks: [{
        type: "tool_call",
        callId: "should_not_run",
        name: "budgeted_tool",
        arguments: {},
      }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(model.requests.length, 1);
});

test("restart executes a persisted pending tool call before another model turn", async () => {
  let executions = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "recovered content", () => executions++));
  registry.register(submitTool());
  const resumedMessages: AgentMessage[] = [
    ...initialMessages,
    {
      id: "assistant_pending",
      role: "assistant",
      content: [
        {
          type: "tool_call",
          callId: "pending_read",
          name: "read_file",
          arguments: {},
        },
      ],
    },
  ];
  const model = new ScriptedModel([
    {
      blocks: [
        {
          type: "tool_call",
          callId: "submit_after_recovery",
          name: "submit_task",
          arguments: { changeSetId: "changeset_recovered" },
        },
      ],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages: resumedMessages,
  });
  assert.equal(executions, 1);
  assert.equal(result.status, "submitted");
  assert.equal(model.requests.length, 1);
  assert.equal(
    model.requests[0].messages.some(
      (message) =>
        message.role === "tool" &&
        typeof message.content === "object" &&
        !Array.isArray(message.content) &&
        message.content.callId === "pending_read"
    ),
    true
  );
});

test("batchable lifecycle reads share a turn with other reads; deciding tools still stand alone", async () => {
  let reads = 0;
  let sections = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => reads++));
  registry.register({
    definition: { name: "read_source_section", description: "Read one source section", inputSchema: { type: "object" }, readOnly: false, effect: "none", lifecycle: true, batchable: true },
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => { sections += 1; return { content: [{ type: "text", text: "section" }], isError: false }; },
  });
  registry.register(submitTool());
  const model = new ScriptedModel([
    {
      blocks: [
        { type: "tool_call", callId: "section_1", name: "read_source_section", arguments: { sectionId: "s1" } },
        { type: "tool_call", callId: "section_2", name: "read_source_section", arguments: { sectionId: "s2" } },
        { type: "tool_call", callId: "file_1", name: "read_file", arguments: {} },
      ],
      stopReason: "tool_calls",
    },
    {
      blocks: [{ type: "tool_call", callId: "valid_submit", name: "submit_task", arguments: { changeSetId: "changeset_1" } }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({ model, registry, context: context(), initialMessages });
  assert.equal(result.status, "submitted");
  assert.equal(sections, 2, "both section reads ran in the batched turn");
  assert.equal(reads, 1);
  assert.equal(model.requests.length, 2, "one turn for all reads instead of one per section");
});

test("an invalid lifecycle batch is rejected without execution and corrected in-loop", async () => {
  let reads = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => reads++));
  registry.register(submitTool());
  const invalidBatch = (suffix: string) => ({
    blocks: [
      { type: "tool_call" as const, callId: `invalid_submit_${suffix}`, name: "submit_task", arguments: { changeSetId: "must_not_execute" } },
      { type: "tool_call" as const, callId: `invalid_read_${suffix}`, name: "read_file", arguments: {} },
    ],
    stopReason: "tool_calls" as const,
  });
  const model = new ScriptedModel([
    invalidBatch("1"),
    {
      blocks: [{ type: "tool_call", callId: "valid_submit", name: "submit_task", arguments: { changeSetId: "changeset_after_protocol_repair" } }],
      stopReason: "tool_calls",
    },
  ]);
  const result = await runAgentLoop({ model, registry, context: context(), initialMessages });
  assert.equal(result.status, "submitted");
  assert.equal(reads, 0);
  assert.equal(model.requests.length, 2);
  assert.deepEqual(
    model.requests[1].messages
      .filter((message) => message.role === "tool")
      .map((message) =>
        typeof message.content === "object" && !Array.isArray(message.content)
          ? [message.content.callId, message.content.error?.code]
          : []
      ),
    [
      ["invalid_submit_1", "invalid_lifecycle_batch"],
      ["invalid_read_1", "invalid_lifecycle_batch"],
    ]
  );

  const repeated = await runAgentLoop({
    model: new ScriptedModel([invalidBatch("a"), invalidBatch("b"), invalidBatch("c")]),
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(repeated.status, "suspended");
  assert.equal(repeated.reason, "protocol_error");
  if (repeated.status === "suspended") assert.equal(repeated.errorCode, "invalid_lifecycle_batch");
  assert.equal(reads, 0);
});

test("an invalid lifecycle batch is durably rejected before resume", async () => {
  let reads = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => reads++));
  registry.register(submitTool());
  const invalid = {
    blocks: [
      { type: "tool_call" as const, callId: "invalid_submit", name: "submit_task", arguments: { changeSetId: "must_not_execute" } },
      { type: "tool_call" as const, callId: "invalid_read", name: "read_file", arguments: {} },
    ],
    stopReason: "tool_calls" as const,
  };
  const exhausted = (suffix: string) => ({
    ...invalid,
    blocks: invalid.blocks.map((block) => ({ ...block, callId: `${block.callId}_${suffix}` })),
  });
  const first = await runAgentLoop({
    model: new ScriptedModel([exhausted("x"), exhausted("y"), {
      blocks: [
        {
          type: "tool_call",
          callId: "invalid_submit",
          name: "submit_task",
          arguments: { changeSetId: "must_not_execute" },
        },
        {
          type: "tool_call",
          callId: "invalid_read",
          name: "read_file",
          arguments: {},
        },
      ],
      stopReason: "tool_calls",
    }]),
    registry,
    context: context(),
    initialMessages,
  });
  assert.equal(first.status, "suspended");
  assert.equal(first.reason, "protocol_error");
  if (first.status === "suspended") {
    assert.equal(first.errorCode, "invalid_lifecycle_batch");
  }
  assert.equal(reads, 0);
  assert.deepEqual(
    first.messages
      .filter((message) => message.role === "tool")
      .map((message) =>
        typeof message.content === "object" && !Array.isArray(message.content)
          ? [message.content.callId, message.content.error?.code]
          : []
      ),
    [
      ["invalid_submit_x", "invalid_lifecycle_batch"],
      ["invalid_read_x", "invalid_lifecycle_batch"],
      ["invalid_submit_y", "invalid_lifecycle_batch"],
      ["invalid_read_y", "invalid_lifecycle_batch"],
      ["invalid_submit", "invalid_lifecycle_batch"],
      ["invalid_read", "invalid_lifecycle_batch"],
    ]
  );

  const resumedModel = new ScriptedModel([{
    blocks: [{
      type: "tool_call",
      callId: "valid_submit",
      name: "submit_task",
      arguments: { changeSetId: "changeset_after_protocol_repair" },
    }],
    stopReason: "tool_calls",
  }]);
  const resumed = await runAgentLoop({
    model: resumedModel,
    registry,
    context: context(),
    initialMessages: first.messages,
  });
  assert.equal(resumed.status, "submitted");
  assert.equal(resumedModel.requests.length, 1);
  assert.equal(reads, 0);
});

test("restart quarantines a legacy pending invalid lifecycle batch", async () => {
  let reads = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => reads++));
  registry.register(submitTool());
  const model = new ScriptedModel([{
    blocks: [{
      type: "tool_call",
      callId: "replacement_submit",
      name: "submit_task",
      arguments: { changeSetId: "changeset_legacy_recovered" },
    }],
    stopReason: "tool_calls",
  }]);
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages: [
      ...initialMessages,
      {
        id: "assistant_legacy_invalid",
        role: "assistant",
        content: [
          {
            type: "tool_call",
            callId: "legacy_submit",
            name: "submit_task",
            arguments: { changeSetId: "must_not_execute" },
          },
          {
            type: "tool_call",
            callId: "legacy_read",
            name: "read_file",
            arguments: {},
          },
        ],
      },
    ],
  });
  assert.equal(result.status, "submitted");
  assert.equal(model.requests.length, 1);
  assert.equal(reads, 0);
});

test("checkpoint failure suspends before a newly proposed tool side effect", async () => {
  let executions = 0;
  const registry = new ToolRegistry();
  registry.register(textTool("write_file", "written", () => executions++));
  const result = await runAgentLoop({
    model: new ScriptedModel([
      {
        blocks: [
          {
            type: "tool_call",
            callId: "write_1",
            name: "write_file",
            arguments: {},
          },
        ],
        stopReason: "tool_calls",
      },
    ]),
    registry,
    context: context(),
    initialMessages,
    onCheckpoint: async () => {
      throw new Error("disk unavailable");
    },
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "checkpoint_error");
  assert.equal(executions, 0);
});

test("model working context compacts deterministically without deleting raw session history", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "intent", role: "user", content: "Protected task intent" },
  ];
  for (let index = 0; index < 50; index += 1) {
    messages.push({
      id: `assistant-${index}`,
      role: "assistant",
      content: [{
        type: "tool_call",
        callId: `call-${index}`,
        name: "fs.read",
        arguments: index === 20
          ? {
              path: `file-${index}.ts`,
              content: `${"😀".repeat(5_000)}END`,
              apiKey: "must-not-survive-compaction",
            }
          : { path: `file-${index}.ts` },
      }],
    });
    messages.push({
      id: `tool-${index}`,
      role: "tool",
      content: {
        callId: `call-${index}`,
        toolName: "fs.read",
        isError: false,
        content: [{ type: "text", text: `content-${index}` }],
      },
    });
  }
  const compacted = compactAgentMessages(messages, {
    maxMessages: 30,
    maxBytes: 64 * 1024,
    retainRecent: 6,
  });
  assert.equal(messages.length, 102, "raw checkpoint history is untouched");
  assert.equal(compacted.length < messages.length, true);
  assert.equal(compacted.some((message) => message.id === "system"), true);
  assert.equal(compacted.some((message) => message.id === "intent"), true);
  const summary = compacted.find((message) => message.id.startsWith("compacted-history:"));
  assert.ok(summary && typeof summary.content === "string");
  assert.match(summary.content, /COMPACTED_AGENT_HISTORY/);
  assert.match(
    summary.content,
    /"arguments":\{"path":"file-0\.ts"\}/,
    "ordinary tool arguments survive working-set compaction"
  );
  assert.match(summary.content, /argumentsSummary/);
  assert.match(summary.content, /file-20\.ts/);
  const oversizedArgumentBytes = Buffer.byteLength(JSON.stringify({
    path: "file-20.ts",
    content: `${"😀".repeat(5_000)}END`,
    apiKey: "[REDACTED]",
  }));
  assert.match(summary.content, new RegExp(`"byteLength":${oversizedArgumentBytes}`));
  assert.equal(
    summary.content.includes("😀".repeat(1_000)),
    false,
    "large tool arguments are represented by a bounded summary"
  );
  assert.equal(summary.content.includes("must-not-survive-compaction"), false);
  assert.equal(summary.content.includes("�"), false, "UTF-8 previews keep code points intact");
  for (const line of summary.content.split("\n").filter((line) => line.startsWith("{"))) {
    assert.equal(
      Buffer.byteLength(line) <= 8 * 1024,
      true,
      "each compacted fact remains independently bounded"
    );
  }
  assert.deepEqual(
    compactAgentMessages(messages, { maxMessages: 30, maxBytes: 64 * 1024, retainRecent: 6 }),
    compacted,
    "same history produces byte-identical working context"
  );
});

test("compacted history keeps the outcome and artifact IDs of an inspected command", () => {
  const evidenceId = `evidence_${"a".repeat(64)}`;
  const stdoutArtifactHash = "b".repeat(64);
  const stderrArtifactHash = "c".repeat(64);
  const workingTreeId = "d".repeat(40);
  const reusedFrom = `evidence_${"e".repeat(64)}`;
  const result = {
    callId: "read-evidence",
    toolName: "inspect_evidence",
    isError: false,
    content: [{ type: "json" as const, value: [{
      id: evidenceId,
      fact: {
        kind: "command",
        label: "Exact-tree tests",
        exitCode: 0,
        timedOut: false,
        reused_from: reusedFrom,
        stdoutArtifactHash,
        stderrArtifactHash,
        cleanup: { state: "verified_empty", verifiedAt: "2026-12-07T16:00:00.000Z" },
        workingTreeIdentity: { status: "known", treeId: workingTreeId },
        childEnvironmentIdentity: { fingerprint: "unneeded-environment-fingerprint" },
      },
    }] }],
  };
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Review the submitted tree." },
    { id: "evidence-call", role: "assistant", content: [{ type: "tool_call", callId: result.callId, name: result.toolName, arguments: { evidenceId: evidenceId.slice(0, 18) } }] },
    { id: "evidence-result", role: "tool", content: result },
    ...Array.from({ length: 18 }, (_, index): AgentMessage => ({
      id: `assistant-${index}`,
      role: "assistant",
      content: "Additional inspection details ".repeat(16),
    })),
  ];
  const working = compactAgentMessages(messages, { maxMessages: 9, maxBytes: 8 * 1024, retainRecent: 3 });
  const summary = working.find((message) => message.id.startsWith("compacted-history:"));
  assert.ok(summary && typeof summary.content === "string");
  assert.equal(working.some((message) => message.id === "evidence-result"), false);
  const receipt = summary.content.split("\n").filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line)).find((entry) => entry.callId === result.callId);
  assert.deepEqual(receipt?.commandEvidence, {
    evidenceId, label: "Exact-tree tests", exitCode: 0, reusedFrom, cleanup: "verified_empty",
    workingTreeId, stdoutArtifactHash, stderrArtifactHash,
  });
  assert.doesNotMatch(summary.content, /unneeded-environment-fingerprint/);
});

test("working context removes command reuse snapshots from existing checkpoints", () => {
  const visibleFact = { kind: "command", exitCode: 0, stdoutArtifactHash: "a".repeat(64), reused_from: "earlier-evidence" };
  const fact = { ...visibleFact, executionSnapshot: { key: "b".repeat(64), process: { output: ["duplicate tail"] } } };
  const result = {
    callId: "evidence-call",
    toolName: "run_evidence_command",
    isError: false,
    content: [
      { type: "json" as const, value: { id: "evidence-id", fact } },
      { type: "text" as const, text: "stdout: duplicate tail" },
    ],
  };
  const messages: AgentMessage[] = [
    { id: "call", role: "assistant", content: [{ type: "tool_call", callId: result.callId, name: result.toolName, arguments: {} }] },
    { id: "result", role: "tool", content: result },
  ];
  const before = structuredClone(messages);
  assert.deepEqual(compactAgentMessages(messages), [messages[0], {
    ...messages[1],
    content: { ...result, content: [{ type: "json", value: { id: "evidence-id", fact: visibleFact } }, result.content[1]] },
  }]);
  assert.deepEqual(messages, before);
});

test("working-set compaction never orphans a tool result from its call", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "intent", role: "user", content: "Build it" },
  ];
  for (let index = 0; index < 50; index += 1) {
    messages.push({
      id: `assistant-${index}`,
      role: "assistant",
      content: [{ type: "tool_call", callId: `call-${index}`, name: "fs.read", arguments: { path: `f${index}` } }],
    });
    messages.push({
      id: `tool-${index}`,
      role: "tool",
      content: { callId: `call-${index}`, toolName: "fs.read", isError: false, content: [{ type: "text", text: "x" }] },
    });
  }
  // 102 messages, retain 11: the naive cutoff lands on a tool result.
  const compacted = compactAgentMessages(messages, { maxMessages: 30, maxBytes: 512 * 1024, retainRecent: 11 });
  const issued = new Set<string>();
  for (const message of compacted) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) if (block.type === "tool_call") issued.add(block.callId);
    }
    if (message.role === "tool") {
      const callId = (message.content as { callId: string }).callId;
      assert.equal(issued.has(callId), true, `tool result ${callId} keeps its assistant call`);
    }
  }
});

test("working context keeps only the newest runner-owned state and resume snapshots", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "context:old", role: "user", content: "Old projection" },
    { id: "action-resume:1", role: "user", content: "Old action" },
    { id: "context:new", role: "user", content: "Current projection" },
    { id: "action-resume:2", role: "user", content: "Current action" },
  ];
  const working = compactAgentMessages(messages);
  assert.deepEqual(
    working.map((message) => message.id),
    ["system", "context:new", "action-resume:2"]
  );
  assert.equal(messages.length, 5, "durable raw history is not mutated");
});

function expectationsReview(
  input: RecordVerifierExpectationsInput,
): VerifierReviewProjection {
  return {
    reviewId: input.reviewId,
    targetRevision: input.targetRevision,
    finalVerificationGenerationId: "generation",
    runtime: {
      runtimeId: input.actor.id,
      providerId: "google",
      modelId: "google/verifier-model",
      modelIdentity: "verifier-model",
      sessionId: "verdict-session",
    },
    excludedModels: [{
      source: "architect",
      runtimeId: "openai:architect",
      modelIdentity: "architect-model",
    }],
    criteria: input.expectations.map((expectation) => ({
      taskId: expectation.taskId,
      criterionId: expectation.criterionId,
    })),
    status: "requested",
    state: "current",
    requestedAt: input.occurredAt,
    twoPass: true,
    baselineRevision: input.baselineRevision,
    expectations: input.expectations,
    expectationsSessionId: input.sessionId,
  };
}

function context() {
  return {
    runId: "run_1",
    sessionId: "session_1",
    actor: { role: "worker" as const, id: "worker_1" },
  };
}

function textTool(
  name: string,
  output: string,
  onExecute: () => void = () => undefined
): NativeTool<Record<string, never>> {
  return {
    definition: {
      name,
      description: "Read text",
      inputSchema: { type: "object", additionalProperties: false },
      readOnly: true,
      effect: "none",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async () => {
      onExecute();
      return { content: [{ type: "text", text: output }], isError: false };
    },
  };
}

function submitPlanCritiqueTool(signal: {
  critiqueId: string;
  blockingFindingCount: number;
}): NativeTool<Record<string, unknown>> {
  return {
    definition: {
      name: "submit_plan_critique",
      description: "Submit the typed plan critique",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
      lifecycle: true,
    },
    validate: (input) =>
      typeof input === "object" && input !== null && !Array.isArray(input)
        ? { ok: true, value: input as Record<string, unknown> }
        : { ok: false, issues: ["findings are required"] },
    execute: async () => ({
      content: [{ type: "json", value: signal }],
      isError: false,
      lifecycle: {
        type: "plan_critique_submitted",
        critiqueId: signal.critiqueId,
        blockingFindingCount: signal.blockingFindingCount,
      },
    }),
  };
}

function submitTool(): NativeTool<{ changeSetId: string }> {
  return {
    definition: {
      name: "submit_task",
      description: "Submit a typed change set",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "workspace",
      lifecycle: true,
    },
    validate: (input) =>
      typeof input === "object" &&
      input !== null &&
      typeof (input as { changeSetId?: unknown }).changeSetId === "string"
        ? { ok: true, value: input as { changeSetId: string } }
        : { ok: false, issues: ["changeSetId is required"] },
    execute: async (input) => ({
      content: [{ type: "text", text: `Submitted ${input.changeSetId}` }],
      isError: false,
      lifecycle: { type: "submit_task", changeSetId: input.changeSetId },
    }),
  };
}

function mutationTool(): NativeTool<Record<string, never>> {
  return {
    definition: {
      name: "write_file",
      description: "Change workspace state",
      inputSchema: { type: "object", additionalProperties: false },
      readOnly: false,
      effect: "workspace",
    },
    validate: () => ({ ok: true, value: {} }),
    execute: async () => ({
      content: [{ type: "text", text: "written" }],
      isError: false,
    }),
  };
}

function failingMutationTool(): NativeTool<Record<string, never>> {
  return {
    ...mutationTool(),
    execute: async () => ({
      content: [{ type: "text", text: "write failed" }],
      isError: true,
      error: { code: "write_failed", message: "write failed" },
    }),
  };
}

function failingEvidenceTool(): NativeTool<Record<string, unknown>> {
  return {
    definition: {
      name: "run_evidence_command",
      description: "Run deterministic evidence",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    },
    validate: (input) => ({
      ok: true,
      value: input as Record<string, unknown>,
    }),
    execute: async (input) => ({
      content: [{
        type: "json",
        value: {
          fact: {
            kind: "command",
            label: input.label,
            command: input.command,
            args: input.args,
            cwd: input.cwd,
            exitCode: 1,
          },
        },
      }],
      isError: false,
    }),
  };
}


test("agent loop forwards hosted tools to provider requests", async () => {
  const model = new ScriptedModel([
    { blocks: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  await runAgentLoop({
    model,
    registry: new ToolRegistry(),
    context: context(),
    initialMessages,
    hostedTools: [{ type: "apply_patch" }],
  });
  assert.deepEqual(model.requests[0]?.hostedTools, [{ type: "apply_patch" }]);
});

test("a long session is warned before its turn limit and told to finish with its lifecycle tool", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content", () => undefined));
  registry.register(submitTool());
  const reads = Array.from({ length: 8 }, (_, index) => ({
    blocks: [{ type: "tool_call" as const, callId: `read_${index}`, name: "read_file", arguments: {} }],
    stopReason: "tool_calls" as const,
  }));
  const model = new ScriptedModel(reads);
  const result = await runAgentLoop({ model, registry, context: context(), initialMessages, maxTurns: 8 });
  assert.equal(result.status, "suspended");
  const reminders = (index: number) => model.requests[index]!.messages
    .filter((message) => message.id.startsWith("turn-budget-reminder:"))
    .map((message) => String(message.content).split("\n")[1]);
  assert.deepEqual(reminders(4), [], "no reminder while turns are plentiful");
  assert.deepEqual(reminders(5), ["You have 3 model turns left in this session."]);
  assert.deepEqual(reminders(7), ["This is your final model turn in this session."], "only the newest reminder is kept");
  assert.match(String(model.requests[7]!.messages.find((message) => message.id.startsWith("turn-budget-reminder:"))!.content), /submit_task/);
});

test("working-set compaction keeps a byte-identical prefix across consecutive turns for prompt caching", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "intent", role: "user", content: "Build it" },
  ];
  const pushTurn = (index: number) => {
    messages.push({
      id: `assistant-${index}`,
      role: "assistant",
      content: [{ type: "tool_call", callId: `call-${index}`, name: "fs.read", arguments: { path: `f${index}` } }],
    });
    messages.push({
      id: `tool-${index}`,
      role: "tool",
      content: { callId: `call-${index}`, toolName: "fs.read", isError: false, content: [{ type: "text", text: "x".repeat(200) }] },
    });
  };
  for (let index = 0; index < 60; index += 1) pushTurn(index);
  const limits = { maxMessages: 80, maxBytes: 512 * 1024, retainRecent: 24 };
  const prefixOf = (list: AgentMessage[]) => JSON.stringify(list.slice(0, list.findIndex((message) => message.id.startsWith("compacted-history:")) + 1));
  const prefixes: string[] = [];
  for (let turn = 0; turn < 8; turn += 1) {
    pushTurn(60 + turn);
    const working = compactAgentMessages(messages, limits);
    assert.ok(working.some((message) => message.id.startsWith("compacted-history:")));
    assert.ok(working.length <= limits.maxMessages);
    prefixes.push(prefixOf(working));
  }
  const changes = prefixes.filter((prefix, index) => index > 0 && prefix !== prefixes[index - 1]).length;
  assert.ok(changes <= 1, `the compacted prefix changed ${changes} times in 8 turns; it must stay stable within a grid window`);
});

test("a session that lives at the byte limit compacts well below it, so its prefix is rarely rewritten", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "intent", role: "user", content: "Build it" },
  ];
  const pushTurn = (index: number) => {
    messages.push({
      id: `assistant-${index}`,
      role: "assistant",
      content: [{ type: "tool_call", callId: `call-${index}`, name: "fs.read", arguments: { path: `f${index}` } }],
    });
    messages.push({
      id: `tool-${index}`,
      role: "tool",
      content: { callId: `call-${index}`, toolName: "fs.read", isError: false, content: [{ type: "text", text: "x".repeat(4_000) }] },
    });
  };
  // Bytes, not message count, are the binding limit, as for a large-context Architect.
  const limits = { maxMessages: 1_000, maxBytes: 200 * 1024, retainRecent: 24 };
  for (let index = 0; index < 60; index += 1) pushTurn(index);
  const prefixOf = (list: AgentMessage[]) => JSON.stringify(list.slice(0, list.findIndex((message) => message.id.startsWith("compacted-history:")) + 1));
  const prefixes: string[] = [];
  for (let turn = 0; turn < 40; turn += 1) {
    pushTurn(60 + turn);
    const working = compactAgentMessages(messages, limits);
    const bytes = Buffer.byteLength(JSON.stringify(working));
    assert.ok(bytes <= limits.maxBytes, `turn ${turn}: ${bytes} bytes exceeds the limit`);
    assert.ok(working.some((message) => message.id.startsWith("compacted-history:")));
    prefixes.push(prefixOf(working));
  }
  const changes = prefixes.filter((prefix, index) => index > 0 && prefix !== prefixes[index - 1]).length;
  assert.ok(changes <= 4, `the compacted prefix changed ${changes} times in 40 turns at the limit`);
});

test("compactMessagesToSummary compacts large pre-plan history once and keeps subsequent prefixes byte-identical", () => {
  const messages: AgentMessage[] = [
    { id: "architect-system", role: "system", content: "System policy" },
    { id: "architect-instructions", role: "system", content: "Project AGENTS.md" },
    { id: "context:plan-1", role: "user", content: "Planning context" },
  ];
  for (let index = 0; index < 30; index += 1) {
    messages.push({
      id: `assistant-${index}`,
      role: "assistant",
      content: [{ type: "tool_call", callId: `call-${index}`, name: "fs.read", arguments: { path: `src/file-${index}.ts` } }],
    });
    messages.push({
      id: `tool-${index}`,
      role: "tool",
      content: { callId: `call-${index}`, toolName: "fs.read", isError: false, content: [{ type: "text", text: "y".repeat(4_000) }] },
    });
  }
  const beforeBytes = Buffer.byteLength(JSON.stringify(messages));
  assert.ok(beforeBytes > 100 * 1024);

  const first = compactMessagesToSummary(messages, {
    markerId: "phase-compaction:post-planning",
    header: "POST_PLANNING_PHASE_COMPACTION (ready plan revision rev-1)",
    maxSummaryBytes: 16 * 1024,
    minBytesToCompact: 64 * 1024,
  });
  assert.deepEqual(
    first.map((m) => m.id),
    ["architect-system", "architect-instructions", "phase-compaction:post-planning"]
  );
  const summaryBytes = Buffer.byteLength(JSON.stringify(first[2]));
  assert.ok(summaryBytes <= 16 * 1024, `expected <= 16 KB summary, got ${summaryBytes}`);

  // Appending post-plan messages and calling again must be a strict no-op (byte-identical prefix).
  const withPostPlan: AgentMessage[] = [
    ...first,
    { id: "context:review-1", role: "user", content: "Review T1" },
    { id: "assistant-review-1", role: "assistant", content: [{ type: "text", text: "Checking T1" }] },
  ];
  const second = compactMessagesToSummary(withPostPlan, {
    markerId: "phase-compaction:post-planning",
    header: "POST_PLANNING_PHASE_COMPACTION (ready plan revision rev-1)",
    maxSummaryBytes: 16 * 1024,
    minBytesToCompact: 64 * 1024,
  });
  assert.deepEqual(second, withPostPlan);
});

test("runAgentLoop injects DUPLICATE_READ_REMINDER after two identical consecutive read-only turns", async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: {
      name: "artifact.read",
      description: "Read artifact slice",
      readOnly: true,
      effect: "none",
      inputSchema: { type: "object", properties: { hash: { type: "string" }, offset: { type: "number" } } },
    },
    validate: (input) => ({ ok: true, value: input as { hash: string; offset: number } }),
    execute: async (input) => ({
      isError: false,
      content: [{ type: "text", text: `slice:${input.hash}:${input.offset}` }],
    }),
  });
  registry.register(submitPlanCritiqueTool({
    critiqueId: "critique-dup",
    blockingFindingCount: 0,
  }));

  const model = new ScriptedModel([
    {
      blocks: [{ type: "tool_call", callId: "c1", name: "artifact.read", arguments: { hash: "abc", offset: 0 } }],
      stopReason: "tool_calls",
    },
    {
      blocks: [{ type: "tool_call", callId: "c2", name: "artifact.read", arguments: { offset: 0, hash: "abc" } }],
      stopReason: "tool_calls",
    },
    {
      blocks: [{ type: "tool_call", callId: "c3", name: "submit_plan_critique", arguments: { findings: [] } }],
      stopReason: "tool_calls",
    },
  ]);

  const result = await runAgentLoop({
    model,
    registry,
    context: {
      runId: "run_dup",
      sessionId: "verifier:dup",
      workspacePath: process.cwd(),
      actor: { role: "verifier", id: "verifier_1" },
    },
    initialMessages: [{ id: "sys", role: "system", content: "Review" }],
    maxTurns: 6,
  });

  assert.equal(result.status, "plan_critique_submitted");
  // Turn 2 saw no reminder (only 1 prior read); turn 3 saw DUPLICATE_READ_REMINDER.
  assert.equal(
    model.requests[1]!.messages.some((m) => m.id.startsWith("duplicate-read-reminder:")),
    false
  );
  const reminder = model.requests[2]!.messages.find((m) => m.id.startsWith("duplicate-read-reminder:"));
  assert.ok(reminder, "expected DUPLICATE_READ_REMINDER on turn 3");
  assert.match(String(reminder.content), /DUPLICATE_READ_REMINDER/);
});

test("isReadOnlyProcessCommand classifies inspection shell scripts as read-only and mutations/tests as progress", () => {
  // Inspection-only shell scripts should be treated as read-only.
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "cd /repo && sed -n '1,80p' runner-v2/src/worker-runtime.ts" } }), true);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "grep -rn 'submit_task' runner-v2/src | head -n 30 2>/dev/null" } }), true);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "git -C /repo status && git log -n 5 --oneline" } }), true);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { command: "ls", args: ["-la", "runner-v2/src"] } }), true);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "find runner-v2/src -name '*.ts' | sort" } }), true);

  // Mutations, redirects, subshells, package managers, and test/build commands must count as progress.
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "sed -i 's/a/b/g' file.ts" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "echo hi > out.txt" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "npm ci --ignore-scripts" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "npx tsx --test runner-v2/test/agent-loop.test.ts" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "git commit -m 'msg'" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "find . -name '*.tmp' -delete" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "process.run", arguments: { script: "echo $(date)" } }), false);
  assert.equal(isReadOnlyProcessCommand({ name: "fs.edit", arguments: { script: "ls" } }), false);
});

test("runAgentLoop triggers MECHANICAL_PROGRESS_REMINDER on read-only process.run loops and resets on test/build commands", async () => {
  const registry = new ToolRegistry();
  registry.register<{ script: string }>({
    definition: {
      name: "process.run",
      description: "Run shell script",
      readOnly: false,
      effect: "workspace",
      inputSchema: { type: "object", properties: { script: { type: "string" } } },
    },
    validate: (input) => ({ ok: true, value: input as { script: string } }),
    execute: async (input) => ({
      isError: false,
      content: [{ type: "text", text: `ran:${input.script}` }],
    }),
  });
  registry.register(submitTool());

  const model = new ScriptedModel([
    { blocks: [{ type: "tool_call", callId: "p1", name: "process.run", arguments: { script: "sed -n '1,20p' a.ts" } }], stopReason: "tool_calls" },
    { blocks: [{ type: "tool_call", callId: "p2", name: "process.run", arguments: { script: "grep -n foo a.ts" } }], stopReason: "tool_calls" },
    // After 2 read-only process.run turns (warnTurns=2), turn 3 should receive MECHANICAL_PROGRESS_REMINDER.
    // Turn 3 runs a test command (counts as progress), resetting the streak so turn 4 does not suspend.
    { blocks: [{ type: "tool_call", callId: "p3", name: "process.run", arguments: { script: "npx tsx --test a.test.ts" } }], stopReason: "tool_calls" },
    { blocks: [{ type: "tool_call", callId: "p4", name: "process.run", arguments: { script: "cat a.ts" } }], stopReason: "tool_calls" },
    { blocks: [{ type: "tool_call", callId: "p5", name: "submit_task", arguments: { changeSetId: "cs_ok" } }], stopReason: "tool_calls" },
  ]);

  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    maxTurns: 8,
    readOnlyStall: { warnTurns: 2, suspendTurns: 3 },
  });

  assert.equal(result.status, "submitted");
  assert.equal(
    model.requests[1]!.messages.some((m) => m.id.startsWith("progress-reminder:")),
    false
  );
  const reminder = model.requests[2]!.messages.find((m) => m.id.startsWith("progress-reminder:"));
  assert.ok(reminder, "expected MECHANICAL_PROGRESS_REMINDER after read-only process.run turns");
  assert.match(String(reminder.content), /read-only shell commands/);
});

test("runAgentLoop appends postPendingMessages after interrupted pending tool calls settle", async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: {
      name: "fs.read",
      description: "Read file",
      readOnly: true,
      effect: "none",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    validate: (input) => ({ ok: true, value: input as { path: string } }),
    execute: async () => ({
      isError: true,
      content: [{ type: "text", text: "rework required" }],
      error: { code: "rework_unchanged_tree", message: "rework required" },
    }),
  });
  registry.register(submitTool());

  const model = new ScriptedModel([
    {
      blocks: [{ type: "tool_call", callId: "s1", name: "submit_task", arguments: { changeSetId: "cs_reworked" } }],
      stopReason: "tool_calls",
    },
  ]);

  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages: [
      { id: "sys", role: "system", content: "Worker" },
      { id: "u1", role: "user", content: "Initial context" },
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_call", callId: "pending_1", name: "fs.read", arguments: { path: "a.ts" } }],
      },
    ],
    postPendingMessages: [
      { id: "context:updated", role: "user", content: "## REVIEW-FEEDBACK: prior-review-feedback\nFix C2." },
    ],
    maxTurns: 4,
  });

  assert.equal(result.status, "submitted");
  const roles = model.requests[0]!.messages.map((message) => message.role);
  assert.deepEqual(roles, ["system", "user", "assistant", "tool", "user"]);
  assert.equal(model.requests[0]!.messages[4]!.id, "context:updated");
});

test("runAgentLoop heals displaced tool_result past intervening user message and defers trailing user on pending tool_call", async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: {
      name: "fs.read",
      description: "Read file",
      readOnly: true,
      effect: "none",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    validate: (input) => ({ ok: true, value: input as { path: string } }),
    execute: async () => ({
      isError: false,
      content: [{ type: "text", text: "settled after restart" }],
    }),
  });
  registry.register(submitTool());

  // Case 1: checkpoint already persisted assistant(tool_call) -> user(context) -> tool(tool_result)
  const healedModel = new ScriptedModel([
    {
      blocks: [{ type: "tool_call", callId: "s1", name: "submit_task", arguments: { changeSetId: "cs_healed" } }],
      stopReason: "tool_calls",
    },
  ]);
  const healed = await runAgentLoop({
    model: healedModel,
    registry,
    context: context(),
    initialMessages: [
      { id: "sys", role: "system", content: "Architect" },
      { id: "u1", role: "user", content: "Initial context" },
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_call", callId: "toolu_interrupted", name: "fs.read", arguments: { path: "a.ts" } }],
      },
      { id: "note:displaced", role: "user", content: "User note inserted before tool_result" },
      {
        id: "t1",
        role: "tool",
        content: { callId: "toolu_interrupted", toolName: "fs.read", isError: true, content: [{ type: "text", text: "interrupted" }] },
      },
    ],
    postPendingMessages: [
      { id: "context:new", role: "user", content: "New guidance context" },
    ],
    maxTurns: 4,
  });
  assert.equal(healed.status, "submitted");
  assert.deepEqual(
    healedModel.requests[0]!.messages.map((m) => `${m.role}:${m.id}`),
    ["system:sys", "user:u1", "assistant:a1", "tool:t1", "user:note:displaced", "user:context:new"],
  );

  // Case 2: caller appended user message directly to initialMessages after an unsettled tool_call
  const deferredModel = new ScriptedModel([
    {
      blocks: [{ type: "tool_call", callId: "s2", name: "submit_task", arguments: { changeSetId: "cs_deferred" } }],
      stopReason: "tool_calls",
    },
  ]);
  const deferred = await runAgentLoop({
    model: deferredModel,
    registry,
    context: context(),
    initialMessages: [
      { id: "sys", role: "system", content: "Architect" },
      { id: "u1", role: "user", content: "Initial context" },
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_call", callId: "toolu_pending", name: "fs.read", arguments: { path: "a.ts" } }],
      },
      { id: "context:trailing", role: "user", content: "Appended before pending settled" },
    ],
    maxTurns: 4,
  });
  assert.equal(deferred.status, "submitted");
  assert.deepEqual(
    deferredModel.requests[0]!.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool", "user"],
  );
  assert.equal(deferredModel.requests[0]!.messages[4]!.id, "context:trailing");
});

test("architectExecutionCompactionEpoch advances across settled reviews, accepted tasks, boundary resolutions, and guidance", async () => {
  const { architectExecutionCompactionEpoch } = await import("../src/native-architect-runtime.js");
  const base = {
    reviewHistory: { T1: [{ decision: "approved" }] },
    delivery: {
      taskAcceptances: { T1: { taskId: "T1" } },
      boundaries: { T1: [{ resolution: { resolution: "recheck" }, resolutionHistory: [{ resolution: "recheck" }] }] },
    },
    userGuidance: {
      g1: { status: "acknowledged" },
      g2: { status: "pending" },
    },
  } as unknown as Parameters<typeof architectExecutionCompactionEpoch>[0];
  const epoch = architectExecutionCompactionEpoch(base);
  assert.equal(epoch.decidedReviews, 1);
  assert.equal(epoch.acceptedTasks, 1);
  assert.equal(epoch.boundaryResolutions, 2);
  assert.equal(epoch.acknowledgedGuidance, 1);
  assert.equal(epoch.total, 5);
  assert.equal(epoch.markerId, "phase-compaction:execution:r1:a1:b2:g1");
});

test("read_only_stall warning states exact suspension cutoff and emits one final warning with 3 turns left", async () => {
  const registry = new ToolRegistry();
  registry.register(textTool("read_file", "content"));
  registry.register(mutationTool());
  registry.register(submitTool());
  const model = new ScriptedModel(
    Array.from({ length: 10 }, (_, index) => ({
      blocks: [{
        type: "tool_call" as const,
        callId: `cutoff_read_${index}`,
        name: "read_file",
        arguments: { offset: index },
      }],
      stopReason: "tool_calls" as const,
    })),
  );
  const result = await runAgentLoop({
    model,
    registry,
    context: context(),
    initialMessages,
    readOnlyStall: { warnTurns: 4, suspendTurns: 10 },
  });
  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "read_only_stall");
  assert.equal(model.requests.length, 10);

  // Initial warning after turn 4 states exact remaining turns (6) and cutoff (10).
  const initial = model.requests[4]!.messages.find((m) => m.id === "progress-reminder:4");
  assert.ok(initial, "expected initial progress reminder after warnTurns=4");
  assert.match(String(initial.content), /after 6 more read-only turns \(at 10 consecutive turns\)/);

  // Final warning appears once after turn 7 (3 remaining) and does not repeat on turns 8-9.
  assert.equal(
    model.requests[6]!.messages.some((m) => m.id.startsWith("progress-reminder:final:")),
    false,
    "final warning should not fire with 4 turns remaining"
  );
  const finalWarn = model.requests[7]!.messages.find((m) => m.id === "progress-reminder:final:7");
  assert.ok(finalWarn, "expected final warning with 3 turns remaining");
  assert.match(String(finalWarn.content), /FINAL WARNING/);
  assert.match(String(finalWarn.content), /Only 3 read-only turns remain/);
  assert.equal(
    model.requests[9]!.messages.filter((m) => m.id.startsWith("progress-reminder:final:")).length,
    1,
    "final warning fires once per streak"
  );
});
