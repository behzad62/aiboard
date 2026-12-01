import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CERTIFIED_RETRY_DELAYS_MS } from "../../lib/benchmark/certified/retry-policy.js";
import { ProviderTransportError } from "../src/account-runner-model.js";
import {
  RUNNER_PROVIDER_RETRY_DELAYS_MS,
  runnerProviderRetryDeadlineMs,
  completeWithProviderRetry,
} from "../src/provider-call-retry.js";
import { classifyProviderFailure } from "../src/provider-health.js";
import { BudgetExceededError } from "../src/budget-ledger.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";

test("provider call retry uses the certified midpoint schedule and caps physical calls at six", async () => {
  const sleeps: number[] = [];
  const progress: Array<{ retry: number; delayMs: number; reason: string }> = [];
  let calls = 0;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        calls += 1;
        throw new ProviderTransportError(
          `temporary failure containing secret-token-${calls}`,
          503
        );
      },
      classify: classifyProviderFailure,
      runtimeId: "runtime_1",
      providerId: "provider_1",
      modelId: "model_1",
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onRetry: (event) => progress.push(event),
    }),
    /secret-token-6/
  );

  assert.equal(calls, 6);
  assert.deepEqual(sleeps, [2_000, 5_000, 15_000, 30_000, 60_000]);
  assert.deepEqual(progress.map(({ retry, delayMs }) => ({ retry, delayMs })), [
    { retry: 1, delayMs: 2_000 },
    { retry: 2, delayMs: 5_000 },
    { retry: 3, delayMs: 15_000 },
    { retry: 4, delayMs: 30_000 },
    { retry: 5, delayMs: 60_000 },
  ]);
  assert.ok(progress.every((event) => !event.reason.includes("secret-token")));
});

test("provider call retry gives a longer Retry-After precedence over jitter", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const result = await completeWithProviderRetry({
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        throw new ProviderTransportError("slow down", 429, "rate_limit", 12_000);
      }
      return "ok";
    },
    classify: classifyProviderFailure,
    runtimeId: "runtime_1",
    providerId: "provider_1",
    modelId: "model_1",
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(result, "ok");
  assert.deepEqual(sleeps, [12_000]);
});

test("provider call retry stops admission for cancellation and deadlines", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  let cancelledCalls = 0;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        cancelledCalls += 1;
        return "unexpected";
      },
      signal: controller.signal,
      classify: classifyProviderFailure,
      runtimeId: "runtime_1",
      providerId: "provider_1",
      modelId: "model_1",
    }),
    /cancelled/
  );
  assert.equal(cancelledCalls, 0);

  let deadlineCalls = 0;
  let slept = false;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        deadlineCalls += 1;
        throw new ProviderTransportError("temporary", 503);
      },
      deadlineMs: 11_999,
      now: () => 10_000,
      classify: classifyProviderFailure,
      runtimeId: "runtime_1",
      providerId: "provider_1",
      modelId: "model_1",
      random: () => 0.5,
      sleep: async () => {
        slept = true;
      },
    }),
    /deadline/i
  );
  assert.equal(deadlineCalls, 1);
  assert.equal(slept, false);
});

test("Runner retry deadline uses the remaining active-time budget as an absolute boundary", () => {
  assert.equal(runnerProviderRetryDeadlineMs(undefined, 25, 1_000), undefined);
  assert.equal(runnerProviderRetryDeadlineMs(100, 25, 1_000), 1_075);
  assert.equal(runnerProviderRetryDeadlineMs(100, 125, 1_000), 1_000);
});

test("provider call retry never retries fatal provider classifications", async () => {
  const failures = [
    new ProviderTransportError("bad key", 401),
    new ProviderTransportError("billing required", 402),
    new ProviderTransportError("hard quota", 429, "insufficient_quota"),
    new ProviderTransportError("missing model", 404),
    new ProviderTransportError("invalid request", 400),
  ];

  for (const failure of failures) {
    let calls = 0;
    await assert.rejects(
      completeWithProviderRetry({
        complete: async () => {
          calls += 1;
          throw failure;
        },
        classify: classifyProviderFailure,
        runtimeId: "runtime_1",
        providerId: "provider_1",
        modelId: "model_1",
        sleep: async () => {
          throw new Error("fatal failures must not sleep");
        },
      }),
      failure
    );
    assert.equal(calls, 1);
  }
});

test("provider call retry fails closed for budget and untyped local failures", async () => {
  for (const failure of [
    new BudgetExceededError("run_1", "modelCalls", 2, 1),
    new Error("local accounting failed"),
  ]) {
    let calls = 0;
    let sleeps = 0;
    await assert.rejects(
      completeWithProviderRetry({
        complete: async () => {
          calls += 1;
          throw failure;
        },
        classify: classifyProviderFailure,
        sleep: async () => {
          sleeps += 1;
        },
      }),
      failure
    );
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
  }
});

test("provider call retry rejects a local error spoofing the transport error name", async () => {
  const failure = new Error("temporary timeout");
  failure.name = "ProviderTransportError";
  let calls = 0;
  let sleeps = 0;

  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        calls += 1;
        throw failure;
      },
      classify: classifyProviderFailure,
      sleep: async () => {
        sleeps += 1;
      },
    }),
    failure
  );

  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
});

test("stable logical retry identity reuses byte-equivalent durable jitter", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-retry-event-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append({
      runId: "run_1",
      type: "run.initialized",
      occurredAt: "2026-07-29T00:00:00.000Z",
      actor: { role: "runner", id: "test" },
      idempotencyKey: "run:init",
      payload: {},
    });
    const persisted: unknown[] = [];
    for (const random of [() => 0, () => 1]) {
      let calls = 0;
      await assert.rejects(
        completeWithProviderRetry({
          complete: async () => {
            calls += 1;
            throw new ProviderTransportError("temporary", 503);
          },
          classify: classifyProviderFailure,
          retryIdentity: "worker:run_1:task_1:1:turn:1",
          runtimeId: "runtime_1",
          providerId: "provider_1",
          modelId: "model_1",
          random,
          onRetry: (event) => {
            const durable = store.append({
              runId: "run_1",
              type: "provider.retry_scheduled",
              occurredAt: "2026-07-29T00:00:01.000Z",
              actor: { role: "runner", id: "test" },
              idempotencyKey: "retry:logical:1",
              payload: { ...event },
            });
            persisted.push(durable.payload);
          },
          sleep: async () => {
            throw new Error("stop after persisted retry");
          },
        }),
        /stop after persisted retry/
      );
      assert.equal(calls, 1);
    }
    assert.equal(store.readRun("run_1").filter(
      (event) => event.type === "provider.retry_scheduled"
    ).length, 1);
    assert.deepEqual(persisted[0], persisted[1]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner V2 and certified browser retry schedules remain identical", () => {
  assert.deepEqual(
    [...RUNNER_PROVIDER_RETRY_DELAYS_MS],
    [...CERTIFIED_RETRY_DELAYS_MS]
  );
});

test("an OpenAI no-credits 429 is a usage limit and is never retried", async () => {
  const { fetchProviderJson } = await import("../src/provider-model-utils.js");
  const { classifyProviderFailure } = await import("../src/provider-health.js");
  let calls = 0;
  const noCredits = async () => {
    calls += 1;
    return await fetchProviderJson(
      async () => new Response(JSON.stringify({ error: { message: "You have no credits remaining. Add credits to continue using the API.", type: "insufficient_quota", code: null } }), { status: 429 }),
      "https://api.example/v1/responses",
      { method: "POST" },
    );
  };
  const error = await noCredits().catch((caught: unknown) => caught);
  assert.equal(classifyProviderFailure(error).kind, "usage_limit");
  assert.equal(classifyProviderFailure({ status: 429, message: "You have no credits remaining." }).kind, "usage_limit");
  calls = 0;
  await assert.rejects(() => completeWithProviderRetry({
    complete: noCredits,
    classify: classifyProviderFailure,
    sleep: async () => undefined,
    random: () => 0.5,
    now: () => 0,
  }), /no credits remaining/);
  assert.equal(calls, 1, "no retries for an exhausted account");
});

test("a provider request with no response times out as a retryable transient failure", async () => {
  const { fetchProviderJson } = await import("../src/provider-model-utils.js");
  const hung: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  const error = await fetchProviderJson(hung, "https://api.example/v1/responses", { method: "POST" }, 30)
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof ProviderTransportError);
  assert.match((error as Error).message, /timed out/);
  assert.equal(classifyProviderFailure(error).kind, "transient", "a timeout is retried, unlike a caller cancel");

  const caller = new AbortController();
  const cancelled = fetchProviderJson(hung, "https://api.example/v1/responses", { method: "POST", signal: caller.signal }, 60_000)
    .catch((caught: unknown) => caught);
  caller.abort();
  const cancelError = await cancelled;
  assert.equal(cancelError instanceof ProviderTransportError, false, "a caller cancel stays a cancellation");
});

test("4xx model/endpoint-unavailable and long Retry-After fail fast for router failover instead of sleeping inline", async () => {
  const endpointUnavailable = new ProviderTransportError(
    "HTTP 400: no model endpoints available given user constraints",
    400
  );
  const classifiedEndpoint = classifyProviderFailure(endpointUnavailable);
  assert.equal(classifiedEndpoint.kind, "provider_unavailable");
  assert.equal(classifiedEndpoint.retryAfterMs, undefined);

  let endpointCalls = 0;
  let endpointSleeps = 0;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        endpointCalls += 1;
        throw endpointUnavailable;
      },
      classify: classifyProviderFailure,
      sleep: async () => {
        endpointSleeps += 1;
      },
    }),
    endpointUnavailable
  );
  assert.equal(endpointCalls, 1, "4xx model-unavailable must not retry inline");
  assert.equal(endpointSleeps, 0, "4xx model-unavailable must not sleep inline");

  const longRateLimit = new ProviderTransportError(
    "Too many requests; retry in 1 hour",
    429,
    "rate_limit",
    60 * 60 * 1_000
  );
  let rateLimitCalls = 0;
  let rateLimitSleeps = 0;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        rateLimitCalls += 1;
        throw longRateLimit;
      },
      classify: classifyProviderFailure,
      sleep: async () => {
        rateLimitSleeps += 1;
      },
    }),
    longRateLimit
  );
  assert.equal(rateLimitCalls, 1, "long Retry-After must fail fast for router cooldown/failover");
  assert.equal(rateLimitSleeps, 0, "long Retry-After must not sleep inline for an hour");
});

test("Google Gemini Tier 1 per-minute TPM 429 retries inline using its message retry delay instead of triggering a 1-hour usage_limit", async () => {
  const { readProviderSse } = await import("../src/provider-sse.js");
  const tpmMessage =
    "You exceeded your current quota, please check your plan and billing details.\n" +
    "* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, " +
    "limit: 2000000, model: gemini-4-hydrogen, description: Generate content input tokens per minute limit exceeded on Tier 1.\n" +
    "Please retry in 55.128161572s.";
  let calls = 0;
  const slept: number[] = [];
  const result = await completeWithProviderRetry({
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        const stream = readProviderSse(
          async () =>
            new Response(
              JSON.stringify([{ error: { code: 429, message: tpmMessage, status: "RESOURCE_EXHAUSTED" } }]),
              { status: 429, headers: { "content-type": "application/json" } }
            ),
          "https://generativelanguage.googleapis.com/v1beta/models/gemini:streamGenerateContent?alt=sse",
          { method: "POST" }
        );
        for await (const _chunk of stream) {
          // unreachable
        }
      }
      return "ok";
    },
    classify: classifyProviderFailure,
    sleep: async (ms) => {
      slept.push(ms);
    },
    random: () => 0.5,
    now: () => 0,
  });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(slept, [55_129]);

  // A per-minute 429 with Retry-After > 60s still classifies as rate_limit (short cooldown),
  // but fails fast out of inline retry so the router can fail over immediately.
  const overMinute = new ProviderTransportError(
    "You exceeded your current quota. Generate content input tokens per minute limit exceeded. Please retry in 75s.",
    429
  );
  const classifiedOverMinute = classifyProviderFailure(overMinute);
  assert.equal(classifiedOverMinute.kind, "rate_limit");
  assert.equal(classifiedOverMinute.retryAfterMs, 75_000);
  let overMinuteCalls = 0;
  await assert.rejects(
    completeWithProviderRetry({
      complete: async () => {
        overMinuteCalls += 1;
        throw overMinute;
      },
      classify: classifyProviderFailure,
      sleep: async () => undefined,
    }),
    overMinute
  );
  assert.equal(overMinuteCalls, 1);

  // readProviderSse preserves structured error code and Retry-After header from non-OK responses.
  const sseHeadersError = await (async () => {
    const stream = readProviderSse(
      async () =>
        new Response(
          JSON.stringify({ error: { message: "No credits left", type: "insufficient_quota" } }),
          { status: 429, headers: { "retry-after": "120" } }
        ),
      "https://api.example/v1/stream",
      { method: "POST" }
    );
    for await (const _chunk of stream) {
      // unreachable
    }
  })().catch((caught: unknown) => caught);
  assert.ok(sseHeadersError instanceof ProviderTransportError);
  assert.equal(sseHeadersError.code, "insufficient_quota");
  assert.equal(sseHeadersError.retryAfterMs, 120_000);
  assert.equal(classifyProviderFailure(sseHeadersError).kind, "usage_limit");
});
