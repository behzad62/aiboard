import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolResult } from "../src/agent-contracts.js";
import { AccountRunnerModel, ProviderTransportError } from "../src/account-runner-model.js";
import { AnthropicModel } from "../src/anthropic-model.js";
import { EncryptedProviderConfigStore } from "../src/encrypted-provider-config-store.js";
import { GoogleModel } from "../src/google-model.js";
import {
  assertEnforceableBuildBudget,
  createProviderModel,
  providerCostEstimator,
  providerModelCostBasis,
} from "../src/native-build-factory.js";
import type { NativeBuildSpec } from "../src/build-spec.js";
import { OpenAICompatibleModel } from "../src/openai-compatible-model.js";
import {
  resolvedProviderBillingBasis,
  validateProviderConfigs,
} from "../src/provider-config-store.js";
import { serializedInputUsage } from "../src/provider-model-utils.js";

test("custom native configuration sends reasoning Off and the output limit on both protocols", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const protocol of ["chat-completions", "responses"] as const) {
      let body: Record<string, unknown> = {};
      globalThis.fetch = async (_input, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json(protocol === "responses"
          ? { output: [], usage: { input_tokens: 1, output_tokens: 1 } }
          : { choices: [{ message: { content: "ready" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      };
      const config = { runtimeId: "custom:local", providerId: "custom", modelId: "local", transport: "openai-compatible" as const,
        baseUrl: "http://localhost:11434/v1", secret: "local", capabilities: ["*"], priority: 0,
        reasoningEffort: "none", protocol, contextWindowTokens: 65_536, maxOutputTokens: 32_768 };
      validateProviderConfigs([config]);
      await createProviderModel(config).complete({ sessionId: "local-cap", messages: [], tools: [] });
      assert.equal(body[protocol === "responses" ? "max_output_tokens" : "max_tokens"], 32_768);
      assert.equal(protocol === "responses" ? (body.reasoning as { effort: string }).effort : body.reasoning_effort, "none");
      for (const maxOutputTokens of [0, -1, 1.5, 65_536]) {
        assert.throws(() => validateProviderConfigs([{ ...config, maxOutputTokens }]), /invalid output token limit/);
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("provider configuration is encrypted at rest and rejects the wrong storage key", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-provider-config-"));
  const path = join(root, "providers.enc");
  try {
    let store = new EncryptedProviderConfigStore(path, Buffer.alloc(32, 1));
    store.save([
      {
        runtimeId: "chatgpt:gpt-5.5",
        providerId: "chatgpt",
        modelId: "gpt-5.5",
        billingBasis: "account_not_metered",
        transport: "account-runner",
        baseUrl: "http://127.0.0.1:1455",
        secret: "account-runner-secret",
        capabilities: ["code"],
        priority: 1,
      },
    ]);
    store.close();
    const bytes = readFileSync(path);
    assert.equal(bytes.includes(Buffer.from("account-runner-secret")), false);
    assert.equal(bytes.includes(Buffer.from("gpt-5.5")), false);

    store = new EncryptedProviderConfigStore(path, Buffer.alloc(32, 1));
    assert.equal(store.load()[0].secret, "account-runner-secret");
    assert.equal(store.load()[0].billingBasis, "account_not_metered");
    store.close();
    assert.throws(
      () => new EncryptedProviderConfigStore(path, Buffer.alloc(32, 2)).load(),
      /decrypt provider configuration/i
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider configuration rejects unknown transports and protocols before persistence", () => {
  const base = {
    runtimeId: "provider:model",
    providerId: "provider",
    modelId: "model",
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
  };
  assert.throws(
    () => validateProviderConfigs([{ ...base, transport: "mystery" as "google" }]),
    /invalid transport/i
  );
  assert.throws(
    () => validateProviderConfigs([{
      ...base,
      transport: "openai-compatible",
      protocol: "legacy" as "responses",
    }]),
    /invalid protocol/i
  );
  assert.throws(
    () => validateProviderConfigs([{
      ...base,
      transport: "openai-compatible",
      inputCostMicrosPerMillion: -1,
    }]),
    /invalid pricing/i
  );
});

test("provider pricing converts token classes to integer microdollars", () => {
  const estimate = providerCostEstimator({
    runtimeId: "provider:model",
    providerId: "provider",
    modelId: "model",
    transport: "openai-compatible",
    baseUrl: "https://example.test/v1",
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
    inputCostMicrosPerMillion: 2_500_000,
    cachedInputCostMicrosPerMillion: 250_000,
    cacheWriteInputCostMicrosPerMillion: 2_500_000,
    outputCostMicrosPerMillion: 15_000_000,
  });
  assert.equal(estimate!(1_000_000, 100_000, 600_000, 100_000), 2_650_000);
});

test("legacy provider configs infer billing conservatively", () => {
  assert.equal(resolvedProviderBillingBasis({
    transport: "account-runner",
    inputCostMicrosPerMillion: 1,
    outputCostMicrosPerMillion: 1,
  }), "api_priced");
  assert.equal(resolvedProviderBillingBasis({
    transport: "account-runner",
  }), "account_not_metered");
  assert.equal(resolvedProviderBillingBasis({
    transport: "anthropic",
  }), "unknown");
  assert.equal(resolvedProviderBillingBasis({
    billingBasis: "account_not_metered",
    transport: "account-runner",
    inputCostMicrosPerMillion: 1,
    outputCostMicrosPerMillion: 1,
  }), "account_not_metered");
});

test("explicit API billing fails closed without usable normal pricing", () => {
  const spec: NativeBuildSpec = {
    version: 2,
    runId: "run_spoofed_pricing",
    projectId: "project_spoofed_pricing",
    objective: "Reject spoofed pricing",
    architectRuntimeId: "proxy:model",
    workerRuntimeIds: ["proxy:model"],
    verifierRuntimeIds: ["proxy:model"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 1,
    permissionProfile: "full",
    runPolicy: "budgeted",
    budgetLimits: { maxEstimatedCostMicros: 1_000_000 },
    createdAt: "2026-07-13T00:00:00.000Z",
    idempotencyKey: "spec:spoofed-pricing",
  };
  const base = {
    runtimeId: "proxy:model",
    providerId: "proxy",
    modelId: "model",
    billingBasis: "api_priced" as const,
    transport: "account-runner" as const,
    baseUrl: "http://127.0.0.1:1455",
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
  };
  const malformed = [
    base,
    { ...base, inputCostMicrosPerMillion: 1 },
    { ...base, outputCostMicrosPerMillion: 1 },
    { ...base, inputCostMicrosPerMillion: Number.NaN, outputCostMicrosPerMillion: 1 },
    { ...base, inputCostMicrosPerMillion: 1, outputCostMicrosPerMillion: Number.POSITIVE_INFINITY },
    { ...base, inputCostMicrosPerMillion: -1, outputCostMicrosPerMillion: 1 },
  ];
  for (const config of malformed) {
    assert.equal(resolvedProviderBillingBasis(config), "unknown");
    assert.equal(providerCostEstimator(config), undefined);
    assert.deepEqual(providerModelCostBasis(config), {
      kind: "unknown",
      billingBasis: "unknown",
    });
    assert.throws(
      () => assertEnforceableBuildBudget(spec, [config]),
      /proxy:model.*pricing.*time limit/i,
    );
    assert.throws(
      () => validateProviderConfigs([config]),
      /api-priced billing requires valid input and output pricing/i,
    );
  }
});

test("serialized input usage accepts only safe non-negative provider integers", () => {
  const body = JSON.stringify({ expanded: "delivered provider body" });
  const estimated = Math.ceil(Buffer.byteLength(body) / 4);
  for (const malformed of [null, "12", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(serializedInputUsage(body, malformed), {
      inputTokens: estimated,
      inputTokenSource: "estimated",
    });
  }
  assert.deepEqual(serializedInputUsage(body, 0), {
    inputTokens: 0,
    inputTokenSource: "reported",
  });
});

test("every native transport estimates malformed provider input from its delivered body", async () => {
  const request = { sessionId: "malformed", messages: [], tools: [] };
  const cases: Array<{
    name: string;
    body: () => string;
    complete: () => Promise<Awaited<ReturnType<OpenAICompatibleModel["complete"]>>>;
  }> = [];
  let accountBody = "";
  cases.push({
    name: "account",
    body: () => accountBody,
    complete: () => new AccountRunnerModel({
      baseUrl: "http://runner.test",
      runnerPath: "nvidia",
      runnerToken: "token",
      modelId: "model",
      fetch: async (_input, init) => {
        accountBody = String(init?.body);
        return new Response(
          `data: ${JSON.stringify({ type: "usage", usage: { inputTokens: "12" } })}\n\ndata: ${JSON.stringify({ type: "done" })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    }).complete(request),
  });
  let openAiBody = "";
  cases.push({
    name: "openai",
    body: () => openAiBody,
    complete: () => new OpenAICompatibleModel({
      baseUrl: "https://api.test/v1",
      apiKey: "secret",
      modelId: "model",
      fetch: async (_input, init) => {
        openAiBody = String(init?.body);
        return Response.json({ choices: [{ message: {} }], usage: { prompt_tokens: null } });
      },
    }).complete(request),
  });
  let anthropicBody = "";
  cases.push({
    name: "anthropic",
    body: () => anthropicBody,
    complete: () => new AnthropicModel({
      apiKey: "secret",
      modelId: "model",
      fetch: async (_input, init) => {
        anthropicBody = String(init?.body);
        return Response.json({ content: [], usage: { input_tokens: -1 } });
      },
    }).complete(request),
  });
  let googleBody = "";
  cases.push({
    name: "google",
    body: () => googleBody,
    complete: () => new GoogleModel({
      apiKey: "secret",
      modelId: "model",
      fetch: async (_input, init) => {
        googleBody = String(init?.body);
        return Response.json({ candidates: [], usageMetadata: { promptTokenCount: 1.5 } });
      },
    }).complete(request),
  });

  for (const item of cases) {
    const turn = await item.complete();
    assert.deepEqual(turn.usage, {
      inputTokens: Math.ceil(Buffer.byteLength(item.body()) / 4),
      inputTokenSource: "estimated",
    }, item.name);
  }
});

test("metered account-runner proxy keeps API billing and immutable pricing", () => {
  const proxy = {
    runtimeId: "nvidia:model",
    providerId: "nvidia",
    modelId: "model",
    transport: "account-runner" as const,
    billingBasis: "api_priced" as const,
    baseUrl: "http://127.0.0.1:1455",
    secret: "api-key",
    runnerToken: "runner-token",
    capabilities: ["*"],
    priority: 1,
    inputCostMicrosPerMillion: 2_000_000,
    outputCostMicrosPerMillion: 8_000_000,
  };
  assert.equal(providerCostEstimator(proxy)!(1_000_000, 1_000_000), 10_000_000);
  assert.deepEqual(providerModelCostBasis(proxy), {
    kind: "api_estimate",
    billingBasis: "api_priced",
    inputCostMicrosPerMillion: 2_000_000,
    outputCostMicrosPerMillion: 8_000_000,
    cachedInputCostMicrosPerMillion: 2_000_000,
    cacheWriteInputCostMicrosPerMillion: 2_000_000,
  });
});

test("Runner rejects USD-only runs with any unpriced selectable runtime", () => {
  const spec: NativeBuildSpec = {
    version: 2,
    runId: "run_usd",
    projectId: "project",
    objective: "Enforce the configured budget.",
    architectRuntimeId: "api:priced",
    workerRuntimeIds: ["api:priced"],
    verifierRuntimeIds: ["api:priced"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 1,
    permissionProfile: "full",
    runPolicy: "budgeted",
    budgetLimits: { maxEstimatedCostMicros: 1_000_000 },
    createdAt: "2026-07-13T00:00:00.000Z",
    idempotencyKey: "spec:usd",
  };
  const base = {
    providerId: "provider",
    modelId: "model",
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
  };
  const priced = {
    ...base,
    runtimeId: "api:priced",
    transport: "openai-compatible" as const,
    baseUrl: "https://example.test/v1",
    inputCostMicrosPerMillion: 0,
    outputCostMicrosPerMillion: 0,
  };
  const account = {
    ...base,
    runtimeId: "account:model",
    transport: "account-runner" as const,
    baseUrl: "http://127.0.0.1:1455",
  };
  const meteredProxy = {
    ...account,
    runtimeId: "nvidia:priced",
    billingBasis: "api_priced" as const,
    inputCostMicrosPerMillion: 1,
    outputCostMicrosPerMillion: 1,
  };
  const unknown = {
    ...base,
    runtimeId: "api:unknown",
    transport: "anthropic" as const,
  };
  assert.doesNotThrow(() => assertEnforceableBuildBudget(spec, [priced]));
  assert.doesNotThrow(() => assertEnforceableBuildBudget(spec, [meteredProxy]));
  assert.throws(() => assertEnforceableBuildBudget(spec, [account]), /account:model.*time limit/i);
  assert.throws(() => assertEnforceableBuildBudget(spec, [unknown]), /api:unknown.*pricing.*time limit/i);
  assert.throws(() => assertEnforceableBuildBudget(spec, [priced, account]), /account:model/i);
  assert.doesNotThrow(() => assertEnforceableBuildBudget({
    ...spec,
    budgetLimits: { maxActiveMs: 60_000 },
  }, [account, unknown]));
  assert.doesNotThrow(() => assertEnforceableBuildBudget({
    ...spec,
    budgetLimits: { maxEstimatedCostMicros: 1_000_000, maxActiveMs: 60_000 },
  }, [account, unknown]));
});

test("account runner transport maps native tool calls, usage, and tool results", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      type: "tool_call",
      toolCall: { id: "call_1", name: "fs_read", arguments: { path: "a.txt" } },
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      type: "usage",
      usage: { inputTokens: 12, outputTokens: 3 },
    })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "done" })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const model = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-5.5",
    });
    const turn = await model.complete({
      sessionId: "session_1",
      messages: [
        { id: "system", role: "system", content: "Use tools." },
        {
          id: "tool",
          role: "tool",
          content: {
            callId: "prior",
            toolName: "fs.read",
            content: [{ type: "text", text: "contents" }],
            isError: false,
          },
        },
      ],
      tools: [
        {
          name: "fs.read",
          description: "Read",
          inputSchema: { type: "object" },
          readOnly: true,
          effect: "none",
        },
      ],
    });
    assert.equal(turn.stopReason, "tool_calls");
    assert.deepEqual(turn.blocks[0], {
      type: "tool_call",
      callId: "call_1",
      name: "fs.read",
      arguments: { path: "a.txt" },
    });
    assert.deepEqual(turn.usage, {
      inputTokens: 12,
      inputTokenSource: "reported",
      outputTokens: 3,
    });
    assert.match(JSON.stringify(requests[0]), /TOOL_RESULT/);
    assert.equal((requests[0].functionTools as unknown[]).length, 1);
    assert.equal(
      (requests[0].functionTools as Array<{ name: string }>)[0].name,
      "fs_read"
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("account runner preserves typed SSE errors and settles the reader before rejection", async () => {
  for (const metadata of [
    { statusCode: 401, code: "unauthorized" },
    { statusCode: 429, code: "rate_limit", retryAfterMs: 12_000 },
    { statusCode: 503, code: "overloaded", retryAfterMs: 9_000 },
  ]) {
    let cancelled = false;
    let released = false;
    let reads = 0;
    const reader = {
      async read() {
        reads += 1;
        if (reads > 1) return { done: true, value: undefined };
        return {
          done: false,
          value: new TextEncoder().encode(
            `data: ${JSON.stringify({
              type: "error",
              error: "Safe provider failure.",
              errorMetadata: metadata,
            })}\n\n`
          ),
        };
      },
      async cancel() {
        cancelled = true;
      },
      releaseLock() {
        released = true;
      },
    };
    const model = new AccountRunnerModel({
      baseUrl: "http://runner.example",
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-test",
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body: { getReader: () => reader },
        }) as unknown as Response,
    });

    await assert.rejects(
      model.complete({ sessionId: `sse-${metadata.statusCode}`, messages: [], tools: [] }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderTransportError);
        assert.equal(error.status, metadata.statusCode);
        assert.equal(error.code, metadata.code);
        assert.equal(error.retryAfterMs, metadata.retryAfterMs);
        return true;
      }
    );
    assert.equal(cancelled, true);
    assert.equal(released, true);
  }
});

test("account runner retains usage in JSON and partial SSE metadata updates", async () => {
  for (const stream of [false,true]) {
    const model=new AccountRunnerModel({baseUrl:'http://127.0.0.1:1455',runnerPath:'chatgpt',runnerToken:'fixture',modelId:'fixture',
      fetch:async()=>stream ? new Response([
        {type:'usage',usage:{inputTokens:100,outputTokens:40}},
        {type:'usage',usage:{cachedInputTokens:30,cacheWriteInputTokens:5}},
        {type:'done'},
      ].map(e=>`data: ${JSON.stringify(e)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}}):
      new Response(JSON.stringify({content:'OK',usage:{inputTokens:100,outputTokens:40,cachedInputTokens:30,cacheWriteInputTokens:5}}),{headers:{'content-type':'application/json'}})});
    const turn=await model.complete({sessionId:'usage-fixture',messages:[],tools:[]});
    assert.deepEqual(turn.usage,{inputTokens:100,inputTokenSource:'reported',outputTokens:40,cachedInputTokens:30,cacheWriteInputTokens:5});
  }
});

test("account runner normalizes strict textual tool-call records from streamed tokens", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      type: "token",
      content: "Inspecting the renderer.\nTOOL_CALL {\"id\":\"call_",
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      type: "token",
      content: "text_1\",\"name\":\"fs.read\",\"arguments\":{\"path\":\"src/game.js\"}}\nTOOL_CALL {\"id\":\"call_text_2\",\"name\":\"fs_search\",\"arguments\":{\"query\":\"projectile\"}}\n",
    })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "done" })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const model = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-5.4",
    });
    const turn = await model.complete({
      sessionId: "session_textual_tools",
      messages: [],
      tools: [
        {
          name: "fs.read",
          description: "Read",
          inputSchema: { type: "object" },
          readOnly: true,
          effect: "none",
        },
        {
          name: "fs.search",
          description: "Search",
          inputSchema: { type: "object" },
          readOnly: true,
          effect: "none",
        },
      ],
    });

    assert.equal(turn.stopReason, "tool_calls");
    assert.deepEqual(turn.blocks, [
      { type: "text", text: "Inspecting the renderer." },
      {
        type: "tool_call",
        callId: "call_text_1",
        name: "fs.read",
        arguments: { path: "src/game.js" },
      },
      {
        type: "tool_call",
        callId: "call_text_2",
        name: "fs.search",
        arguments: { query: "projectile" },
      },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("account runner normalizes strict textual tool calls from non-stream responses", async () => {
  const model = new AccountRunnerModel({
    baseUrl: "http://runner.example",
    runnerPath: "chatgpt",
    runnerToken: "local-token",
    modelId: "gpt-5.4",
    fetch: async () => Response.json({
      content: 'TOOL_CALL {"id":"call_json","name":"fs_read","arguments":{"path":"README.md"}}',
    }),
  });
  const turn = await model.complete({
    sessionId: "session_non_stream_textual_tool",
    messages: [],
    tools: [{
      name: "fs.read",
      description: "Read",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    }],
  });

  assert.equal(turn.stopReason, "tool_calls");
  assert.deepEqual(turn.blocks, [{
    type: "tool_call",
    callId: "call_json",
    name: "fs.read",
    arguments: { path: "README.md" },
  }]);
});

test("account runner strips provider annotations after textual tool records", async () => {
  const model = new AccountRunnerModel({
    baseUrl: "http://runner.example",
    runnerPath: "chatgpt",
    runnerToken: "local-token",
    modelId: "gpt-5.4",
    fetch: async () => Response.json({
      content:
        'TOOL_CALL {"id":"call_annotated","name":"fs_read","arguments":{"path":"README.md"}} RTLU to=functions.browser_wheel',
    }),
  });

  const turn = await model.complete({
    sessionId: "session_annotated_textual_tool",
    messages: [],
    tools: [{
      name: "fs.read",
      description: "Read",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    }],
  });

  assert.equal(turn.stopReason, "tool_calls");
  assert.deepEqual(turn.blocks, [{
    type: "tool_call",
    callId: "call_annotated",
    name: "fs.read",
    arguments: { path: "README.md" },
  }]);
});

test("account runner prefers native tool events over duplicate textual records", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      type: "token",
      content: 'TOOL_CALL {"id":"call_duplicate","name":"fs_read","arguments":{"path":"README.md"}}',
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      type: "tool_call",
      toolCall: {
        id: "call_duplicate",
        name: "fs_read",
        arguments: { path: "README.md" },
      },
    })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "done" })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const model = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-5.4",
    });
    const turn = await model.complete({
      sessionId: "session_native_wins",
      messages: [],
      tools: [{
        name: "fs.read",
        description: "Read",
        inputSchema: { type: "object" },
        readOnly: true,
        effect: "none",
      }],
    });

    assert.equal(
      turn.blocks.filter((block) => block.type === "tool_call").length,
      1
    );
    assert.deepEqual(turn.blocks.at(-1), {
      type: "tool_call",
      callId: "call_duplicate",
      name: "fs.read",
      arguments: { path: "README.md" },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("account runner leaves malformed or unknown textual tool-call records as text", async () => {
  const content = [
    "TOOL_CALL not-json",
    'TOOL_CALL {"id":"unknown","name":"shell_exec","arguments":{"command":"oops"}}',
  ].join("\n");
  const model = new AccountRunnerModel({
    baseUrl: "http://runner.example",
    runnerPath: "chatgpt",
    runnerToken: "local-token",
    modelId: "gpt-5.4",
    fetch: async () => Response.json({ content }),
  });

  const turn = await model.complete({
    sessionId: "session_untrusted_text",
    messages: [],
    tools: [{
      name: "fs.read",
      description: "Read",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    }],
  });

  assert.equal(turn.stopReason, "end_turn");
  assert.deepEqual(turn.blocks, [{ type: "text", text: content }]);
});

test("account runner sends only current-round image artifacts to image-capable models", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ type: "done" })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const recentHash = "b".repeat(64);
    const model = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-5.3-codex-spark",
      inputCapabilities: { image: true, document: true, audio: false, video: false },
      readArtifact: async (hash) => {
        assert.equal(hash, recentHash);
        return Buffer.from("recent-png");
      },
    });
    const imageTurn = await model.complete({
      sessionId: "session_image",
      messages: [
        {
          id: "old_tool",
          role: "tool",
          content: toolResult("old", "a".repeat(64)),
        },
        { id: "assistant", role: "assistant", content: "Capture a fresh screenshot." },
        {
          id: "recent_tool",
          role: "tool",
          content: toolResult("recent", recentHash),
        },
      ],
      tools: [],
    });

    assert.deepEqual(requests[0].attachments, [
      {
        category: "image",
        filename: "recent screenshot.png",
        mimeType: "image/png",
        base64Data: Buffer.from("recent-png").toString("base64"),
      },
    ]);
    assert.deepEqual(imageTurn.usage, {
      inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(requests[0])) / 4),
      inputTokenSource: "estimated",
    });

    const textOnly = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "text-only",
      inputCapabilities: { image: false, document: true, audio: false, video: false },
      readArtifact: async () => {
        throw new Error("text-only models must not resolve image bytes");
      },
    });
    await textOnly.complete({
      sessionId: "session_text",
      messages: [
        { id: "assistant_2", role: "assistant", content: "Capture." },
        { id: "tool_2", role: "tool", content: toolResult("recent", recentHash) },
      ],
      tools: [],
    });
    assert.deepEqual(requests[1].attachments, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("account runner HTTP failures preserve status for provider routing", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
    response.end(JSON.stringify({ error: "The usage limit has been reached" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const model = new AccountRunnerModel({
      baseUrl: `http://127.0.0.1:${address.port}`,
      runnerPath: "chatgpt",
      runnerToken: "local-token",
      modelId: "gpt-5.5",
    });
    await assert.rejects(
      () => model.complete({ sessionId: "s", messages: [], tools: [] }),
      (error: unknown) =>
        error instanceof ProviderTransportError &&
        error.status === 429 &&
        error.retryAfterMs === 60_000
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI-compatible transport preserves native tool conversations and usage", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://gateway.example/v1/",
    apiKey: "secret",
    modelId: "coding-model",
    fetch: async (input, init) => {
      captured = { url: String(input), init };
      return Response.json({
        id: "req_openai",
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: "I will inspect it.",
            tool_calls: [{
              id: "call_2",
              type: "function",
              function: { name: "fs_read", arguments: '{"path":"src/a.ts"}' },
            }],
          },
        }],
        usage: { prompt_tokens: 0, completion_tokens: 7 },
      });
    },
  });
  const turn = await model.complete({
    sessionId: "session_openai",
    messages: [
      { id: "s", role: "system", content: "Use tools." },
      {
        id: "a",
        role: "assistant",
        content: [{
          type: "tool_call",
          callId: "prior_call",
          name: "fs.read",
          arguments: { path: "README.md" },
        }],
      },
      {
        id: "t",
        role: "tool",
        content: {
          callId: "prior_call",
          toolName: "fs.read",
          isError: false,
          content: [{ type: "text", text: "contents" }],
        },
      },
    ],
    tools: [{
      name: "fs.read",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      readOnly: true,
      effect: "none",
    }],
  });
  assert.equal(captured?.url, "https://gateway.example/v1/chat/completions");
  assert.equal(new Headers(captured?.init?.headers).get("authorization"), "Bearer secret");
  const body = JSON.parse(String(captured?.init?.body)) as {
    messages: Array<{ role: string; tool_call_id?: string; tool_calls?: unknown[] }>;
    tools: Array<{ function: { name: string } }>;
  };
  assert.equal(body.messages.some((message) => message.role === "tool" && message.tool_call_id === "prior_call"), true);
  assert.equal(body.messages.some((message) => message.role === "assistant" && message.tool_calls?.length === 1), true);
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].function.name, "fs_read");
  assert.equal(turn.providerRequestId, "req_openai");
  assert.deepEqual(turn.usage, {
    inputTokens: 0,
    inputTokenSource: "reported",
    outputTokens: 7,
  });
  assert.deepEqual(turn.blocks.at(-1), {
    type: "tool_call",
    callId: "call_2",
    name: "fs.read",
    arguments: { path: "src/a.ts" },
  });
});

test("OpenAI Responses transport preserves function-call history for Codex models", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://api.openai.example/v1",
    apiKey: "secret",
    modelId: "gpt-codex",
    protocol: "responses",
    promptCaching: true,
    fetch: async (input, init) => {
      captured = { url: String(input), init };
      return Response.json({
        id: "resp_1",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "Done." }] },
          {
            type: "function_call",
            call_id: "call_responses",
            name: "fs_read",
            arguments: '{"path":"tsconfig.json"}',
          },
        ],
        usage: {
          input_tokens: 51,
          input_tokens_details: { cached_tokens: 40 },
          output_tokens: 13,
        },
      });
    },
  });
  const turn = await model.complete({
    sessionId: "responses_session",
    messages: [
      { id: "s", role: "system", content: "Use tools." },
      {
        id: "a",
        role: "assistant",
        content: [{
          type: "tool_call",
          callId: "prior_responses",
          name: "fs.read",
          arguments: { path: "package.json" },
        }],
      },
      {
        id: "t",
        role: "tool",
        content: {
          callId: "prior_responses",
          toolName: "fs.read",
          isError: false,
          content: [{ type: "text", text: "{}" }],
        },
      },
    ],
    tools: [{
      name: "fs.read",
      description: "Read",
      inputSchema: { type: "object" },
      readOnly: true,
      effect: "none",
    }],
  });
  assert.equal(captured?.url, "https://api.openai.example/v1/responses");
  const body = JSON.parse(String(captured?.init?.body)) as {
    input: Array<{ type?: string; call_id?: string; name?: string }>;
    tools: Array<{ name: string }>;
    prompt_cache_key: string;
    prompt_cache_retention: string;
  };
  assert.equal(body.input.some((item) => item.type === "function_call" && item.name === "fs_read"), true);
  assert.equal(body.input.some((item) => item.type === "function_call_output" && item.call_id === "prior_responses"), true);
  assert.equal(body.tools[0].name, "fs_read");
  assert.equal(body.prompt_cache_key, "responses_session");
  assert.equal(body.prompt_cache_retention, "24h");
  assert.equal(turn.providerRequestId, "resp_1");
  assert.deepEqual(turn.usage, {
    inputTokens: 51,
    inputTokenSource: "reported",
    cachedInputTokens: 40,
    outputTokens: 13,
  });
  assert.deepEqual(turn.blocks.at(-1), {
    type: "tool_call",
    callId: "call_responses",
    name: "fs.read",
    arguments: { path: "tsconfig.json" },
  });
});

test("Anthropic transport maps system context, tool results, tool use, and usage", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const model = new AnthropicModel({
    baseUrl: "https://anthropic.example",
    apiKey: "anthropic-secret",
    modelId: "claude-code",
    fetch: async (input, init) => {
      captured = { url: String(input), init };
      return Response.json({
        id: "req_anthropic",
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "call_3", name: "shell_run", input: { command: "npm test" } },
        ],
        usage: {
          input_tokens: 31,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 10,
          output_tokens: 9,
        },
      });
    },
  });
  const turn = await model.complete({
    sessionId: "session_anthropic",
    messages: [
      { id: "s", role: "system", content: "Architect instructions." },
      { id: "u", role: "user", content: "Verify it." },
      {
        id: "t",
        role: "tool",
        content: {
          callId: "prior",
          toolName: "shell.run",
          isError: true,
          error: { code: "exit_1", message: "failed" },
          content: [{ type: "text", text: "test failed" }],
        },
      },
    ],
    tools: [{
      name: "shell.run",
      description: "Run a command",
      inputSchema: { type: "object" },
      readOnly: false,
      effect: "workspace",
    }],
  });
  assert.equal(captured?.url, "https://anthropic.example/v1/messages");
  const headers = new Headers(captured?.init?.headers);
  assert.equal(headers.get("x-api-key"), "anthropic-secret");
  const body = JSON.parse(String(captured?.init?.body)) as {
    system: string;
    cache_control: { type: string };
    messages: Array<{ role: string; content: string | Array<{ type: string; tool_use_id?: string }> }>;
    tools: Array<{ name: string }>;
  };
  assert.equal(body.system, "Architect instructions.");
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.equal(body.messages.some((message) =>
    Array.isArray(message.content) &&
    message.content.some((part) => part.type === "tool_result" && part.tool_use_id === "prior")
  ), true);
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].name, "shell_run");
  assert.equal(turn.providerRequestId, "req_anthropic");
  assert.equal(turn.stopReason, "tool_calls");
  assert.deepEqual(turn.blocks.at(-1), {
    type: "tool_call",
    callId: "call_3",
    name: "shell.run",
    arguments: { command: "npm test" },
  });
  assert.deepEqual(turn.usage, {
    inputTokens: 61,
    inputTokenSource: "reported",
    cachedInputTokens: 20,
    cacheWriteInputTokens: 10,
    outputTokens: 9,
  });
});

test("Google transport maps function declarations, function responses, calls, and usage", async () => {
  let captured: { url: string; init?: RequestInit } | undefined;
  const model = new GoogleModel({
    baseUrl: "https://generativelanguage.example/v1beta",
    apiKey: "google-secret",
    modelId: "gemini-code",
    fetch: async (input, init) => {
      captured = { url: String(input), init };
      return Response.json({
        responseId: "req_google",
        candidates: [{
          finishReason: "STOP",
          content: { role: "model", parts: [
            { text: "Inspecting." },
            { functionCall: { name: "fs_read", args: { path: "package.json" }, id: "call_4" }, thoughtSignature: "sig_4" },
          ] },
        }],
        usageMetadata: { promptTokenCount: 41, candidatesTokenCount: 11, thoughtsTokenCount: 30, cachedContentTokenCount: 20 },
      });
    },
  });
  const turn = await model.complete({
    sessionId: "session_google",
    messages: [
      { id: "s", role: "system", content: "Use the repository." },
      {
        id: "a",
        role: "assistant",
        content: [
          { type: "tool_call", callId: "prior_google", name: "fs.read", arguments: {}, thoughtSignature: "sig_prior" },
          { type: "tool_call", callId: "legacy_google", name: "fs.read", arguments: {} },
        ],
      },
      {
        id: "t",
        role: "tool",
        content: {
          callId: "prior_google",
          toolName: "fs.read",
          isError: false,
          content: [{ type: "json", value: { ok: true } }],
        },
      },
    ],
    tools: [{
      name: "fs.read",
      description: "Read a file",
      inputSchema: { type: "object", additionalProperties: false, properties: { path: { type: "string" } } },
      readOnly: true,
      effect: "none",
    }],
  });
  assert.equal(captured?.url, "https://generativelanguage.example/v1beta/models/gemini-code:generateContent?key=google-secret");
  const body = JSON.parse(String(captured?.init?.body)) as {
    systemInstruction: { parts: Array<{ text: string }> };
    contents: Array<{ parts: Array<{ functionResponse?: unknown; functionCall?: unknown; thoughtSignature?: string }> }>;
    tools: Array<{ functionDeclarations: Array<{ name: string; parameters?: unknown; parametersJsonSchema?: unknown }> }>;
  };
  assert.equal(body.tools[0].functionDeclarations[0].parameters, undefined, "OpenAPI-subset parameters reject additionalProperties");
  assert.deepEqual(body.tools[0].functionDeclarations[0].parametersJsonSchema, {
    type: "object", additionalProperties: false, properties: { path: { type: "string" } },
  });
  assert.deepEqual(
    body.contents.flatMap((content) => content.parts.filter((part) => part.functionCall).map((part) => part.thoughtSignature)),
    ["sig_prior", "skip_thought_signature_validator"]
  );
  assert.equal(body.systemInstruction.parts[0].text, "Use the repository.");
  assert.equal(body.contents.some((content) => content.parts.some((part) => part.functionResponse)), true);
  assert.equal(body.tools[0].functionDeclarations.length, 1);
  assert.equal(body.tools[0].functionDeclarations[0].name, "fs_read");
  assert.equal(turn.providerRequestId, "req_google");
  assert.equal(turn.stopReason, "tool_calls", "a function call controls the stop reason even if Gemini says STOP");
  assert.deepEqual(turn.blocks.at(-1), {
    type: "tool_call",
    callId: "call_4",
    name: "fs.read",
    arguments: { path: "package.json" },
    thoughtSignature: "sig_4",
  });
  assert.deepEqual(turn.usage, {
    inputTokens: 41,
    inputTokenSource: "reported",
    cachedInputTokens: 20,
    outputTokens: 41,
  }, "thinking tokens are billed output; cache hits are reported");
});

test("Google transport merges parallel tool results and adjacent same-role turns for strict alternation", async () => {
  let capturedBody: string | undefined;
  const model = new GoogleModel({
    baseUrl: "https://generativelanguage.example/v1beta",
    apiKey: "google-secret",
    modelId: "gemini-code",
    fetch: async (_input, init) => {
      capturedBody = String(init?.body);
      return Response.json({
        responseId: "req_google_merged",
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      });
    },
  });
  await model.complete({
    sessionId: "session_google_merged",
    messages: [
      { id: "s1", role: "system", content: "System." },
      { id: "u1", role: "user", content: "Start task." },
      { id: "a_reason", role: "assistant", content: [{ type: "reasoning", text: "Thinking only." }] },
      {
        id: "a1",
        role: "assistant",
        content: [
          { type: "tool_call", callId: "c1", name: "fs.read", arguments: { path: "a.ts" } },
          { type: "tool_call", callId: "c2", name: "fs.read", arguments: { path: "b.ts" } },
        ],
      },
      {
        id: "t1",
        role: "tool",
        content: { callId: "c1", toolName: "fs.read", isError: false, content: [{ type: "text", text: "A" }] },
      },
      {
        id: "t2",
        role: "tool",
        content: { callId: "c2", toolName: "fs.read", isError: false, content: [{ type: "text", text: "B" }] },
      },
      { id: "u2", role: "user", content: "Resume checkpoint." },
      { id: "u3", role: "user", content: "Additional guidance." },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "Continuing." }] },
      { id: "s_mid", role: "system", content: "Mid-session reminder." },
      {
        id: "a3",
        role: "assistant",
        content: [{ type: "tool_call", callId: "c3", name: "fs.read", arguments: { path: "c.ts" } }],
      },
      {
        id: "t3",
        role: "tool",
        content: { callId: "c3", toolName: "fs.read", isError: false, content: [{ type: "text", text: "C" }] },
      },
    ],
    tools: [{
      name: "fs.read",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      readOnly: true,
      effect: "none",
    }],
  });

  const body = JSON.parse(capturedBody ?? "{}") as {
    systemInstruction: { parts: Array<{ text: string }> };
    contents: Array<{ role: string; parts: Array<{ text?: string; functionCall?: { id: string }; functionResponse?: { id: string } }> }>;
  };
  assert.equal(body.systemInstruction.parts[0].text, "System.\n\nMid-session reminder.");
  assert.deepEqual(body.contents.map((c) => c.role), ["user", "model", "user", "model", "user"]);
  assert.equal(body.contents[0].parts[0].text, "Start task.");
  assert.deepEqual(body.contents[1].parts.map((p) => p.functionCall?.id), ["c1", "c2"]);
  assert.deepEqual(
    body.contents[2].parts.map((p) => p.functionResponse?.id ?? p.text),
    ["c1", "c2", "Resume checkpoint.", "Additional guidance."],
  );
  assert.equal(body.contents[3].parts[0].text, "Continuing.");
  assert.equal(body.contents[3].parts[1].functionCall?.id, "c3");
  assert.equal(body.contents[4].parts[0].functionResponse?.id, "c3");
});

test("native HTTP provider failures preserve routing metadata without leaking secrets", async () => {
  const model = new OpenAICompatibleModel({
    baseUrl: "https://gateway.example/v1",
    apiKey: "do-not-leak",
    modelId: "coding-model",
    fetch: async () => new Response(JSON.stringify({
      error: { message: "rate limited", code: "rate_limit_exceeded" },
    }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "12" },
    }),
  });
  await assert.rejects(
    () => model.complete({ sessionId: "s", messages: [], tools: [] }),
    (error: unknown) =>
      error instanceof ProviderTransportError &&
      error.status === 429 &&
      error.code === "rate_limit_exceeded" &&
      error.retryAfterMs === 12_000 &&
      !error.message.includes("do-not-leak")
  );
});

test("native Build factory instantiates every provider-neutral transport", () => {
  const common = {
    runtimeId: "provider:model",
    providerId: "provider",
    modelId: "model",
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
  };
  assert.ok(createProviderModel({
    ...common,
    transport: "account-runner",
    baseUrl: "http://127.0.0.1:1455",
  }) instanceof AccountRunnerModel);
  assert.ok(createProviderModel({
    ...common,
    transport: "openai-compatible",
    baseUrl: "https://gateway.example/v1",
  }) instanceof OpenAICompatibleModel);
  assert.ok(createProviderModel({
    ...common,
    transport: "anthropic",
  }) instanceof AnthropicModel);
  assert.ok(createProviderModel({
    ...common,
    transport: "google",
  }) instanceof GoogleModel);
});

test("AccountRunnerModel dynamically resolves a refreshed Account Runner baseUrl and token", async () => {
  let active = { baseUrl: "http://127.0.0.1:41001", runnerToken: "token-old" };
  const calls: Array<{ url: string; token: string | null }> = [];
  const model = new AccountRunnerModel({
    baseUrl: active.baseUrl,
    runnerPath: "chatgpt",
    runnerToken: active.runnerToken,
    modelId: "gpt-6.2-sol",
    resolveConnection: () => active,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), token: headers.get("x-runner-token") });
      return Response.json({ content: "ok" });
    },
  });
  await model.complete({ sessionId: "s1", messages: [], tools: [] });
  active = { baseUrl: "http://127.0.0.1:52289", runnerToken: "token-new" };
  await model.complete({ sessionId: "s2", messages: [], tools: [] });
  assert.deepEqual(calls, [
    { url: "http://127.0.0.1:41001/providers/chatgpt/chat", token: "token-old" },
    { url: "http://127.0.0.1:52289/providers/chatgpt/chat", token: "token-new" },
  ]);
});

test("factory-created direct transports preserve canonical reasoning effort in provider-native bodies", async () => {
  const originalFetch = globalThis.fetch;
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    captured.push({
      url,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    if (url.includes(":generateContent")) {
      return Response.json({ candidates: [] });
    }
    if (url.endsWith("/v1/messages")) {
      return Response.json({ content: [] });
    }
    if (url.endsWith("/responses")) {
      return Response.json({ output: [] });
    }
    return Response.json({ choices: [{ message: {} }] });
  };

  const complete = async (
    config: Parameters<typeof createProviderModel>[0]
  ): Promise<{ url: string; body: Record<string, unknown> }> => {
    captured.length = 0;
    await createProviderModel(config).complete({
      sessionId: `reasoning-${config.runtimeId}`,
      messages: [],
      tools: [],
    });
    assert.equal(captured.length, 1);
    return captured[0];
  };
  const common = {
    secret: "secret",
    capabilities: ["*"],
    priority: 1,
  };

  try {
    const openAiResponses = await complete({
      ...common,
      runtimeId: "openai:gpt-5.6",
      providerId: "openai",
      modelId: "gpt-5.6",
      transport: "openai-compatible",
      baseUrl: "https://openai.example/v1",
      protocol: "responses",
      reasoningEffort: "max",
    });
    assert.equal(openAiResponses.url, "https://openai.example/v1/responses");
    assert.deepEqual(openAiResponses.body.reasoning, { effort: "max" });

    const openAiCeiling = await complete({
      ...common,
      runtimeId: "openai:gpt-5.5",
      providerId: "openai",
      modelId: "gpt-5.5",
      transport: "openai-compatible",
      baseUrl: "https://openai.example/v1",
      reasoningEffort: "max",
    });
    // OpenAI's profile selects Responses (its apply_patch and shell are documented there), so the
    // clamped effort travels as reasoning.effort.
    assert.equal(openAiCeiling.url, "https://openai.example/v1/responses");
    assert.deepEqual(openAiCeiling.body.reasoning, { effort: "xhigh" });

    const openRouterKimi = await complete({
      ...common,
      runtimeId: "openrouter:moonshotai/kimi-k3",
      providerId: "openrouter",
      modelId: "moonshotai/kimi-k3",
      transport: "openai-compatible",
      baseUrl: "https://openrouter.example/api/v1",
      reasoningEffort: "low",
    });
    // OpenRouter's profile also selects Responses (openrouter:apply_patch is Responses only).
    assert.deepEqual(openRouterKimi.body.reasoning, { effort: "max" });

    const xai = await complete({
      ...common,
      runtimeId: "xai:grok-4",
      providerId: "xai",
      modelId: "grok-4",
      transport: "openai-compatible",
      baseUrl: "https://xai.example/v1",
      reasoningEffort: "xhigh",
    });
    assert.equal(xai.url, "https://xai.example/v1/responses");
    assert.deepEqual(xai.body.reasoning, { effort: "high" });

    const xaiUnsupported = await complete({
      ...common,
      runtimeId: "xai:grok-non-reasoning",
      providerId: "xai",
      modelId: "grok-non-reasoning",
      transport: "openai-compatible",
      baseUrl: "https://xai.example/v1",
      reasoningEffort: "high",
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(xaiUnsupported.body, "reasoning"),
      false
    );

    const anthropicCeiling = await complete({
      ...common,
      runtimeId: "anthropic:claude-opus-4-5",
      providerId: "anthropic",
      modelId: "claude-opus-4-5",
      transport: "anthropic",
      reasoningEffort: "xhigh",
    });
    assert.deepEqual(anthropicCeiling.body.output_config, { effort: "high" });
    assert.equal(
      (anthropicCeiling.body.thinking as { type?: string } | undefined)?.type,
      "enabled"
    );

    const foundry = await complete({
      ...common,
      runtimeId: "foundry:claude-opus-5",
      providerId: "foundry",
      modelId: "claude-opus-5",
      transport: "anthropic",
      baseUrl: "https://foundry.example",
      reasoningEffort: "max",
    });
    assert.deepEqual(foundry.body.output_config, { effort: "max" });
    assert.deepEqual(foundry.body.thinking, { type: "adaptive" });

    const anthropicUnsupported = await complete({
      ...common,
      runtimeId: "anthropic:claude-haiku-4-5",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      transport: "anthropic",
      reasoningEffort: "high",
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        anthropicUnsupported.body,
        "output_config"
      ),
      false
    );

    const googleCeiling = await complete({
      ...common,
      runtimeId: "google:gemini-3.6-flash",
      providerId: "google",
      modelId: "gemini-3.6-flash",
      transport: "google",
      reasoningEffort: "xhigh",
    });
    assert.deepEqual(googleCeiling.body.generationConfig, {
      thinkingConfig: { thinkingLevel: "HIGH" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function toolResult(callId: string, hash: string): ToolResult {
  return {
    callId,
    toolName: "browser.screenshot",
    content: [
      {
        type: "artifact",
        hash,
        mediaType: "image/png",
        label: `${callId} screenshot`,
      },
    ],
    isError: false,
  };
}


test("OpenRouter Responses transport falls back to Chat Completions on protocol incompatibility", async () => {
  const urls: string[] = [];
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "vendor/model",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/responses")) {
        return Response.json(
          { error: { message: "Responses API is not supported for this route." } },
          { status: 404 }
        );
      }
      return Response.json({
        id: "fallback_chat",
        choices: [{
          finish_reason: "stop",
          message: { content: "Fallback worked." },
        }],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
      });
    },
  });

  const turn = await model.complete({
    sessionId: "openrouter_fallback",
    messages: [{ id: "u", role: "user", content: "Hello" }],
    tools: [],
  });

  assert.deepEqual(urls, [
    "https://openrouter.example/api/v1/responses",
    "https://openrouter.example/api/v1/chat/completions",
  ]);
  assert.deepEqual(turn.blocks, [{ type: "text", text: "Fallback worked." }]);
  assert.equal(turn.providerRequestId, "fallback_chat");
});

test("OpenRouter Responses transport does not fall back on throttling", async () => {
  const urls: string[] = [];
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "vendor/model",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (input) => {
      urls.push(String(input));
      return Response.json(
        { error: { message: "Rate limited" } },
        { status: 429, headers: { "retry-after": "2" } }
      );
    },
  });

  await assert.rejects(
    () => model.complete({
      sessionId: "openrouter_no_fallback",
      messages: [{ id: "u", role: "user", content: "Hello" }],
      tools: [],
    }),
    (error: unknown) =>
      error instanceof ProviderTransportError &&
      error.status === 429 &&
      error.retryAfterMs === 2_000
  );
  assert.deepEqual(urls, ["https://openrouter.example/api/v1/responses"]);
});


test("OpenRouter Responses transport sends the runner session id for sticky routing", async () => {
  let body: { session_id?: string; cache_control?: { type?: string } } | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "openai/gpt-5.6",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as { session_id?: string; cache_control?: { type?: string } };
      return Response.json({
        id: "openrouter_responses",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }],
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    },
  });

  await model.complete({
    sessionId: "runner-session-123",
    messages: [{ id: "u", role: "user", content: "Hello" }],
    tools: [],
  });

  assert.equal(body?.session_id, "runner-session-123");
  assert.deepEqual(body?.cache_control, { type: "ephemeral" });
});


test("OpenRouter Chat compatibility transport preserves sticky routing and cache hints", async () => {
  let body: {
    session_id?: string;
    cache_control?: { type?: string };
  } | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "vendor/legacy-model",
    providerId: "openrouter",
    protocol: "chat-completions",
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as typeof body;
      return Response.json({
        id: "openrouter_chat",
        choices: [{ finish_reason: "stop", message: { content: "Done." } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      });
    },
  });

  await model.complete({
    sessionId: "runner-chat-session-123",
    messages: [{ id: "u", role: "user", content: "Hello" }],
    tools: [],
  });

  assert.equal(body?.session_id, "runner-chat-session-123");
  assert.deepEqual(body?.cache_control, { type: "ephemeral" });
});


test("OpenRouter Runner preserves strict tool schemas and required tool choice", async () => {
  let body: Record<string, unknown> | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "xiaomi/mimo-v2.6-pro",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        id: "strict_tools",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }],
      });
    },
  });

  await model.complete({
    sessionId: "strict-session",
    messages: [{ id: "u", role: "user", content: "Use the tool." }],
    tools: [{
      name: "read",
      description: "Read a file",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      effect: "none",
      strict: true,
      deferLoading: false,
    }],
    toolChoice: "required",
  });

  const tools = body?.tools as Array<Record<string, unknown>> | undefined;
  assert.equal(tools?.[0]?.strict, true);
  assert.equal(body?.tool_choice, "required");
});


test("OpenRouter Runner enables Tool Search for large deferred tool catalogs", async () => {
  let body: Record<string, unknown> | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "xiaomi/mimo-v2.6-pro",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ id: "tool_search", status: "completed", output: [] });
    },
  });

  await model.complete({
    sessionId: "tool-search-session",
    messages: [{ id: "u", role: "user", content: "Do the task." }],
    hostedTools: [{ type: "tool_search" }],
    tools: Array.from({ length: 18 }, (_, index) => ({
      name: index === 0 ? "read" : `tool_${index}`,
      description: `Tool ${index}`,
      inputSchema: { type: "object", properties: {} },
      readOnly: index === 0,
      effect: "none" as const,
      ...(index === 0 ? { deferLoading: false } : {}),
    })),
  });

  const tools = body?.tools as Array<Record<string, unknown>> | undefined;
  assert.equal(
    tools?.filter((tool) => tool.type === "openrouter:tool_search").length,
    1,
    "Tool Search should be emitted once even when explicitly requested and auto-enabled"
  );
  assert.equal(tools?.find((tool) => tool.name === "read")?.defer_loading, undefined);
  assert.equal(tools?.find((tool) => tool.name === "tool_1")?.defer_loading, true);
});


test("OpenRouter Runner suppresses local tools when discovery marks tools unsupported", async () => {
  let body: Record<string, unknown> | undefined;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "vendor/no-tools",
    providerId: "openrouter",
    protocol: "responses",
    supportsTools: false,
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ id: "no-tools", status: "completed", output: [] });
    },
  });
  await model.complete({
    sessionId: "no-tools-session",
    messages: [{ id: "u", role: "user", content: "Hello" }],
    tools: [{
      name: "read",
      description: "Read",
      inputSchema: { type: "object", properties: {} },
      readOnly: true,
      effect: "none",
    }],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(body ?? {}, "tools"), false);
});


test("OpenRouter Runner maps apply_patch calls and results on Responses", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  let call = 0;
  const model = new OpenAICompatibleModel({
    baseUrl: "https://openrouter.example/api/v1",
    apiKey: "openrouter-secret",
    modelId: "xiaomi/mimo-v2.6-pro",
    providerId: "openrouter",
    protocol: "responses",
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      call += 1;
      if (call === 1) {
        return Response.json({
          id: "patch_call",
          status: "completed",
          output: [{
            type: "apply_patch_call",
            id: "ap_1",
            call_id: "patch_1",
            status: "completed",
            operation: { type: "update_file", path: "README.md", diff: "@@" },
          }],
        });
      }
      return Response.json({ id: "patch_done", status: "completed", output: [] });
    },
  });

  const first = await model.complete({
    sessionId: "patch-session",
    messages: [{ id: "u", role: "user", content: "Patch README." }],
    tools: [],
    hostedTools: [{ type: "apply_patch" }],
  });
  const patch = first.blocks.find((block) => block.type === "tool_call");
  assert.equal(patch?.type === "tool_call" ? patch.name : undefined, "openrouter.apply_patch");

  await model.complete({
    sessionId: "patch-session",
    messages: [
      { id: "u", role: "user", content: "Patch README." },
      { id: "a", role: "assistant", content: first.blocks },
      {
        id: "t",
        role: "tool",
        content: {
          callId: "patch_1",
          toolName: "openrouter.apply_patch",
          content: [{ type: "text", text: "Done" }],
          isError: false,
        },
      },
    ],
    tools: [],
  });
  const secondInput = bodies[1]?.input as Array<Record<string, unknown>> | undefined;
  const replayedPatchCall = secondInput?.find((item) => item.type === "apply_patch_call");
  assert.equal(replayedPatchCall?.call_id, "patch_1");
  assert.equal(replayedPatchCall?.status, "completed");
  assert.deepEqual(replayedPatchCall?.operation, {
    type: "update_file",
    path: "README.md",
    diff: "@@",
  });
  const patchOutput = secondInput?.find((item) => item.type === "apply_patch_call_output");
  assert.equal(patchOutput?.status, "completed");
  assert.equal(patchOutput?.output, "Done");
});


test("native Build factory forwards discovered tool support into OpenRouter transport", async () => {
  const originalFetch = globalThis.fetch;
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "factory-no-tools", status: "completed", output: [] });
  };
  try {
    const model = createProviderModel({
      runtimeId: "openrouter:vendor/no-tools",
      providerId: "openrouter",
      modelId: "vendor/no-tools",
      transport: "openai-compatible",
      baseUrl: "https://openrouter.example/api/v1",
      secret: "secret",
      capabilities: ["*"],
      supportsTools: false,
      priority: 1,
      protocol: "responses",
    });
    await model.complete({
      sessionId: "factory-no-tools",
      messages: [{ id: "u", role: "user", content: "Hello" }],
      tools: [{
        name: "read",
        description: "Read",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
        effect: "none",
      }],
    });
    assert.equal(Object.prototype.hasOwnProperty.call(body ?? {}, "tools"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("native Build factory forwards configured OpenRouter hosted tools", async () => {
  const originalFetch = globalThis.fetch;
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "factory-hosted", status: "completed", output: [] });
  };
  try {
    const model = createProviderModel({
      runtimeId: "openrouter:xiaomi/mimo-v2.6-pro",
      providerId: "openrouter",
      modelId: "xiaomi/mimo-v2.6-pro",
      transport: "openai-compatible",
      baseUrl: "https://openrouter.example/api/v1",
      secret: "secret",
      capabilities: ["*"],
      supportsTools: true,
      hostedTools: [
        { type: "web_fetch" },
        { type: "shell", parameters: { engine: "openrouter" } },
      ],
      priority: 1,
      protocol: "responses",
    });
    await model.complete({
      sessionId: "factory-hosted",
      messages: [{ id: "u", role: "user", content: "Research and inspect." }],
      tools: [],
    });
    const tools = body?.tools as Array<Record<string, unknown>> | undefined;
    assert.equal(tools?.some((tool) => tool.type === "openrouter:web_fetch"), true);
    assert.equal(tools?.some((tool) => tool.type === "openrouter:shell"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DeepSeek reasoning is kept and sent back as reasoning_content; other providers never receive it", async () => {
  // DeepSeek's thinking-mode docs: with tools, reasoning_content must be passed back on later requests.
  const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
  const model = (providerId: string) => new OpenAICompatibleModel({
    baseUrl: "https://api.deepseek.example", apiKey: "secret", modelId: "deepseek-flash", providerId,
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: {
        content: "", reasoning_content: "The store needs a 0600 mode check first.",
        tool_calls: [{ id: "call_1", function: { name: "fs_read", arguments: "{\"path\":\"a.ts\"}" } }],
      } }] });
    },
  });
  const base = { sessionId: "s", tools: [], messages: [{ id: "u", role: "user" as const, content: "go" }] };
  const turn = await model("deepseek").complete(base as never);
  assert.deepEqual(turn.blocks[0], { type: "reasoning", text: "The store needs a 0600 mode check first." });
  const history = { ...base, messages: [...base.messages, { id: "a", role: "assistant" as const, content: turn.blocks }] };
  await model("deepseek").complete(history as never);
  assert.equal(bodies.at(-1)!.messages[1]!.reasoning_content, "The store needs a 0600 mode check first.");
  await model("openai").complete(history as never);
  assert.equal(Object.hasOwn(bodies.at(-1)!.messages[1]!, "reasoning_content"), false, "only providers whose docs ask for it");
});

test("OpenAI prompt_cache_key stays within 64 characters for long session IDs and preserves primary /responses errors on fallback failure", async () => {
  const longSessionId = "delivery:native-39b8c502-f8ce-4dca-b86b-8fd35e34072b:fa19efaaffcd10975c31f563";
  assert.ok(longSessionId.length > 64);
  const seenKeys: string[] = [];
  const okModel = new OpenAICompatibleModel({
    baseUrl: "https://api.openai.example/v1",
    apiKey: "secret",
    modelId: "gpt-6.2-sol",
    providerId: "openai",
    protocol: "responses",
    promptCaching: true,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { prompt_cache_key?: string };
      seenKeys.push(String(body.prompt_cache_key ?? ""));
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    },
  });
  await okModel.complete({ sessionId: longSessionId, tools: [], messages: [{ id: "u1", role: "user", content: "hi" }] });
  await okModel.complete({ sessionId: longSessionId, tools: [], messages: [{ id: "u2", role: "user", content: "hi" }] });
  await okModel.complete({ sessionId: "short-session", tools: [], messages: [{ id: "u3", role: "user", content: "hi" }] });
  assert.equal(seenKeys[0]!.length, 64);
  assert.equal(seenKeys[0], seenKeys[1], "hashed prompt_cache_key must stay stable across turns of the same session");
  assert.equal(seenKeys[2], "short-session", "short session IDs remain unchanged");

  const failingModel = new OpenAICompatibleModel({
    baseUrl: "https://api.openai.example/v1",
    apiKey: "secret",
    modelId: "gpt-6.2-sol",
    providerId: "openai",
    protocol: "responses",
    promptCaching: true,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/responses")) {
        return new Response(JSON.stringify({ error: { message: "primary responses rejection" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ error: { message: "fallback chat rejection" } }), { status: 400 });
    },
  });
  await assert.rejects(
    () => failingModel.complete({ sessionId: longSessionId, tools: [], messages: [{ id: "u1", role: "user", content: "hi" }] }),
    /fallback chat rejection.*primary \/responses error:.*primary responses rejection/i,
  );
});
