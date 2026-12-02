import assert from "node:assert/strict";
import test from "node:test";

import type { AgentMessage, AgentModel, AgentModelRequest, ModelTurn } from "../src/agent-contracts.js";
import {
  isReadOnlyProcessCommand,
  runAgentLoop,
} from "../src/agent-loop.js";
import { ToolRegistry } from "../src/tool-registry.js";

function makeStubRuntime(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    definition: { name: "fs.read", description: "read", inputSchema: {}, readOnly: true, effect: "none" },
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
  });
  registry.register({
    definition: { name: "fs.write", description: "write", inputSchema: {}, readOnly: false, effect: "workspace" },
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
  });
  registry.register({
    definition: { name: "process.run", description: "run", inputSchema: {}, readOnly: false, effect: "external" },
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
  });
  registry.register({
    definition: { name: "submit_task", description: "submit", inputSchema: {}, readOnly: false, effect: "workspace", lifecycle: true },
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({
      content: [{ type: "text", text: "ok" }],
      isError: false,
      lifecycle: { type: "submit_task", changeSetId: "cs_ok" },
    }),
  });
  return registry;
}

test("P0-2: isReadOnlyProcessCommand catches T-DX3 read-only bypasses without misclassifying mutating commands", () => {
  // Real T-DX3 pre-edit commands that previously reset the read-only streak:
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: { script: "f=docs/plans/plan.md; sed -n '1589p;1588p' $f | fold -w 400" },
    }),
    true,
    "fold must be classified as read-only",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: { script: "grep -n foo a.ts; npm ls tsx 2>/dev/null | head -3" },
    }),
    true,
    "npm ls must be classified as read-only",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: {
        script: 'for f in runner-v2/src/a.ts runner-v2/src/b.ts; do wc -l "$f"; done',
      },
    }),
    true,
    "for loop with strictly read-only body must be classified as read-only",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: {
        script:
          'node -e \'const fs=require("fs");for(const f of process.argv.slice(1)){const b=fs.readFileSync(f,"latin1");console.log(f,b.length);}\' a.ts',
      },
    }),
    true,
    "read-only node -e inspection script must be classified as read-only",
  );

  // Genuine mutating / test commands must remain progress (false):
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: {
        script: 'for f in a.ts b.ts; do sed -i "s/foo/bar/" "$f"; done',
      },
    }),
    false,
    "for loop with mutating sed -i must count as progress",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: {
        script: 'node -e \'const fs=require("fs"); fs.writeFileSync("a.ts","hi");\'',
      },
    }),
    false,
    "mutating node -e writeFileSync must count as progress",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: { script: "npm run typecheck:runner-v2" },
    }),
    false,
    "npm run must count as progress",
  );
  assert.equal(
    isReadOnlyProcessCommand({
      name: "process.run",
      arguments: { script: "npm config set registry https://example.com" },
    }),
    false,
    "npm config set must count as progress",
  );
});

test("P0-2: cumulative pre-edit budget warns and suspends even when non-mutating setup commands run between read-only turns", async () => {
  const requests: AgentModelRequest[] = [];
  let turn = 0;
  const model: AgentModel = {
    complete: async (req): Promise<ModelTurn> => {
      requests.push(req);
      turn += 1;
      // Interleave a non-read-only setup/baseline command every 3rd turn so consecutive read-only streak stays <= 2!
      const script =
        turn % 3 === 0
          ? "npm ci --no-audit --no-fund"
          : `sed -n '${turn},${turn + 5}p' runner-v2/src/launcher.ts`;
      return {
        blocks: [{ type: "tool_call", callId: `c${turn}`, name: "process.run", arguments: { script } }],
        stopReason: "tool_calls",
      };
    },
  };

  const result = await runAgentLoop({
    model,
    registry: makeStubRuntime(),
    context: { runId: "r1", sessionId: "s1", actor: { role: "worker", id: "w1" } },
    initialMessages: [{ id: "u0", role: "user", content: "Implement feature" }],
    maxTurns: 30,
    readOnlyStall: { warnTurns: 16, suspendTurns: 30 },
    preEditBudget: { warnTurns: 5, suspendTurns: 9 },
    hasWorkspaceMutation: async () => false,
  } as Parameters<typeof runAgentLoop>[0]);

  assert.equal(result.status, "suspended");
  assert.equal(result.reason, "read_only_stall");
  assert.equal(result.turns, 9);
  const allUserText = requests
    .flatMap((r) => r.messages)
    .filter((m: AgentMessage) => m.role === "user" && typeof m.content === "string")
    .map((m) => String(m.content))
    .join("\n");
  assert.match(allUserText, /PRE_EDIT_RESEARCH_REMINDER/);
});

test("P0-2: pre-edit budget clears as soon as workspace mutation is detected via shell edit", async () => {
  let turn = 0;
  let mutated = false;
  const model: AgentModel = {
    complete: async (): Promise<ModelTurn> => {
      turn += 1;
      if (turn === 4) {
        mutated = true;
        return {
          blocks: [
            {
              type: "tool_call",
              callId: `c${turn}`,
              name: "process.run",
              arguments: { script: 'node -e \'require("fs").writeFileSync("a.ts","x")\'' },
            },
          ],
          stopReason: "tool_calls",
        };
      }
      if (turn === 11) {
        return {
          blocks: [{ type: "tool_call", callId: `c${turn}`, name: "submit_task", arguments: {} }],
          stopReason: "tool_calls",
        };
      }
      return {
        blocks: [
          {
            type: "tool_call",
            callId: `c${turn}`,
            name: "process.run",
            arguments: { script: "npm run typecheck:runner-v2" },
          },
        ],
        stopReason: "tool_calls",
      };
    },
  };

  const result = await runAgentLoop({
    model,
    registry: makeStubRuntime(),
    context: { runId: "r2", sessionId: "s2", actor: { role: "worker", id: "w2" } },
    initialMessages: [{ id: "u0", role: "user", content: "Implement feature" }],
    maxTurns: 20,
    readOnlyStall: { warnTurns: 16, suspendTurns: 30 },
    preEditBudget: { warnTurns: 5, suspendTurns: 9 },
    hasWorkspaceMutation: async () => mutated,
  } as Parameters<typeof runAgentLoop>[0]);

  assert.equal(result.status, "submitted");
});
