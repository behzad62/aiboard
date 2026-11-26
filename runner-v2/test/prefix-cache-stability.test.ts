import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "../src/agent-contracts.js";
import { compactAgentMessages, compactMessagesToSummary } from "../src/agent-loop.js";
import { ANTHROPIC_SYSTEM_CACHE_MIN_BYTES, AnthropicModel } from "../src/anthropic-model.js";

function countCacheControls(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + countCacheControls(item), 0);
  }
  const record = value as Record<string, unknown>;
  let count = "cache_control" in record && record.cache_control !== undefined ? 1 : 0;
  for (const [key, nested] of Object.entries(record)) {
    if (key === "cache_control") continue;
    count += countCacheControls(nested);
  }
  return count;
}

test("mid-session reminders keep earlier prefix bytes identical in compactAgentMessages", () => {
  const before: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable worker policy" },
    { id: "context:v1", role: "user", content: "Initial task context" },
    { id: "a1", role: "assistant", content: [{ type: "text", text: "Inspecting files." }] },
    { id: "progress-reminder:4", role: "user", content: "First progress reminder" },
    { id: "a2", role: "assistant", content: [{ type: "text", text: "Editing code." }] },
    { id: "duplicate-read-reminder:6", role: "user", content: "First duplicate read reminder" },
    { id: "a3", role: "assistant", content: [{ type: "text", text: "Continuing work." }] },
    { id: "worker-resume:task-1:10", role: "user", content: "First worker resume" },
    { id: "a4", role: "assistant", content: [{ type: "text", text: "Running tests." }] },
  ];

  const beforeCompacted = compactAgentMessages(before);
  const beforeJson = JSON.stringify(beforeCompacted);

  const after: AgentMessage[] = [
    ...before,
    { id: "progress-reminder:12", role: "user", content: "Second progress reminder" },
    { id: "a5", role: "assistant", content: [{ type: "text", text: "Fixing failure." }] },
    { id: "duplicate-read-reminder:14", role: "user", content: "Second duplicate read reminder" },
    { id: "a6", role: "assistant", content: [{ type: "text", text: "Re-running tests." }] },
    { id: "worker-resume:task-1:20", role: "user", content: "Second worker resume" },
  ];

  const afterCompacted = compactAgentMessages(after);

  assert.equal(
    JSON.stringify(afterCompacted.slice(0, beforeCompacted.length)),
    beforeJson,
    "appending later mid-session reminders must not mutate earlier prefix bytes",
  );
  assert.deepEqual(
    afterCompacted.map((message) => message.id),
    after.map((message) => message.id),
    "both earlier and later progress, duplicate-read, and worker-resume reminders stay in place",
  );
});

test("superseded context packs are still deduplicated while phase compaction cleans up mid-session reminders", () => {
  const messages: AgentMessage[] = [
    { id: "system", role: "system", content: "Stable policy" },
    { id: "context:old", role: "user", content: "Old context pack" },
    { id: "progress-reminder:4", role: "user", content: "Progress reminder" },
    { id: "a1", role: "assistant", content: [{ type: "text", text: "x".repeat(2_048) }] },
    { id: "duplicate-read-reminder:6", role: "user", content: "Duplicate read reminder" },
    { id: "worker-resume:task-1:10", role: "user", content: "Worker resume" },
    { id: "context:new", role: "user", content: "Fresh context pack" },
  ];

  const working = compactAgentMessages(messages);
  assert.deepEqual(
    working.map((message) => message.id),
    [
      "system",
      "progress-reminder:4",
      "a1",
      "duplicate-read-reminder:6",
      "worker-resume:task-1:10",
      "context:new",
    ],
    "superseded context: is omitted while mid-session reminders remain stable",
  );

  const phaseCompacted = compactMessagesToSummary(messages, {
    markerId: "phase-compaction:next",
    header: "PHASE_SUMMARY",
    minBytesToCompact: 1_024,
  });
  assert.deepEqual(
    phaseCompacted.map((message) => message.id),
    ["system", "phase-compaction:next"],
    "phase-boundary compaction still cleans up all mid-session reminders and superseded contexts",
  );
});

test("AnthropicModel attaches an ephemeral cache breakpoint to substantial or multi-part system prompts and stays within 4 breakpoints", async () => {
  const sentBodies: Record<string, unknown>[] = [];
  const model = new AnthropicModel({
    apiKey: "test-key",
    modelId: "claude-sonnet-4-6",
    fetch: async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        id: "msg_cache_1",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 100, output_tokens: 10 },
      });
    },
  });

  // 1. Multi-part system prompt (architect-system + architect-instructions) + mid & trailing snapshots.
  await model.complete({
    sessionId: "arch-session",
    tools: [],
    messages: [
      { id: "architect-system", role: "system", content: "Architect system policy." },
      { id: "architect-instructions", role: "system", content: "Repository AGENTS.md rules." },
      { id: "phase-compaction:planning", role: "user", content: "Stable phase summary" },
      { id: "context:mid", role: "user", content: "Mid-conversation context snapshot" },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "Reviewed plan." }] },
      { id: "u2", role: "user", content: "Follow-up turn" },
      { id: "action-resume:9", role: "user", content: "Trailing resume snapshot" },
    ],
  });

  const multiPartBody = sentBodies.at(-1);
  assert.deepEqual(multiPartBody?.system, [
    {
      type: "text",
      text: "Architect system policy.\n\nRepository AGENTS.md rules.",
      cache_control: { type: "ephemeral" },
    },
  ]);
  assert.deepEqual(multiPartBody?.cache_control, { type: "ephemeral" });
  const totalBreakpoints = countCacheControls(multiPartBody);
  assert.equal(totalBreakpoints, 4, "top-level (1) + system (1) + 2 message breakpoints = max 4");
  assert.ok(totalBreakpoints <= 4, "must never exceed Anthropic's 4-breakpoint limit");

  // 2. Single large system prompt (>= ANTHROPIC_SYSTEM_CACHE_MIN_BYTES) also receives a system breakpoint.
  const largeSystem = "S".repeat(ANTHROPIC_SYSTEM_CACHE_MIN_BYTES);
  await model.complete({
    sessionId: "worker-session",
    tools: [],
    messages: [
      { id: "worker-system", role: "system", content: largeSystem },
      { id: "u1", role: "user", content: "Start work." },
    ],
  });
  const largeSystemBody = sentBodies.at(-1);
  assert.deepEqual(largeSystemBody?.system, [
    {
      type: "text",
      text: largeSystem,
      cache_control: { type: "ephemeral" },
    },
  ]);
  assert.ok(countCacheControls(largeSystemBody) <= 4);

  // 3. Empty/absent system prompt omits body.system cleanly.
  await model.complete({
    sessionId: "no-system-session",
    tools: [],
    messages: [{ id: "u1", role: "user", content: "Hello" }],
  });
  const noSystemBody = sentBodies.at(-1);
  assert.equal("system" in (noSystemBody ?? {}), false);
});

test("AnthropicModel does not waste message cache breakpoints on kept mid-session reminders", async () => {
  let sentBody: Record<string, unknown> | undefined;
  const model = new AnthropicModel({
    apiKey: "test-key",
    modelId: "claude-sonnet-4-6",
    fetch: async (_input, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        id: "msg_cache_2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 50, output_tokens: 5 },
      });
    },
  });

  await model.complete({
    sessionId: "worker-reminders",
    tools: [],
    messages: [
      { id: "worker-system", role: "system", content: "W".repeat(ANTHROPIC_SYSTEM_CACHE_MIN_BYTES) },
      { id: "u0", role: "user", content: "Initial intent" },
      { id: "progress-reminder:8", role: "user", content: "Stall reminder" },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "Making edits." }] },
      { id: "duplicate-read-reminder:10", role: "user", content: "Duplicate read reminder" },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "Running tests." }] },
      { id: "worker-resume:task-1:12", role: "user", content: "Worker continuation" },
      { id: "a3", role: "assistant", content: [{ type: "text", text: "Still working." }] },
      { id: "context:latest", role: "user", content: "Removable trailing context snapshot" },
    ],
  });

  const sentMessages = sentBody?.messages as Array<{ content: unknown }>;
  // Message[0] ("Initial intent") must NOT be marked just because progress-reminder:8 follows it.
  assert.equal(sentMessages[0]?.content, "Initial intent");
  // Message[2] ("Making edits.") must NOT be marked just because duplicate-read-reminder:10 follows it.
  assert.deepEqual(sentMessages[2]?.content, [{ type: "text", text: "Making edits." }]);
  // Message[4] ("Running tests.") must NOT be marked just because worker-resume:task-1:12 follows it.
  assert.deepEqual(sentMessages[4]?.content, [{ type: "text", text: "Running tests." }]);
  // Message[6] ("Still working.") immediately precedes the actual removable `context:latest` snapshot.
  assert.deepEqual(sentMessages[6]?.content, [
    { type: "text", text: "Still working.", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(sentMessages[7]?.content, "Removable trailing context snapshot");
  assert.equal(countCacheControls(sentBody), 3, "top-level (1) + system (1) + pre-context message (1)");
});
