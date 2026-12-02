import assert from "node:assert/strict";
import test from "node:test";

import { VERIFIER_LIVE_CHECK_INSTRUCTIONS } from "../src/agent-prompts.js";
import { buildWorkerSystemPrompt } from "../src/native-worker-driver.js";

test("P1-2: worker and verifier prompts direct one-shot tests/builds to run_evidence_command with explicit timeoutMs and warn on stale evidence and pre-edit budget", () => {
  const workerPrompt = buildWorkerSystemPrompt(["c1", "c2"]);
  assert.match(workerPrompt, /run_evidence_command with an explicit timeoutMs/);
  assert.match(workerPrompt, /NEVER use process\.start or a 90s shell session/);
  assert.match(workerPrompt, /AFTER your final edit/);
  assert.match(workerPrompt, /20 turns.*35/);

  assert.match(VERIFIER_LIVE_CHECK_INSTRUCTIONS, /run_evidence_command with an explicit timeoutMs/);
  assert.match(VERIFIER_LIVE_CHECK_INSTRUCTIONS, /reserve process\.start strictly for long-running background programs/);
});
