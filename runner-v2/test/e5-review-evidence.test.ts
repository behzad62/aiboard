import assert from "node:assert/strict";
import test from "node:test";
import { rebuildSchedulerProjection, reduceSchedulerEvent, type SchedulerEvent, type SchedulerProjection } from "../src/scheduler-store.js";
import type { DeliveryReviewRecord } from "../src/delivery-acceptance.js";

const initial: SchedulerEvent = { runId: "e5-proof", eventId: "init", sequence: 1, type: "run.initialized", occurredAt: "2026-10-04T00:00:00Z", actor: { role: "runner", id: "build-runtime" }, idempotencyKey: "init", payload: {} };
function fixture(active: boolean, stage: DeliveryReviewRecord["stage"]): SchedulerProjection {
  const p = rebuildSchedulerProjection([initial]); p.planningPolicyVersion = 1;
  if (active) Object.assign(p, { reviewEvidencePolicyVersion: 1 });
  const review: DeliveryReviewRecord = {
    taskId: "T1", reviewId: "review_T1", generation: 1, submissionAttempt: 1, changeSetId: "changeset_T1", diffArtifactHash: "a".repeat(64), criteriaIds: ["c1"],
    authorRuntimeId: "work:author", authorModelIdentity: "author", architectRuntimeId: "arch:architect", architectModelIdentity: "architect",
    stage, startedSequence: 1, reviewerRuntimeId: "rev:reviewer", reviewerModelIdentity: "reviewer", independence: "distinct_model",
    risk: { tier: "medium", score: 2, digest: "b".repeat(64), signals: [] }, sessionIds: [],
    claims: [{ id: "claim:c1", text: "Value is delivered.", evidenceIds: ["evidence-1"] }], findings: [],
  };
  if (active) Object.assign(review, { reviewEvidencePolicyVersion: 1 });
  p.delivery = { reviews: { T1: review }, reviewHistory: {}, authorModelIdentities: {}, boundaries: {}, taskAcceptances: {}, phaseAcceptances: {} };
  return p;
}
function event(type: SchedulerEvent["type"], payload: Record<string, unknown>): SchedulerEvent {
  return { ...initial, eventId: "next", sequence: 2, type, actor: { role: "verifier", id: "rev:reviewer" }, idempotencyKey: "next", payload: { taskId: "T1", reviewId: "review_T1", sessionId: "verdict-session", ...payload } };
}

test("E5 fresh activation is recorded while historical initialization retains absent shape", () => {
  assert.equal(Object.hasOwn(rebuildSchedulerProjection([initial]), "reviewEvidencePolicyVersion"), false);
  const active = rebuildSchedulerProjection([{ ...initial, payload: { reviewEvidencePolicyVersion: 1 } }]) as SchedulerProjection & { reviewEvidencePolicyVersion?: number };
  assert.equal(active.reviewEvidencePolicyVersion, 1);
});

test("E5 probe survivors cannot disappear when a reviewer returns no findings", () => {
  const findings = event("delivery.findings_recorded", { findings: [], depth: { inspectionToolCalls: 1,
    probe: { rung: "builtin_mutator", mutantsGenerated: 1, mutantsExecuted: 1, mutantsCaught: 0, survivors: ["mutant1 src/value.ts:1: > -> >="], partial: false, evidenceIds: ["probe-evidence-1"], notes: [] } } });
  assert.deepEqual(reduceSchedulerEvent(fixture(false, "diff_delivered"), findings).delivery!.reviews.T1!.findings, []);
  const active = reduceSchedulerEvent(fixture(true, "diff_delivered"), findings);
  assert.ok(active.delivery!.reviews.T1!.findings!.some((finding) => finding.severity === "blocking"), "An undispositioned survivor must be a blocking mechanical finding.");
});

test("E5 verified claims require a citation actually read in the reviewing session", () => {
  const verdict = event("delivery.review_recorded", { summary: "Done", satisfied: true, claimVerdicts: [{ claimId: "claim:c1", status: "verified", rationale: "I believe it is complete." }] });
  assert.equal(reduceSchedulerEvent(fixture(false, "report_delivered"), verdict).delivery!.reviews.T1!.satisfied, true);
  assert.throws(() => reduceSchedulerEvent(fixture(true, "report_delivered"), verdict), /citation|read|inspection/i);
});

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "../src/artifact-store.js";
import { toolInvocationFingerprint } from "../src/tool-ledger.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { createFilesystemTools } from "../src/filesystem-tools.js";
import { createArtifactTools } from "../src/artifact-tools.js";
import { createEvidenceTools } from "../src/evidence-tools.js";
import type { CommandEvidenceFact } from "../src/evidence-store.js";
import { createInspectionTools } from "../src/native-verifier-runtime.js";
import { ToolBroker } from "../src/tool-broker.js";
import { captureReviewReads, reviewCommandEvidenceForVerdict, reviewCommandsForRetry, reviewReadsForVerdict, validateCitations, validateReadCapture, type ReviewReadCapture } from "../src/review-evidence.js";
import { openBlockingFindings } from "../src/delivery-acceptance.js";

const binding = {runId: "e5-proof", taskId: "T1", reviewId: "review_T1", changeSetId: "changeset_T1", submissionAttempt: 1, reviewerRuntimeId: "rev:reviewer", reviewerModelIdentity: "reviewer", sessionId: "verdict-session"};

test("only exact findings-session reads can be rechecked, and omitted rechecks grant no citations", async () => {
  const root = mkdtempSync(join(tmpdir(), "e5-recheck-"));
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const broker = new ToolBroker({ permissionProfile: "guarded", workspacePath: root, ledger });
  for (const tool of createFilesystemTools()) broker.register(tool);
  writeFileSync(join(root, "changed.txt"), "one\ntwo\n");
  writeFileSync(join(root, "outside-scope.txt"), "other\n");
  const findings = { ...binding, sessionId: "findings-session" };
  const context = (sessionId: string, actorId = binding.reviewerRuntimeId) => ({ runId: binding.runId, sessionId, actor: { role: "verifier" as const, id: actorId } });
  try {
    const read = { type: "tool_call" as const, callId: "lines-1", name: "fs.read", arguments: { path: "changed.txt", startLine: 1, endLine: 1 } };
    await broker.invoke(read, context(findings.sessionId));
    await broker.invoke({ ...read, callId: "lines-1-again" }, context(findings.sessionId));
    await broker.invoke({ ...read, callId: "wrong-runtime", arguments: { path: "changed.txt", startLine: 2, endLine: 2 } }, context(findings.sessionId, "foreign"));
    await broker.invoke({ ...read, callId: "wrong-session", arguments: { path: "changed.txt", startLine: 2, endLine: 2 } }, context(`${findings.sessionId}-retry`));
    await broker.invoke({ ...read, callId: "out-of-scope", arguments: { path: "outside-scope.txt" } }, context(findings.sessionId));
    const selected = reviewReadsForVerdict(ledger, findings, new Set(), new Set(["changed.txt"]));
    assert.equal(selected.length, 1);
    assert.deepEqual(selected[0]!.call.arguments, read.arguments);
    assert.deepEqual(captureReviewReads(ledger, binding).reads, [], "a findings receipt alone authorizes nothing");
    const repeated = await broker.invoke(selected[0]!.call, context(binding.sessionId));
    assert.deepEqual(repeated.content, selected[0]!.content);
    assert.deepEqual(reviewReadsForVerdict(ledger, binding, new Set(), new Set(["changed.txt"])), [], "automatic rechecks do not seed later retries");
    assert.deepEqual(captureReviewReads(ledger, binding, undefined, new Set()).reads, []);
    const capture = captureReviewReads(ledger, binding, undefined, new Set([selected[0]!.call.callId]));
    assert.deepEqual(validateCitations([{ path: "changed.txt", line: 1 }], capture), [{ path: "changed.txt", line: 1 }]);
    assert.throws(() => validateCitations([{ path: "changed.txt", line: 2 }], capture), /not read/);
  } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a findings retry can inspect settled commands from its own prior session and exact submitted tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "e5-findings-commands-"));
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const evidence = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const findings = { ...binding, sessionId: "findings-session" };
  const taskId = `delivery:${findings.taskId}`;
  const headTree = "a".repeat(40);
  const date = initial.occurredAt;
  try {
    const output = await artifacts.put(Buffer.from("command output\n"), "text/plain");
    const fact: CommandEvidenceFact = {
      kind: "command", label: "recovery tests", command: "node", args: ["--test", "--test-name-pattern=preserves a known edit", "recovery.test.ts"], cwd: root,
      startedAt: date, finishedAt: date, exitCode: 0, signal: null, timedOut: false, cancelled: false,
      outputTruncated: false, cleanup: { state: "verified_empty", verifiedAt: date },
      workingTreeIdentity: { status: "known", treeId: headTree }, stdoutArtifactHash: output.hash, stderrArtifactHash: output.hash,
    };
    function recordCommand(callId: string, changes: Partial<CommandEvidenceFact> = {},
      sessionId = findings.sessionId, reviewerRuntimeId = findings.reviewerRuntimeId) {
      const actor = { role: "verifier" as const, id: reviewerRuntimeId };
      const name = "run_evidence_command";
      const key = `${findings.runId}\0${sessionId}\0${callId}`;
      const fingerprint = toolInvocationFingerprint({ type: "tool_call", callId, name, arguments: { command: "node", args: changes.args ?? fact.args } });
      ledger.begin({ key, fingerprint, callId, toolName: name, runId: findings.runId, sessionId,
        replaySafe: false, effect: "external", access: { capability: "evidence.command" }, outsideWorkspace: false, actor, occurredAt: date });
      const row = evidence.record({ runId: findings.runId, taskId, actor, fact: { ...fact, ...changes },
        createdAt: date, idempotencyKey: `evidence:${sessionId}:${callId}` });
      ledger.complete(key, fingerprint, { callId, toolName: name, isError: false, content: [{ type: "json", value: row }] }, date);
      return row.id;
    }
    const passed = recordCommand("checked");
    const interrupted = recordCommand("timed-out", { exitCode: null, timedOut: true });
    recordCommand("wrong-tree", { workingTreeIdentity: { status: "known", treeId: "b".repeat(40) } });
    recordCommand("unproven-cleanup", { cleanup: undefined });
    recordCommand("missing-artifact", { stdoutArtifactHash: "c".repeat(64) });
    recordCommand("wrong-session", {}, `${findings.sessionId}:retry1`);
    recordCommand("wrong-reviewer", {}, findings.sessionId, "other-reviewer");
    const commands = reviewCommandsForRetry(ledger, findings, evidence, artifacts, headTree);
    assert.deepEqual(commands.map((command) => command.evidenceId), [passed, interrupted]);
    assert.match(commands[0]!.summary, /exit 0/);
    assert.equal(commands[0]!.requestedTestNamePattern, "preserves a known edit");
    assert.match(commands[1]!.summary, /timed out/);
    assert.equal(commands[1]!.requestedTestNamePattern, undefined);
    assert.deepEqual(captureReviewReads(ledger, findings, evidence).reads, [], "command receipts alone do not grant read citations");
  } finally {
    ledger.close();
    evidence.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("E5 real completed SQLite tool reads bound citations to returned ranges; failed, foreign, opaque and directory reads grant nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "e5-ledger-"));
  const ledger = new SqliteToolLedger(join(root,"tools.sqlite"));
  const artifacts = new ArtifactStore(join(root,"artifacts"));
  const broker = new ToolBroker({ permissionProfile:"guarded", workspacePath:root, ledger, artifacts });
  for (const tool of createFilesystemTools({artifacts})) broker.register(tool);
  // Sized past fs.read's 24 KB range and 32 KB inline bounds.
  writeFileSync(join(root,"lines.txt"), "one\n" + "x".repeat(13000) + "\n" + "y".repeat(13000) + "\nlast\n");
  writeFileSync(join(root,"large.txt"), "x".repeat(40000));
  writeFileSync(join(root,"empty.txt"), "");
  let ordinal=0;
  const invoke = (name:string, args:unknown, sessionId=binding.sessionId, actorId=binding.reviewerRuntimeId) => broker.invoke({type:"tool_call",callId:`read-${++ordinal}`,name,arguments:args}, {runId:binding.runId,sessionId,actor:{role:"verifier",id:actorId}});
  try {
    assert.equal((await invoke("fs.read", {path:"lines.txt",startLine:1,endLine:5})).isError,false);
    assert.equal((await invoke("fs.read", {path:"missing.txt"})).isError,true);
    await invoke("fs.read", {path:"large.txt"});
    await invoke("fs.read", {path:"empty.txt"});
    await invoke("fs.list", {path:"."});
    await invoke("fs.read", {path:"lines.txt",startLine:3,endLine:5}, "foreign-session");
    await invoke("fs.read", {path:"lines.txt",startLine:3,endLine:5}, binding.sessionId, "foreign-actor");
    const capture = captureReviewReads(ledger,binding);
    assert.equal(capture.reads.length,1);
    assert.equal(capture.reads[0]!.endLine,2,"actual bounded prefix, not requested endLine");
    assert.deepEqual(validateCitations([{path:"lines.txt",line:2}],capture), [{path:"lines.txt",line:2}]);
    for(const citation of [{path:"lines.txt",line:3},{path:"missing.txt",line:1},{path:"large.txt",line:1},{path:"empty.txt",line:1}]) assert.throws(()=>validateCitations([citation],capture),/not read/);
    ledger.close();
    const reopened = new SqliteToolLedger(join(root,"tools.sqlite"));
    try { assert.deepEqual(captureReviewReads(reopened,binding),capture); } finally { reopened.close(); }
  } finally { try { ledger.close(); } catch {} rmSync(root,{recursive:true,force:true}); }
});

test("E5 an fs.search match line grants citation authority for that line only (tunnel run)", async () => {
  // A reviewer cited a line it had found by search, was refused, and re-read it.
  const root = mkdtempSync(join(tmpdir(), "e5-search-"));
  const ledger = new SqliteToolLedger(join(root,"tools.sqlite"));
  const broker = new ToolBroker({ permissionProfile:"guarded", workspacePath:root, ledger, artifacts:new ArtifactStore(join(root,"artifacts")) });
  for (const tool of createFilesystemTools()) broker.register(tool);
  writeFileSync(join(root,"cli.ts"), "const a = 1;\nexport const pairCommand = \"connector pair\";\nconst c = 3;\n");
  try {
    await broker.invoke({type:"tool_call",callId:"search-1",name:"fs.search",arguments:{path:"cli.ts",pattern:"pairCommand"}}, {runId:binding.runId,sessionId:binding.sessionId,actor:{role:"verifier",id:binding.reviewerRuntimeId}});
    const capture = captureReviewReads(ledger,binding);
    assert.deepEqual(validateCitations([{path:"cli.ts",line:2}],capture), [{path:"cli.ts",line:2}]);
    assert.throws(()=>validateCitations([{path:"cli.ts",line:3}],capture),/not read/,"only the matched line");
    assert.deepEqual(validateReadCapture(JSON.parse(JSON.stringify(capture)),binding).reads.map((read)=>read.toolName),["fs.search"]);
  } finally { ledger.close(); rmSync(root,{recursive:true,force:true}); }
});

test("E5 a whole read of a CRLF file still grants citation authority (tunnel run)", async () => {
  // CRLF files are returned as LF; the completeness check uses the returned text size.
  const root = mkdtempSync(join(tmpdir(), "e5-crlf-"));
  const ledger = new SqliteToolLedger(join(root,"tools.sqlite"));
  const broker = new ToolBroker({ permissionProfile:"guarded", workspacePath:root, ledger, artifacts:new ArtifactStore(join(root,"artifacts")) });
  for (const tool of createFilesystemTools()) broker.register(tool);
  writeFileSync(join(root,"windows.ts"), "export const a = 1;\r\nexport const b = 2;\r\n");
  try {
    await broker.invoke({type:"tool_call",callId:"crlf-1",name:"fs.read",arguments:{path:"windows.ts"}}, {runId:binding.runId,sessionId:binding.sessionId,actor:{role:"verifier",id:binding.reviewerRuntimeId}});
    assert.deepEqual(validateCitations([{path:"windows.ts",line:2}],captureReviewReads(ledger,binding)), [{path:"windows.ts",line:2}]);
  } finally { ledger.close(); rmSync(root,{recursive:true,force:true}); }
});

test("E5 evidence citations require actual same-task evidence content; partial artifacts and foreign-task facts grant no authority", async()=> {
  const root=mkdtempSync(join(tmpdir(),"e5-evidence-")); const artifacts=new ArtifactStore(join(root,"artifacts"));
  const ledger=new SqliteToolLedger(join(root,"tools.sqlite")); const evidence=new SqliteEvidenceStore(join(root,"evidence.sqlite"));
  const broker=new ToolBroker({permissionProfile:"guarded",workspacePath:root,ledger,artifacts});
  for(const tool of [...createArtifactTools(artifacts),...createEvidenceTools({store:evidence,artifacts,taskId:"T1"})]) broker.register(tool);
  try {
    const artifact=await artifacts.put(Buffer.from("command output\n"),"text/plain");
    const empty=await artifacts.put(Buffer.alloc(0),"text/plain");
    const fact={kind:"command" as const,label:"tests",command:"node",args:["--test"],cwd:root,startedAt:initial.occurredAt,finishedAt:initial.occurredAt,exitCode:0,signal:null,timedOut:false,cancelled:false,outputTruncated:false,stdoutArtifactHash:artifact.hash,stderrArtifactHash:empty.hash};
    const own=evidence.record({runId:binding.runId,taskId:"T1",actor:{role:"worker",id:"author"},fact,createdAt:initial.occurredAt,idempotencyKey:"own"});
    const foreign=evidence.record({runId:binding.runId,taskId:"T2",actor:{role:"worker",id:"other"},fact,createdAt:initial.occurredAt,idempotencyKey:"foreign"});
    let ordinal=0;
    const invoke=(name:string,args:unknown)=>broker.invoke({type:"tool_call",callId:`evidence-${++ordinal}`,name,arguments:args},{runId:binding.runId,sessionId:binding.sessionId,actor:{role:"verifier",id:binding.reviewerRuntimeId}});
    await invoke("artifact.read",{hash:artifact.hash,maxBytes:3});
    assert.deepEqual(captureReviewReads(ledger,binding,evidence).reads,[]);
    await invoke("artifact.read",{hash:artifact.hash});
    assert.deepEqual(validateCitations([{evidenceId:own.id}],captureReviewReads(ledger,binding,evidence)),[{evidenceId:own.id}]);
    await invoke("inspect_evidence",{taskId:"T2"});
    assert.throws(()=>validateCitations([{evidenceId:foreign.id}],captureReviewReads(ledger,binding,evidence)),/not read/);
    await invoke("inspect_evidence",{taskId:"T1"});
    assert.ok(captureReviewReads(ledger,binding,evidence).reads.some((r)=>r.toolName==="inspect_evidence" && r.evidenceId===own.id));
    // Tunnel run: the review's own and the runner's check evidence live under delivery:<task>, and one
    // record carried an ~18 KB execution snapshot that spilled; neither ever counted, so the verdict looped.
    const snapshot={process:{output:[{stream:"stdout",tail:"x".repeat(20_000)}]}};
    const review=evidence.record({runId:binding.runId,taskId:"delivery:T1",actor:{role:"verifier",id:"delivery-check-runtime"},fact:{...fact,stdoutArtifactHash:(await artifacts.put(Buffer.from("review output\n"),"text/plain")).hash,executionSnapshot:snapshot} as typeof fact,createdAt:initial.occurredAt,idempotencyKey:"review"});
    assert.throws(()=>validateCitations([{evidenceId:review.id}],captureReviewReads(ledger,binding,evidence)),/not read/);
    const inspected=await invoke("inspect_evidence",{taskId:"T1",evidenceId:review.id});
    assert.equal(inspected.content.some((block)=>block.type==="artifact"),false,"one record stays inline");
    assert.deepEqual(validateCitations([{evidenceId:review.id}],captureReviewReads(ledger,binding,evidence)),[{evidenceId:review.id}]);
  } finally {ledger.close();evidence.close();rmSync(root,{recursive:true,force:true});}
});

test("E5 kernel requires exact trusted capture bindings and reviewer rationale to release survivors",()=>{
  const p=fixture(true,"report_delivered");
  const capture:ReviewReadCapture={...binding,reads:[{invocationKey:`${binding.runId}\0${binding.sessionId}\0read`,completedSequence:2,toolName:"fs.read",path:"src/value.ts",startLine:2,endLine:3}]};
  for(const key of ["runId","taskId","reviewId","changeSetId","submissionAttempt","reviewerRuntimeId","reviewerModelIdentity","sessionId"] as const) assert.throws(()=>validateReadCapture({...capture,[key]:"foreign"},binding),/exact/);
  const captured=reduceSchedulerEvent(p,{...event("delivery.reads_captured",{capture}),actor:{role:"runner",id:"delivery-review-runtime"}});
  const review=captured.delivery!.reviews.T1!;
  review.findings=[{id:"mutation-survivor:0",category:"weakened_obligation",severity:"blocking",claim:"vacuous test",location:"src/value.ts:2",evidenceRefs:["probe"]}];
  const verdict={...event("delivery.review_recorded",{summary:"Confirmed",satisfied:true,claimVerdicts:[{claimId:"claim:c1",status:"verified",rationale:"Read",citations:[{path:"src/value.ts",line:2}]}]}),sequence:3};
  assert.throws(()=>reduceSchedulerEvent(captured,verdict),/unsatisfied exactly/);
  for(const dispositions of [[{findingId:"mutation-survivor:0",disposition:"not_a_real_gap",rationale:""}],[{findingId:"unknown",disposition:"not_a_real_gap",rationale:"Because"}]]) assert.throws(()=>reduceSchedulerEvent(captured,{...verdict,payload:{...verdict.payload,survivorDispositions:dispositions}}));
  assert.throws(
    ()=>reduceSchedulerEvent(captured,{...verdict,payload:{...verdict.payload,survivorDispositions:[{findingId:"budget-equality-mutant-survives",disposition:"not_a_real_gap",rationale:"Equivalent."}]}}),
    /Invalid survivor disposition for "budget-equality-mutant-survives".*reserved mutation-survivor IDs.*Valid reserved survivor IDs in this review: mutation-survivor:0/,
  );
  assert.throws(
    ()=>reduceSchedulerEvent(captured,{...verdict,payload:{...verdict.payload,survivorDispositions:[{findingId:"mutation-survivor:99",disposition:"not_a_real_gap",rationale:"Missing."}]}}),
    /Invalid survivor disposition for "mutation-survivor:99".*Valid reserved survivor IDs in this review: mutation-survivor:0/,
  );
  assert.throws(
    ()=>reduceSchedulerEvent(captured,{...verdict,payload:{...verdict.payload,survivorDispositions:[
      {findingId:"mutation-survivor:0",disposition:"not_a_real_gap",rationale:"First."},
      {findingId:"mutation-survivor:0",disposition:"not_a_real_gap",rationale:"Second."},
    ]}}),
    /Duplicate survivor disposition for "mutation-survivor:0"/,
  );
  const released=reduceSchedulerEvent(captured,{...verdict,payload:{...verdict.payload,survivorDispositions:[{findingId:"mutation-survivor:0",disposition:"not_a_real_gap",rationale:"The mutated branch is outside this criterion."}]}});
  assert.equal(released.delivery!.reviews.T1!.satisfied,true);
  assert.deepEqual(openBlockingFindings(released.delivery!.reviews.T1),[]);
});


test("E5 not-available and non-executed probe outcomes invent no survivor findings; impossible survivor counts fail closed",()=>{
  for(const rung of ["not_available","project_tool"]){
    const next=reduceSchedulerEvent(fixture(true,"diff_delivered"),event("delivery.findings_recorded",{findings:[],depth:{inspectionToolCalls:1,probe:{rung,mutantsGenerated:0,mutantsExecuted:0,mutantsCaught:0,survivors:[],partial:true,evidenceIds:[],notes:["No executable survivor"]}}}));
    assert.deepEqual(next.delivery!.reviews.T1!.findings,[]);
  }
  assert.throws(()=>reduceSchedulerEvent(fixture(true,"diff_delivered"),event("delivery.findings_recorded",{findings:[],depth:{inspectionToolCalls:1,probe:{rung:"builtin_mutator",mutantsGenerated:1,mutantsExecuted:0,mutantsCaught:0,survivors:["invented src/value.ts:1: > -> >="],partial:true,evidenceIds:[],notes:[]}}})),/actually executed/);
});

test("E5 carried survivors retain independent reviewer disposition authority in a fix review",()=>{
  const p=fixture(true,"report_delivered"); const current=p.delivery!.reviews.T1!;
  for (const priorId of ["mutation-survivor:0", "carried:mutation-survivor:0"]) {
  const prior={...structuredClone(current),reviewId:"prior-review",stage:"completed" as const,sessionIds:["prior-session"],findings:[{id:priorId,category:"weakened_obligation" as const,severity:"blocking" as const,claim:"vacuous test",location:"src/value.ts:2",evidenceRefs:["probe"]}]};
  p.delivery!.reviewHistory.T1=[prior];current.priorReviewId=prior.reviewId;
  current.readCapture={...binding,reads:[{invocationKey:`${binding.runId}\0${binding.sessionId}\0read`,completedSequence:2,toolName:"fs.read",path:"src/value.ts",startLine:2,endLine:3}]};
  const verdict=event("delivery.review_recorded",{summary:"Fix",satisfied:true,claimVerdicts:[{claimId:"claim:c1",status:"verified",rationale:"Read",citations:[{path:"src/value.ts",line:2}]}],priorFindingChecks:[{findingId:priorId,resolution:"outstanding",rationale:"Still surviving"}]});
  assert.throws(()=>reduceSchedulerEvent(p,verdict),/unsatisfied exactly/);
  const released=reduceSchedulerEvent(p,{...verdict,payload:{...verdict.payload,survivorDispositions:[{findingId:`carried:${priorId}`,disposition:"not_a_real_gap",rationale:"Prior mutation affects no required behavior."}]}});
  assert.equal(released.delivery!.reviews.T1!.satisfied,true);
  assert.deepEqual(openBlockingFindings(released.delivery!.reviews.T1),[]);
  const blocked=reduceSchedulerEvent(p,{...verdict,payload:{...verdict.payload,satisfied:false}});
  blocked.tasks.T1={id:"T1",status:"architect_review",attempt:1,changeSetId:current.changeSetId} as never;
  assert.throws(()=>reduceSchedulerEvent(blocked,{...event("review.decided",{decision:"approved",findingDispositions:[{findingId:`carried:${priorId}`,resolution:"rejected",rationale:"Architect releases"}]}),sequence:3,actor:{role:"architect",id:"architect"}}),/independent reviewer disposition/);
  }
});

test("E5 a completed read belongs to the latest actual SQLite retry actor, not an earlier starts-only invocation",async()=>{
  const root=mkdtempSync(join(tmpdir(),"e5-retry-"));const ledger=new SqliteToolLedger(join(root,"tools.sqlite"));
  const broker=new ToolBroker({permissionProfile:"guarded",workspacePath:root,ledger});
  for(const tool of createFilesystemTools())broker.register(tool);
  writeFileSync(join(root,"read.txt"),"read\n");
  try {
    for(const [firstActor, completingActor, accepted] of [[binding.reviewerRuntimeId,"foreign",false],[binding.reviewerRuntimeId,binding.reviewerRuntimeId,true],["foreign",binding.reviewerRuntimeId,true]] as const){
      const call={type:"tool_call" as const,callId:`${firstActor}-${completingActor}`,name:"fs.read",arguments:{path:"read.txt"}};
      const key=`${binding.runId}\0${binding.sessionId}\0${call.callId}`;
      ledger.begin({key,fingerprint:toolInvocationFingerprint(call),callId:call.callId,toolName:call.name,runId:binding.runId,sessionId:binding.sessionId,replaySafe:true,effect:"none",access:{capability:"filesystem_read"},outsideWorkspace:false,actor:{role:"verifier",id:firstActor},occurredAt:initial.occurredAt});
      const result=await broker.invoke(call,{runId:binding.runId,sessionId:binding.sessionId,actor:{role:"verifier",id:completingActor}});
      assert.equal(result.isError,false);
      assert.equal(captureReviewReads(ledger,binding).reads.some((read)=>read.invocationKey===key),accepted,"completed attempt actor governs read authority");
    }
  }finally{ledger.close();rmSync(root,{recursive:true,force:true});}
});

test("E5 an artifact read in chunks that cover every byte counts as one complete read (tunnel run)", async () => {
  // The Architect read a 146 KB diff in five 30 KB chunks and was still refused for not reading it, in a loop.
  const { captureArchitectEvidenceReads } = await import("../src/review-evidence.js");
  const root = mkdtempSync(join(tmpdir(), "e5-chunks-"));
  const ledger = new SqliteToolLedger(join(root,"tools.sqlite"));
  const artifacts = new ArtifactStore(join(root,"artifacts"));
  const broker = new ToolBroker({ permissionProfile:"guarded", workspacePath:root, ledger, artifacts });
  for (const tool of createArtifactTools(artifacts)) broker.register(tool);
  const diff = await artifacts.put(Buffer.from("x".repeat(100)), "text/x-diff");
  const arch = { runId: binding.runId, sessionId: "architect:session", actorId: "architect-1", taskId: "T1" };
  let ordinal = 0;
  const read = (offset: number) => broker.invoke({ type:"tool_call", callId:`chunk-${++ordinal}`, name:"artifact.read", arguments:{ hash: diff.hash, offset, maxBytes: 40 } },
    { runId: arch.runId, sessionId: arch.sessionId, actor: { role: "architect", id: arch.actorId } });
  try {
    await read(0); await read(40);
    assert.deepEqual(captureArchitectEvidenceReads(ledger, arch), [], "two of three chunks prove nothing");
    await read(80);
    const proofs = captureArchitectEvidenceReads(ledger, arch);
    assert.equal(proofs.length, 1);
    assert.equal(proofs[0]!.artifactHash, diff.hash);
    assert.match(proofs[0]!.invocationKey, /chunk-3$/, "bound to the read that completed coverage");
  } finally { ledger.close(); rmSync(root,{recursive:true,force:true}); }
});

test("E5 a review session scoped to delivery:<task> can inspect the worker's own evidence by id (tunnel run)", async () => {
  // The verdict pass asked for the worker's evidence without naming the task and got evidence_not_found twice.
  const root = mkdtempSync(join(tmpdir(), "e5-paired-"));
  const artifacts = new ArtifactStore(join(root,"artifacts"));
  const evidence = new SqliteEvidenceStore(join(root,"evidence.sqlite"));
  const broker = new ToolBroker({ permissionProfile:"guarded", workspacePath:root, artifacts });
  for (const tool of createEvidenceTools({ store: evidence, artifacts, taskId: "delivery:T1" })) broker.register(tool);
  try {
    const out = await artifacts.put(Buffer.from("ok\n"), "text/plain");
    const fact = { kind:"command" as const, label:"tests", command:"node", args:["--test"], cwd:root, startedAt:initial.occurredAt, finishedAt:initial.occurredAt, exitCode:0, signal:null, timedOut:false, cancelled:false, outputTruncated:false, stdoutArtifactHash:out.hash, stderrArtifactHash:out.hash };
    const worker = evidence.record({ runId: binding.runId, taskId: "T1", actor: { role: "worker", id: "w" }, fact, createdAt: initial.occurredAt, idempotencyKey: "worker" });
    const result = await broker.invoke({ type:"tool_call", callId:"paired-1", name:"inspect_evidence", arguments:{ evidenceId: worker.id } },
      { runId: binding.runId, sessionId: binding.sessionId, actor: { role: "verifier", id: binding.reviewerRuntimeId } });
    assert.equal(result.isError, false, JSON.stringify(result));
  } finally { evidence.close(); rmSync(root,{recursive:true,force:true}); }
});

test("a delivery review lists recent evidence and can page back through the same task and run", async () => {
  const root = mkdtempSync(join(tmpdir(), "e5-recent-evidence-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const evidence = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const taskId = `delivery:${binding.taskId}`;
  const actor = { role: "verifier" as const, id: binding.reviewerRuntimeId };
  const broker = createInspectionTools({
    workspacePath: root, artifacts, evidenceStore: evidence, evidenceTaskId: taskId,
    runId: binding.runId, clock: () => initial.occurredAt, ledger,
    capabilityRole: "verifier", capabilityBroker: "delivery",
  });
  let ordinal = 0;
  const inspect = (args: Record<string, string>) => broker.invoke({
    type: "tool_call", callId: `recent-${++ordinal}`, name: "inspect_evidence", arguments: args,
  }, { runId: binding.runId, sessionId: binding.sessionId, actor });
  try {
    const out = await artifacts.put(Buffer.from("ok\n"), "text/plain");
    const fact = {
      kind: "command" as const, label: "check", command: "node", args: ["--test"], cwd: root,
      startedAt: initial.occurredAt, finishedAt: initial.occurredAt, exitCode: 0, signal: null,
      timedOut: false, cancelled: false, outputTruncated: false,
      stdoutArtifactHash: out.hash, stderrArtifactHash: out.hash,
    };
    const record = (idempotencyKey: string, scope = taskId, runId = binding.runId) => evidence.record({
      runId, taskId: scope, actor, fact, createdAt: initial.occurredAt, idempotencyKey,
    });
    const ids = Array.from({ length: 105 }, (_, i) => record(`check-${i}`).id);
    const foreign = [record("other-task", "T2").id, record("other-run", taskId, "other").id];
    const readIds = async (args: Record<string, string>): Promise<string[]> => {
      const result = await inspect(args);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      const rows = result.content.find((block) => block.type === "json")?.value;
      assert.ok(Array.isArray(rows), "the evidence page stays inline");
      return rows.map((row) => row.id);
    };
    const firstPage = await readIds({});
    assert.deepEqual(firstPage, ids.slice(-12));
    assert.deepEqual(await readIds({ beforeEvidenceId: firstPage[0]! }), ids.slice(-24, -12));
    for (const beforeEvidenceId of foreign) {
      assert.deepEqual(await readIds({ beforeEvidenceId }), []);
    }
    assert.equal((await inspect({ evidenceId: ids[0]!, beforeEvidenceId: firstPage[0]! })).isError, true);
    assert.deepEqual(await readIds({ evidenceId: ids[0]! }), [ids[0]]);
    const citations = [ids[0]!, ids.at(-1)!].map((evidenceId) => ({ evidenceId }));
    assert.deepEqual(validateCitations(citations, captureReviewReads(ledger, binding, evidence)), citations);
  } finally {
    ledger.close();
    evidence.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Fix 17: verdict rechecks keep real-sized reads up to 16 KB, carry Pass 2 command evidence, and artifact reads resolve past 100 evidence rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "e5-fix17-review-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const evidence = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const ledger = new SqliteToolLedger(join(root, "tools.sqlite"));
  const findings = { ...binding, sessionId: "findings-session-fix17" };
  const taskId = `delivery:${findings.taskId}`;
  const headTree = "f".repeat(40);
  const date = initial.occurredAt;
  const broker = new ToolBroker({ permissionProfile: "guarded", workspacePath: root, ledger, artifacts });
  for (const tool of createFilesystemTools()) broker.register(tool);
  for (const tool of createEvidenceTools({ store: evidence, artifacts, taskId })) broker.register(tool);
  try {
    // 1. A real-sized ~5 KB changed-file read (previously dropped by the 3,000 byte cap) is retained for Pass 3.
    writeFileSync(join(root, "changed.ts"), Array.from({ length: 120 }, (_, i) => `export const line_${i} = "${"x".repeat(32)}";`).join("\n") + "\n");
    const findingsCtx = { runId: findings.runId, sessionId: findings.sessionId, actor: { role: "verifier" as const, id: findings.reviewerRuntimeId } };
    await broker.invoke({ type: "tool_call", callId: "read-5kb", name: "fs.read", arguments: { path: "changed.ts" } }, findingsCtx);
    const reads = reviewReadsForVerdict(ledger, findings, new Set(), new Set(["changed.ts"]));
    assert.equal(reads.length, 1);
    assert.ok(reads[0]!.byteLength > 3_000 && reads[0]!.byteLength <= 16_000);

    // 2. Pass 2's settled run_evidence_command records on exact headTree become inspect_evidence recheck candidates.
    const out = await artifacts.put(Buffer.from("all tests passed\n"), "text/plain");
    const fact: CommandEvidenceFact = {
      kind: "command", label: "focused test", command: "node", args: ["--test", "focused.test.ts"], cwd: root,
      startedAt: date, finishedAt: date, exitCode: 0, signal: null, timedOut: false, cancelled: false,
      outputTruncated: false, cleanup: { state: "verified_empty", verifiedAt: date },
      workingTreeIdentity: { status: "known", treeId: headTree }, stdoutArtifactHash: out.hash, stderrArtifactHash: out.hash,
    };
    const recordCmd = (callId: string, overrides: Partial<CommandEvidenceFact> = {}) => {
      const actor = { role: "verifier" as const, id: findings.reviewerRuntimeId };
      const key = `${findings.runId}\0${findings.sessionId}\0${callId}`;
      const fp = toolInvocationFingerprint({ type: "tool_call", callId, name: "run_evidence_command", arguments: { command: "node", args: overrides.args ?? fact.args } });
      ledger.begin({
        key, fingerprint: fp, callId, toolName: "run_evidence_command", runId: findings.runId, sessionId: findings.sessionId,
        replaySafe: false, effect: "external", access: { capability: "evidence.command" }, outsideWorkspace: false, actor, occurredAt: date,
      });
      const row = evidence.record({
        runId: findings.runId, taskId, actor, fact: { ...fact, ...overrides },
        createdAt: date, idempotencyKey: `evidence:${findings.sessionId}:${callId}`,
      });
      ledger.complete(key, fp, { callId, toolName: "run_evidence_command", isError: false, content: [{ type: "json", value: row }] }, date);
      return row.id;
    };
    const goodId = recordCmd("cmd-good");
    recordCmd("cmd-wrong-tree", { workingTreeIdentity: { status: "known", treeId: "0".repeat(40) } });
    recordCmd("cmd-dirty-cleanup", { cleanup: { state: "pending" } });
    const cmdRechecks = reviewCommandEvidenceForVerdict(ledger, findings, evidence, artifacts, headTree);
    assert.deepEqual(cmdRechecks.map((item) => item.evidenceId), [goodId]);
    assert.equal(cmdRechecks[0]!.call.name, "inspect_evidence");
    assert.deepEqual(cmdRechecks[0]!.call.arguments, { taskId, evidenceId: goodId });

    // 3. Past 100 evidence rows on a task, captureReviewReads and captureArchitectEvidenceReads still map artifact.read to evidenceId.
    const fillerOut = await artifacts.put(Buffer.from("filler\n"), "text/plain");
    for (let i = 0; i < 105; i += 1) {
      evidence.record({
        runId: binding.runId,
        taskId: binding.taskId,
        actor: { role: "worker", id: "worker-1" },
        fact: { ...fact, stdoutArtifactHash: fillerOut.hash, stderrArtifactHash: fillerOut.hash },
        createdAt: date,
        idempotencyKey: `filler-${i}`,
      });
    }
    const latestOut = await artifacts.put(Buffer.from("latest-106th-output\n"), "text/plain");
    const latestRow = evidence.record({
      runId: binding.runId,
      taskId: binding.taskId,
      actor: { role: "worker", id: "worker-1" },
      fact: { ...fact, stdoutArtifactHash: latestOut.hash, stderrArtifactHash: fillerOut.hash },
      createdAt: date,
      idempotencyKey: "latest-106",
    });
    const verdictBroker = createInspectionTools({
      workspacePath: root, artifacts, evidenceStore: evidence, evidenceTaskId: taskId,
      runId: binding.runId, clock: () => date, ledger,
      capabilityRole: "verifier", capabilityBroker: "delivery",
    });
    const artRead = await verdictBroker.invoke(
      { type: "tool_call", callId: "read-106", name: "artifact.read", arguments: { hash: latestOut.hash } },
      { runId: binding.runId, sessionId: binding.sessionId, actor: { role: "verifier", id: binding.reviewerRuntimeId } },
    );
    assert.equal(artRead.isError, false, JSON.stringify(artRead));
    const capture = captureReviewReads(ledger, binding, evidence);
    assert.ok(capture.reads.some((read) => read.toolName === "artifact.read" && read.evidenceId === latestRow.id));

    const { captureArchitectEvidenceReads } = await import("../src/review-evidence.js");
    const archKey = `${binding.runId}\0architect:${binding.runId}\0arch-read-106`;
    const archFp = toolInvocationFingerprint({ type: "tool_call", callId: "arch-read-106", name: "artifact.read", arguments: { hash: latestOut.hash } });
    ledger.begin({
      key: archKey, fingerprint: archFp, callId: "arch-read-106", toolName: "artifact.read", runId: binding.runId, sessionId: `architect:${binding.runId}`,
      replaySafe: true, effect: "none", access: { capability: "artifact.read" }, outsideWorkspace: false,
      actor: { role: "architect", id: "architect_1" }, occurredAt: date,
    });
    ledger.complete(archKey, archFp, { callId: "arch-read-106", toolName: "artifact.read", isError: false, content: artRead.content }, date);
    const archProofs = captureArchitectEvidenceReads(ledger, { runId: binding.runId, sessionId: `architect:${binding.runId}`, actorId: "architect_1", taskId: binding.taskId }, evidence);
    assert.ok(archProofs.some((proof) => proof.toolName === "artifact.read" && proof.evidenceId === latestRow.id));
  } finally {
    ledger.close();
    evidence.close();
    rmSync(root, { recursive: true, force: true });
  }
});
