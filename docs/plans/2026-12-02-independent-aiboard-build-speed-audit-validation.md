# AIBoard Build-Speed Audit — Independent Telemetry & Source-Code Validation Report

- **Target audited:** `D:\repos\ai-discussion-board\docs\plans\2026-12-02-independent-aiboard-build-speed-audit.html` (ChatGPT Dec 1, 2026 snapshot audit)
- **Validated against:**
  - Live self-build run: `native-39b8c502-f8ce-4dca-b86b-8fd35e34072b` (Plan `rev-15`, 22 tasks total; **15/22 accepted**, `T-DX3` active in `gen:4`)
  - SQLite durable ledgers (read-only): `%LOCALAPPDATA%\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80\builds\native-39b8c502-f8ce-4dca-b86b-8fd35e340-e6a643a2b0\` (`scheduler.sqlite` through `#2047`, `budget.sqlite` 74,465 events / 7,450 settled model calls, `tool-ledger.sqlite` 20,630 events, `evidence.sqlite` 1,572 command records, `sessions.sqlite` 1,462 session events, `streaming-sessions.sqlite` 299 launches, `subprocess-runtime.sqlite` 39,201 rows / 2.03 GB)
  - Integration Git repository: `%LOCALAPPDATA%\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80\integration\native-39b8c502-f8ce-4dca-b86b-8fd35e340-e6a643a2b0`
  - Runner V2 source tree: `D:\repos\aiboard-selfbuild\runner-v2\src\` (HEAD `d69cc133`, Batch 66)
- **Validation timestamp:** `2026-12-02 11:35 +04` (UTC+4, Dubai)
- **Mode:** Strictly read-only (no process restarts, setting changes, code edits, worktree mutations, or interference with the live self-build).

---

## Executive Summary

ChatGPT's Dec 1 audit is **unusually accurate on its `T-DX2c2` tool-ledger and evidence measurements** (matching SQLite to within `0.1s` across almost every row), and its core observation that a strict serial DAG and unstreamed long test runs waste substantial wall-clock time is **confirmed**. However, full-build telemetry through Dec 2 (`#2047`) and direct Runner V2 source inspection reveal **five critical corrections and four larger bottlenecks missed by the Dec 1 snapshot**:

1. **`budget.sqlite` DOES measure exact model inference time (ChatGPT claim: Incorrect).** `BudgetedModel.complete` (`runner-v2/src/budgeted-model.ts:62-145`) brackets strictly `await this.model.complete(request)` between `budget.reserved` and `budget.settled` under `model:<sessionId>:<turn>`. On `T-DX2c2` through `23:35 +04`, worker inference was **`72.20m`** (`46.1%` of elapsed time, 165 calls, `\$18.40`), nearly matching worker tool time (`78.77m`, `50.3%`). On **`T-DX3`** (`264.0m` elapsed so far), model inference **dominates** at **`162.39m` (`61.5%`, `\$36.38`)** vs tools at **`84.97m` (`32.2%`)**. Build-wide model inference across all roles totals **`1,624.7m` (`27.1h`, `\$369.07`)**.
2. **Effective worker capacity at Dec 1 `23:35 +04` was 3 healthy providers, not 4 (ChatGPT claim: Partially valid / provider health inaccurate).** While `configuredMax = 4` (`build-spec.ts:400`, `MAX_WORKERS = 4` in `task-resource-claims.ts:11`, crew `#1546`), `google` (`google:gemini-4-hydrogen`) entered `status: "cooldown"` (`consecutiveFailures: 3`) at `#1625` (`2026-12-01 13:04:41 +04`) after prepayment credit depletion (`sessions.sqlite #14863`) and remained in cooldown through Dec 2. Additionally, **all 22 tasks** in `plan rev-15` (`#1793`)—not just the last 10—form a strict width-1 linear chain (`maxConcurrentClaimedTasks = 1` across the entire 11-day Build; `2,928.9m` at concurrency 1, `0.0m` at concurrency ≥ 2).
3. **Relaxing `dependencies` alone will NOT unlock parallel dispatch in Runner V2.** `TaskScheduler.schedulingView` / admission (`runner-v2/src/task-scheduler.ts:233-248`, `task-resource-claims.ts:125-135`) enforces `findClaimConflict` over overlapping `writableSurfaces` globs and `sharedResourceClaims`. In `plan rev-15`, almost every task claims broad globs like `runner-v2/test/**`, `runner-v2/src/solo-task-*.ts`, and `docs/plans/simple-build-delegate-status/**`, plus shared file `runner-v2/test/filesystem-mutation-routing.test.ts`—which would still serialize admission even if dependency edges were removed.
4. **Evidence caching ALREADY EXISTS in Runner V2 (`runner-v2/src/command-evidence-reuse.ts`), yet has a `0.0%` hit rate (`0 / 1,572` command records).** Only `1` of `1,572` records even generated an `executionSnapshot.key` because `commandReuseKey` rejects non-`node` wrappers (`npx`: 661, `npm`: 266, `git`: 202 = `75.6%` of all commands), hashes literal `workingDirectory` (breaking cross-worktree reuse between worker, reviewer, and boundary check), and excludes delivery/boundary invocations (`one-shot-command-executor.ts:290`).
5. **Four major bottlenecks missed by the Dec 1 snapshot:**
   - **Delivery review + rejection rework overhead:** 39 completed delivery reviews consumed **`806.5m` (`13.4h`) active wall time** (`1,002.8m` including pauses; avg **`20.7m` active/review**), plus **`95.7m`** across 17 boundary checks, with a **`61.5%` rejection rate (24/39 rejected)**—including 4 full rejections caused solely by stale tree evidence (`T-SB2 #520`, `T-SB3 #645`, `T-SB4a #812`, `T-SB7 #1424`) and a 30-minute reviewer test-suite timeout on `T-DX2c2` Attempt 1 (`#1868`).
   - **`read_only_stall` bypass on `T-DX3`:** `T-DX3` spent **78 pre-edit turns (`83.17m` inference, `\$12.05`)** before its first edit (`#20169`) and 88 turns (`105.99m`, `\$15.44`) before its first `fs.write` (`#20187`). Running the exact `isReadOnlyProcessCommand` function (`agent-loop.ts:1040-1212`) on those 81 pre-edit tool calls proves the streak hit **29** (1 turn short of `suspendTurns: 30`) and was reset **7 times** by read-only commands missing from `READ_ONLY_SHELL_COMMANDS` (`fold`, `npm ls`, `for`, read-only `node -e`) and two backgrounded setup/baseline commands.
   - **Delivery-review `affectedTests` falling back to `full_suite`:** `delivery-execution.ts:1294-1338` repeatedly fell back to `selectionRung: "full_suite"` / `executedScope: "full_test_script"`, pulling non-test `.superpowers/sdd/**/*.md` / `.spec.json` paths into `selectedTests` and spending **`~528m`** of mechanical test/probe execution inside reviews.
   - **Outdated `110s` evidence-cap guidance & `90s` `process.run` shell timeouts:** `run_evidence_command` already allows up to `30m` (`maximumTimeoutMs = 1_800_000` in `evidence-tools.ts:150`, default `120_000`), yet Architect guidance (`#1575`, `#1850`, `#2033`) repeatedly told workers the evidence harness cancels at `~120s`, driving workers to run tests via `process.run` (capped at `90s`, `shell-session.ts:26`) and manual `.dx3/` log-file scripts (`T-DX2c2` hit **3** `90s` shell timeouts, not 1; `T-DX3` hit **6** `90s` shell timeouts so far).

---

## 1. Classification Matrix: Every ChatGPT Finding & Recommendation

| # | Audit Section & Claim / Recommendation | Classification | Key Evidence & Correction |
|---|---|---|---|
| F1 | **Executive finding:** Principal bottlenecks are planning & verification, not raw model speed | **Partially valid** | True for Phase 1 (`deepseek-flash`) & `T-DX2c2` snapshot (`50.3%` tools vs `46.1%` model), but **reversed** on `T-DX3` (`61.5%` model vs `32.2%` tools) and `T-DX2d` (`43.5%` model vs `29.3%` tools). Build-wide model inference is `1,624.7m` (`27.1h`). |
| F2 | **§1 `T-DX2c2` elapsed & headline metrics through `23:33–23:35`** (`20:58` start, `2h 35m`, `26m 7s` timeout, `6m 34s` rerun, `61s` Architect response, reclaim `22:56:02`) | **Confirmed** | `#1844` `20:58:29 +04`; `#18761->#18762` `1567.1s` (`26m 7s`); `#18847->#18848` `394.4s` (`6m 34s`); `#1847` `22:54:54` -> `#1850` `22:55:54` (`60.4s` ~ `61s`) -> `#1852` `22:56:02`. Full task ended at `#1907` (`275.4m` integrated) / `#1911` (`281.3m` accepted). |
| F3 | **§1 Verified test timeline (all 9 rows `22:10`–`23:32`)** | **Confirmed** | Matches `evidence.sqlite` `ev#1458`–`ev#1466` & `tool-ledger.sqlite` `#18703`–`#18858` within `0.1s` (`111.6s`, `123.3s`, `62.4s`, `85.0s`, `1567.1s`, `46.2s`, `394.4s`, `293.9s`, `97.1s`). |
| F4 | **§2 Test hang escalation, Architect guidance & suspected teardown cause** | **Confirmed** (+ root cause now proven) | Escalation `#1847` and guidance `#1850` accurately summarized. Independently proven root cause: `ExecTaskHost.withRuntime` threw `AggregateError` (`#18784`, `#18792`) on fault-injected blocked cleanup while an in-process retained binding/lock kept `node --test` alive until 25m timeout (`#18795`, `#18797`, `#18809`). |
| F5 | **§3 `T-DX2c2` tool execution breakdown through `23:35`** (`177` completed, `78m 46s` union, per-tool counts/durations) | **Confirmed** | Exact match to SQLite: `177` completed (`23:35:00` cutoff; `178th` start was `ev#1468` at `23:35:09`), union `4726.0s` (`78m 46s`), `run_evidence_command` `47.57m` (10), `process.run` `19.98m` (112), `process.read_output` `9.20m` (20), `process.start` `45.3s` (11), `git.commit` `43.3s` (1), `process.signal` `22.6s` (7), `fs.patch` `9.0s` (2), `ask_architect` `0.5s` (1), `fs.read` `0.2s` (11), `artifact.read` `0.0s` (2). |
| F6 | **§3 `process.run` limit count:** *"Eight non-evidence `process.run` calls exceeded 60s; one hit the 90s shell-session limit"* | **Incorrect** (count of 90s timeouts) | `>60s` count = **8** (Confirmed), but **3** hit the 90-second limit (`Command exceeded 90000 ms`), not 1: `#18705` (`94.2s`), `#18817` (`110.0s`), `#18833` (`103.1s`). |
| F7 | **§3 & §9 Model inference observability:** *"`budget.sqlite` not sufficient on its own to establish model inference time"* | **Incorrect** | `budgeted-model.ts:68-145` records exact `budget.reserved` -> `budget.settled` around `model.complete()`. Measured `T-DX2c2` through `23:35`: **`72.20m`** (`46.1%`, 165 calls, `\$18.40`); `model ∪ tool` = `150.97m` (`96.5%`), leaving `5.53m` (`3.5%`) for guidance + orchestration. |
| F8 | **§4 Remaining serial DAG (`T-DX2c2 -> ... -> T-SB9`, 9 blocked)** | **Confirmed** (wider than reported) | Confirmed in `plan rev-15` (`#1793`), and in fact **all 22 tasks** (`T-SB1` through `T-SB9`) form a strict width-1 serial chain (`0.0m` ever spent at concurrency ≥ 2). |
| F9 | **§4 Worker capacity & provider health:** *"Four slots, 25% utilization, provider health reported good"* | **Partially valid** | `configuredMax = 4` (`#1546`, `MAX_WORKERS = 4`), but `google` was in **`cooldown` (`consecutiveFailures: 3`) since `#1625` (`13:04 +04`)** from depleted credits (`sessions.sqlite #14863`). Healthy worker-provider capacity at `23:35` was **3, not 4**. |
| F10 | **§5 Candidate parallel workstreams (`DX2d`, `DX3`, `DX4`, `DX5a`, `SB6`, `SB8`)** | **Partially valid** | `T-SB8` vs `T-SB6` and `T-DX5a` vs `T-DX4` are genuinely parallelizable with narrow write scopes + frozen contracts; `T-DX2d` and `T-DX3` had genuine shared-surface/semantic coupling (`solo-task-exec-host.ts`, `T-DX2R` review gate). Broad `writableSurfaces` globs (`runner-v2/test/**`) also block admission (`findClaimConflict`). |
| F11 | **§6 Historical task elapsed durations & commit `8dfe8aa2` diff stats** | **Confirmed** (needs active/pause & outcome context) | All 6 durations (`467.7m`, `176.6m`, `157.0m`, `117.7m`, `69.1m`, `61.4m`), run counts, and `d1bf3f28..8dfe8aa2` (`12 files, +772/-17`, `246` lines in `solo-task-exec-recovery.test.ts`) match exact SQLite/Git. Context: `T-DX2` had `150.1m` of run pauses; `T-DX2b` had 3 `read_only_stall` suspensions; `T-DX2c2` later rejected at `#1874` and finished at `275.4m` (`17ae4c0c`, `13 files, +828/-44`). |
| R1 | **P0: Stream evidence-command output in real time** | **Confirmed** | Feasible via `execution-host.ts` / `evidence-tools.ts`; preserves fail-closed artifact hashing while exposing live progress & pre-timeout failure visibility. |
| R2 | **P0: Separate implementation deps from integration deps** | **Partially valid** | Feasible only if paired with narrow per-task `writableSurfaces` (otherwise `findClaimConflict` still serializes), frozen interface contracts, and mandatory post-rebase re-verification + independent review before integration. |
| R3 | **P0: Detect hung test processes after tests finish** | **Confirmed** (fail-closed constraint) | Feasible by watching test-runner completion summary + open-handle quiescence watchdog, **strictly failing closed** (`hung_after_tests_completed` with diagnostics, never turning a teardown hang into a pass). |
| R4 | **P1: Critical-path optimizer during architectural planning** | **Confirmed** | Low-risk planning/coverage-review lint flagging width-1 chains and wildcard `writableSurfaces` (`runner-v2/test/**`) before plan authorization. |
| R5 | **P1: Auto-choose async execution for long tests** | **Partially valid** | `run_evidence_command` ALREADY supports up to `30m` without shell-session 90s limits. Better fix: stream `run_evidence_command` + fix outdated Architect `110s` guidance + auto-escalate/warn on `process.run` test commands rather than breaking evidence recording. |
| R6 | **P1: Shard independent integration tests** | **Partially valid** | High Windows isolation risk for `solo-task-exec-*` (Windows Jobs, process-birth probes, locks, git worktrees). Safe only for explicitly tagged stateless/isolated unit suites; do not auto-shard stateful process-ownership tests. |
| R7 | **P1: Route independent debugging subtasks to idle workers** | **Partially valid** (low ROI / high risk) | `subagent-tools.ts` already exists and hit `turn_limit` 3× on `T-DX2` (`#13653/#13765/#13848`). Delegating stateful worktree debugging risks context loss & stale diagnoses; fix root causes (`read_only_stall`, streaming evidence, stale-submit guard) first. |
| R8 | **P2: Cache evidence by exact source & env fingerprints** | **Partially valid** (already built, 0% hit rate) | **Already implemented** in `command-evidence-reuse.ts` + `one-shot-command-executor.ts:290-334`, but achieved **`0 / 1,572` hits** due to `npx`/`npm` exclusion, literal `workingDirectory` key, and verifier/boundary exclusion. Fix the existing cache rather than rebuilding it. |
| R9 | **P2: Build Performance Inspector dashboard** | **Confirmed** | High feasibility, zero safety risk. `/v2/builds/:runId/observability` (`control-server.ts:972`, `build-observability.ts`) already exists; extend with read-only SQLite rollups for inference vs tools vs reviews vs pauses vs DAG width. |

---

## 2. Deep Dive: `T-DX2c2` (Complete Lifecycle & Proven Root Causes)

ChatGPT's snapshot ended around `2026-12-01 23:35 +04` (`156.5m` elapsed). Following `T-DX2c2` to acceptance (`#1911`, `2026-12-02 01:39:49 +04`) reveals **two distinct defects** and **`124.8m` of post-snapshot review/rejection/rework time**:

### 2.1 Complete `T-DX2c2` Timeline (`281.33m` total)

| Stage | Events (Dubai UTC+4) | Wall Time | Verified Details |
|---|---|---:|---|
| Attempt 1, `gen:1` | `#1844` `20:58:29` -> `#1847` `22:54:54` | `116.4m` | Implemented C4 owner-dead recovery (`exec-owner.json`, `inspectProcessBirth`, `ExecutionHostRunBinding.ownerDead`, `SoloTaskRuntime.recoverOwnerDead`). Hit 25m evidence timeout (`#18761->#18762`, `1567.1s`) on `solo-task-exec-recovery.test.ts`; reached turn limit, asked Architect (`#1847`). |
| Architect Guidance 1 | `#1847` `22:54:54` -> `#1850` `22:55:54` -> `#1852` `22:56:02` | `1.1m` | Architect answered in **`60.4s`** (`#1850`); reclaim followed `8s` later (`#1852`). |
| Attempt 1, `gen:2` | `#1852` `22:56:02` -> `#1854` `23:39:46` | `43.7m` | Isolated failing test (`#18776`, `#18784`, `#18792`), fixed `withRuntime` cleanup retention & child-process fixture (`#18795`, `#18797`, `#18809`), passed recovery suite in `394.4s` (`#18847->#18848`), failed combined suite in `293.9s` (`#18849->#18850`, 1 failure in `solo-task-exec-host`), reran `solo-task-exec-host` in `97.1s` (`#18857->#18858`), submitted `8dfe8aa2` (`#1854`). |
| Delivery Review 1 (`delivery:T-DX2c2:1:1`, `mai-code-2`) | `#1857` `23:40:33` -> `#1871` `00:31:25` | `50.9m` (`7.2m` paused + `43.6m` active) | Hit transient `git worktree` timeout pause (`#1862` `23:43:09` -> `#1866` `23:50:22`, `7.22m`). Reviewer's combined affected-scope suite (`selectionRung: "full_suite"`) **hit the 30-minute limit** after 272 passes (`#1868`, `R-DX2C2-VALIDATION-TIMEOUT`). Also flagged unmapped failing C6c-2 combined run + surviving mutant `native-process-backend.ts:1223: || -> &&` (`#1881`). |
| Architect Rejection 1 | `#1871` `00:31:25` -> `#1874` `00:33:54` | `2.5m` | Rejected Attempt 1 (`#1874`). Diagnosed plausible cause of `solo-task-exec-host` concurrent failure: synchronous `inspectProcessBirth` spawning `powershell.exe` via `execFileSync` (up to 15s) blocking the event loop. |
| Attempt 2 (`worker_T-DX2c2_2`) | `#1886` `00:34:21` -> `#1889` `01:11:25` | `37.1m` | Converted `inspectProcessBirth` to async `osProcessBirthAsync` (`git diff 8dfe8aa2..17ae4c0c`), added pid-guard test killing mutant `1223`, passed all 8 final-tree evidence suites (`ev#1482`–`ev#1489`, recovery suite in `284.9s`!), submitted (`#1889`). |
| Delivery Review 2 (`delivery:T-DX2c2:2:2`, `mai-code-2`) | `#1893` `01:12:26` -> `#1900` `01:31:06` | `18.7m` | Zero findings (`#1897`), satisfied (`#1900`). |
| Approval, Integration & Boundary Check | `#1903` `01:32:44` -> `#1907` `01:33:54` -> `#1909` `01:39:43` -> `#1911` `01:39:49` | `8.7m` | Approved `#1903`, integrated `17ae4c0c` (`13 files, +828/-44`) `#1907`, boundary check (`full_test_script`) took `5.8m` (`#1908`–`#1909`), accepted `#1911`. |

### 2.2 Independently Proven Root Causes on `T-DX2c2`

1. **26m 7s Teardown Hang (`#18761->#18762`):**
   - When `T-DX2c2` isolated `C4 a failed stage on the real binding gives recovery_blocked...` (`#18776`, `#18784`, `#18792`), the test failed in **`48.4s`** with:
     `AggregateError: Exec task ... cleanup failed: Runner resource cleanup is blocked by one or more owned resources. [ExecutionHost run-binding cleanup failed.]`
   - Cause: `ExecTaskHost.withRuntime`'s `finally` block attempted to close the `ExecutionHost` run-binding and threw when the intentionally fault-injected `recovery_blocked` outcome left owned resources unsettled; meanwhile the retained binding/lock lived **in-process** inside the `node --test` runner, holding active handles open so Node.js never exited until `run_evidence_command` hit its `1,500s` (25m) timeout (`1567.1s` including cleanup).
   - Fix (`#18795`, `#18797`, `#18809`): added `retainOnCleanupFailure` + `closeRetainedExecResources()` in `t.after(...)` and moved the blocked-recover owner into the child fixture `runner-v2/test/fixtures/dx2c-exec-owner.mts`, dropping the full recovery suite from `1567.1s` (timeout) to `394.4s` (Attempt 1) and `284.9s` (Attempt 2).
2. **Attempt 1 Rejection & Concurrency Defect (`#1874`, `8dfe8aa2..17ae4c0c`):**
   - Attempt 1 added synchronous `inspectProcessBirth` (`execFileSync("powershell.exe", ...)`), stalling the Node.js event loop during `solo-task-exec-host.test.ts`'s two-concurrent-tasks test (`Portable process launch failed`). Switching to async `osProcessBirthAsync` (`17ae4c0c`) resolved both the concurrency failure and the `solo-task-exec-recovery` slowdown (`394.4s` -> `284.9s`).
3. **Correction to ChatGPT §3 (`process.run` 90s timeout count):**
   - ChatGPT reported *"one hit the 90-second shell-session limit."* SQLite `tool-ledger.sqlite` shows **3** calls exceeded `90,000 ms` before `23:35 +04`: `#18705->#18706` (`22:12:13`, `94.2s`), `#18817->#18818` (`23:11:23`, `110.0s`), and `#18833->#18834` (`23:16:18`, `103.1s`).

---

## 3. Deep Dive: `T-DX3` (78 Pre-Edit Research Turns, Stall-Detection Bypass, & 4 Generations)

`T-DX3` (`aiboard exec` CLI verbs, signal handling, paging, refusal/exit tables) started at `#2028` (`2026-12-02 07:03:52 +04`) on `anthropic:claude-opus-5-5` and had elapsed **`264.00m`** across **4 generations (`gen:1`–`gen:4`, 265 model turns, `\$36.38`)** as of `#2047` (`11:23:40 +04`).

### 3.1 `T-DX3` Time Decomposition (`264.00m` elapsed through `11:28 +04`)

| Component | Measured Time | Share of Elapsed | Count / Cost | Evidence |
|---|---:|---:|---|---|
| **Worker model inference** | **`162.39m`** | **`61.5%`** | `265` calls, `\$36.38` | `budget.sqlite` (`budget.reserved` -> `budget.settled`) |
| — *of which: pre-edit turns `1..78`* | *`83.17m`* | *`31.5%`* | *`78` turns, `\$12.05`* | Before first workspace edit (`#20169`, turn 79) |
| — *of which: `solo-task-cli.ts` authoring turns `79..88`* | *`22.82m`* | *`8.6%`* | *`10` turns, `\$3.39`* | `#20169` -> first `fs.write` (`#20187`, turn 88) |
| — *of which: implementation/debugging/testing turns `89..265`* | *`56.40m`* | *`21.4%`* | *`177` turns, `\$20.94`* | Turns `89..265` (99.3–99.9% prompt-cache hit rate) |
| **Worker tools (non-overlapping union)** | **`84.97m`** | **`32.2%`** | `299` completed calls | `tool-ledger.sqlite` (`process.run`, `process.start`, `process.read_output`, `run_evidence_command`) |
| — *of which: pre-edit tools (81 calls)* | *`~4.8m`* | *`1.8%`* | *`79 process.run`, `2 fs.read`* | Before `#20169` |
| — *of which: 6 `process.run` 90s shell timeouts* | *`~9.8m`* | *`3.7%`* | *6 timed-out shell runs* | `#20228`, `#20352`, `#20414`, `#20436`, `#20512`, `#20540`, `#20618`, `#20626` (8 total by `11:22`, `~13m`) |
| **Architect guidance continuations (3)** | **`8.46m`** | **`3.2%`** | `3` pauses (`375.7s`, `60.2s`, `71.7s`) | `#2030->#2035`, `#2036->#2041`, `#2042->#2047` |
| **Orchestration / checkpointing / idle gaps** | **`8.18m`** | **`3.1%`** | — | `264.00 - (162.39 + 84.97 + 8.46)` |
| **Run pauses** | **`0.00m`** | **`0.0%`** | `0` pauses | Clean Batch 66 Runner run |

### 3.2 Exact Proof of the `read_only_stall` Detection Bypass (`runner-v2/src/agent-loop.ts:1040-1212`)

`DEFAULT_WORKER_READ_ONLY_STALL` (`runner-v2/src/worker-runtime.ts:156`) is `{ warnTurns: 16, suspendTurns: 30 }`, enforced by `trailingUnproductiveTurns` (`agent-loop.ts:1221`) using `isReadOnlyProcessCommand` (`agent-loop.ts:1140-1212`). Executing the **exact `isReadOnlyProcessCommand` function** against all `81` pre-edit tool calls of `T-DX3` (`seq < 20169`, turns `1..78`) proves **why stall suspension never fired**:

- **Max consecutive read-only streak reached: `29`** (literally **1 turn below `suspendTurns: 30`**!).
- **7 exact counter resets** zeroed the streak before any edit occurred:
  1. **Call `#10` (`#20025`, turn 9, after streak = `9`):** `... sed -n '1589p;1588p;1586p' $f | fold -w 400` — `fold` is missing from `READ_ONLY_SHELL_COMMANDS` (`agent-loop.ts:1040-1047`).
  2. **Call `#40` (`#20085`, turn 39, after streak = `29` — 1 turn from suspend!):** `grep ...; sed ...; npm ls tsx 2>/dev/null | head -3` — `npm` is not in `READ_ONLY_SHELL_COMMANDS`, so read-only `npm ls` reset a 29-turn streak to `0`!
  3. **Call `#41` (`#20087`, turn 40, after streak = `0`):** `(npm ci --no-audit --no-fund > /tmp/dx3-npmci.log 2>&1 &) ; sed ...` — backgrounded `npm ci` + redirection `>`.
  4. **Call `#62` (`#20129`, turn 61, after streak = `20`):** `sed ...; (timeout 600 npx tsx --test ... > /tmp/dx3-host-base.log 2>&1; ...) &` — backgrounded baseline test run.
  5. **Call `#67` (`#20139`, turn 64, after streak = `4`):** `for f in runner-v2/src/...` — shell keyword `for` is not handled by `isReadOnlyShellSegment`.
  6. **Call `#68` (`#20141`, turn 65, after streak = `0`):** `node -e 'const fs=require("fs"); ... readFileSync ...'` — read-only `node -e` inspection script returns `false`.
  7. **Call `#69` (`#20143`, turn 66, after streak = `0`):** `for f in ...` — `for` keyword again.

**Historical contrast:** On `T-DX2b`, `read_only_stall` DID trigger **three consecutive times** (`sessions.sqlite #15293`, `#15421`, `#15523`) and once on `T-DX2c` (`#16052`) when the worker stuck to pure `sed`/`grep`/`fs.read`—proving the detector works only when a model happens not to emit `fold`, `npm ls`, `for`, or `node -e`. Meanwhile, `T-DX3` burned **`83.17m` of Opus 5.5 inference and `\$12.05`** (nearly `65%` of `gen:1`'s 120-turn budget) before touching a single line of code.

### 3.3 Why `T-DX3` Needed 4 Generations (`gen:1`–`gen:4`)

1. **Exhausted `gen:1` budget from 78 research turns:** Only 42 turns remained in `gen:1` to write `solo-task-cli.ts`, update `solo-task-exec-host.ts` and `launcher.ts`, write a 50 KB test suite (`solo-task-cli.test.ts`), and debug 4 failing real-flow cases (`#2030`).
2. **Genuine latent DX2 defects exposed for the first time by writing exec tasks:**
   - `soloTaskProjectGit` (`solo-task-sweep-owners.ts`) requested `maxOutputBytes = 64 MiB` (rejected by `createBoundedGitCommandExecutor`'s `3.6 MB` cap) and lacked `-c core.longpaths=true` on Windows (`#2036`, `#2039`).
   - `finishStopped` (`solo-task-runtime.ts`) omitted `baseRevision` from `soloTaskResultBase`, breaking `aiboard exec diff` and `writePatch` (`#2036`, `#2039`).
   - Post-cancel `establishSoloTaskStopProof` / `recordSessionStop` failed to release the active marker after a verified cancel stop, causing `discard` to refuse cancelled tasks (`#2042`, `#2045`, now being fixed in `gen:4`).
3. **Slow per-test execution + 90s shell timeouts:** Each `solo-task-cli` real-flow case takes `1.5–3 min`, repeatedly exceeding `process.run`'s `90s` limit (`8` shell timeouts in `T-DX3`) and forcing manual `process.start` + `.dx3/` log polling (plus 4 self-corrected `process_not_found` errors when the model passed a stale process UUID: `#20232`, `#20358`, `#20428`, `#20502`).

---

## 4. Full-Build Telemetry Decomposition (All 17 Started Tasks & Build-Wide Totals)

### 4.1 Build-Wide Totals (`2026-11-21 20:55 +04` through `2026-12-02 11:28 +04`)

- **Model inference across all roles (`budget.sqlite`, `7,450` settled calls, `\$369.07`):**
  - `worker`: **`980.5m`** (`16.3h`, `5,683` calls, `\$163.15`)
  - `architect`: **`306.1m`** (`5.1h`, `630` calls, `\$173.74`)
  - `delivery` (independent reviewers): **`278.1m`** (`4.6h`, `1,010` calls, `\$32.09`)
  - `coverage` (plan coverage reviewer): **`58.7m`** (`1.0h`, `122` calls, `\$0.00`)
  - `architect-notes`: **`1.3m`** (`5` calls, `\$0.09`)
  - **Total model inference:** **`1,624.7m` (`27.1h`)**
- **Delivery reviews (`39` completed, `#1857` etc.):** **`1,002.8m` wall** = **`196.3m` paused + `806.5m` active** (avg **`20.7m` active/review**). Inside those `806.5m`, reviewer model inference was `278.1m` (`34.5%`) and **mechanical review overhead (worktree setup, `full_suite` affected tests, break-it mutation probes) was `~528m` (`65.5%`)**.
- **Boundary checks (`17` completed):** **`95.7m` wall** (avg **`5.6m`/check**).
- **Review rejections:** **`24` rejections out of `39` `review.decided` events (`61.5%` rejection rate!)**. Top mechanical/preventable rejection drivers:
  - **Stale evidence (submitted tree mismatch):** 4 full rejections (`T-SB2 #520`, `T-SB3 #645`, `T-SB4a #812`, `T-SB7 #1424`).
  - **Surviving mutations (`weakened_obligation`):** 5 repair issues (`T-SB4a #897`, `T-DX2 #1644`, `T-DX2c2 #1881`, etc.).
  - **Unverified criteria / coverage / timeout gaps:** `C1`–`C9` & `missing_coverage` / `missing_failure_mode` (including `R-DX2C2-VALIDATION-TIMEOUT` `#1868`).
- **Concurrency:** `2,928.9m` at `concurrency = 1`, **`0.0m` at `concurrency ≥ 2`**, `12,339.6m` at `concurrency = 0` (reviews, planning, pauses, offline periods).

### 4.2 Per-Task Telemetry Breakdown (First `running` -> `integrated` or Current)

| Task | Elapsed | Paused | Active | Worker Model | Worker Tool Union | Delivery Rev Model | Runs / Rev (Rej) | Boundary | Status |
|---|---:|---:|---:|---:|---:|---:|---|---:|---|
| `T-SB1` | `3213.3m` | `2876.3m` | `337.0m` | `37.1m` (251c, `\$8.12`) | `62.5m` | `16.3m` | `8` / `3` (`2`) | `12.2m` | Accepted |
| `T-SB2` | `474.1m` | `162.3m` | `311.8m` | `28.1m` (321c, `\$0.48`) | `114.7m` | `13.7m` | `3` / `3` (`2`) | `4.7m` | Accepted |
| `T-SB3` | `577.1m` | `281.8m` | `295.3m` | `41.2m` (436c, `\$0.63`) | `64.4m` | `15.7m` | `5` / `5` (`4`) | `3.4m` | Accepted |
| `T-SB4a` | `1267.8m` | `706.3m` | `561.5m` | `55.9m` (625c, `\$0.95`) | `219.7m` | `12.7m` | `7` / `6` (`5`) | `5.2m` | Accepted |
| `T-PROCOBS` | `583.0m` | `341.7m` | `241.3m` | `23.0m` (262c, `\$2.73`) | `51.3m` | `0.8m` | `4` / `1` (`0`) | `6.0m` | Accepted |
| `T-SB4b` | `342.4m` | `112.1m` | `230.3m` | `34.7m` (416c, `\$0.55`) | `106.3m` | `3.9m` | `3` / `3` (`2`) | `4.9m` | Accepted |
| `T-SB5` | `117.7m` | `0.0m` | `117.7m` | `30.2m` (364c, `\$0.44`) | `59.6m` | `1.8m` | `3` / `2` (`1`) | `5.6m` | Accepted |
| `T-SB7` | `5880.7m`* | `52.8m` | `5827.9m`* | `90.7m` (951c, `\$1.44`) | `199.7m` | `7.6m` | `6` / `4` (`3`) | `4.8m` | Accepted |
| `T-DX1` | `61.4m` | `0.0m` | `61.4m` | `14.3m` (147c, `\$0.22`) | `26.4m` | `0.6m` | `1` / `1` (`0`) | `4.8m` | Accepted |
| `T-DX2` | `467.7m` | `150.1m` | `317.6m` | `122.4m` (603c, `\$34.55`) | `114.1m` | `3.0m` | `5` / `3` (`2`) | `5.2m` | Accepted |
| `T-DX2b` | `176.6m` | `0.0m` | `176.6m` | `69.8m` (289c, `\$15.86`) | `45.9m` | `3.2m` | `5` / `2` (`1`) | `8.7m` | Accepted |
| `T-DX2c` | `1053.6m`† | `49.6m` | `1003.9m`† | `60.0m` (156c, `\$10.64`) | `11.4m` | `0.0m` | `2` / `0` (`0`) | `0.0m` | Replanned (`#1807`) |
| `T-DX2c1` | `69.1m` | `0.0m` | `69.1m` | `22.1m` (109c, `\$5.28`) | `22.3m` | `1.6m` | `1` / `1` (`0`) | `8.7m` | Accepted |
| **`T-DX2c2`** | **`275.4m`** | **`7.2m`** | **`268.2m`** | **`84.8m` (250c, `\$21.61`)** | **`106.2m`** | **`2.3m`** | **`2` / `2` (`1`)** | **`5.8m`** | **Accepted (`#1911`)** |
| `T-DX2d` | `220.3m` | `9.3m` | `210.9m` | `91.8m` (180c, `\$19.43`) | `61.9m` | `2.1m` | `2` / `2` (`1`) | `7.4m` | Accepted (`#1978`) |
| `T-DX2R` | `48.3m` | `0.0m` | `48.3m` | `10.7m` (54c, `\$3.36`) | `19.5m` | `1.0m` | `1` / `1` (`0`) | `8.3m` | Accepted (`#2023`) |
| **`T-DX3`** | **`264.0m`** | **`0.0m`** | **`264.0m`** | **`162.4m` (265c, `\$36.38`)** | **`85.0m`** | **`0.0m`** | **`1` (4 gen) / `0`** | **`0.0m`** | **Active (`#2047`)** |

*\*`T-SB7` spans a multi-day unlogged host-offline period between Nov 27 and Dec 1 (`#1296`–`#1383`) without an explicit `run.paused` event. †`T-DX2c` was split via `plan.reconciled` (`#1807`) into `T-DX2c1` + `T-DX2c2` (so its open `integratedAt` is unrecorded).*

**Key takeaway:** In Phase 1 (mostly fast `deepseek-flash`), tools (`2×–4×` inference) dominated active work. Once the crew shifted to `claude-opus-5-5` in Phase 2 (`T-DX2` through `T-DX3`), **model inference (`43%–62%`) equaled or exceeded tool execution (`26%–40%`)**, while delivery review + rejection rework added `~45–90m` on every rejected task.

---

## 5. DAG & Worker Capacity Audit: Necessary Ordering vs Safe Contract-First Parallelism

### 5.1 Actual Capacity & Admission Rules (`runner-v2/src/task-scheduler.ts`, `task-resource-claims.ts`, `build-spec.ts`)

- **Configured cap:** `MAX_WORKERS = 4` (`task-resource-claims.ts:11`), `maxConcurrency = Math.max(1, Math.min(4, crew.workerRuntimeIds.length))` (`build-spec.ts:400`). Crew `#1546` configures 4 worker runtimes: `anthropic:claude-opus-5-5#default`, `chatgpt:gpt-6.2-sol#default`, `github-copilot:mai-code-2`, `google:gemini-4-hydrogen`.
- **Actual healthy provider capacity:** **3** (`google` in `cooldown` since `#1625` due to depleted credits `#14863`; `chatgpt` subject to Subscription Sharing quota limits `#14221/#14429/#14864`).
- **Two independent admission serialization gates in Runner V2:**
  1. **Dependency edges (`plan rev-15` `#1793`):** All 22 tasks form a single width-1 chain (`T-SB1 -> T-SB2 -> T-SB3 -> T-SB4a -> T-PROCOBS -> T-SB4b -> T-SB5 -> T-SB7 -> T-DX1 -> T-DX2 -> T-DX2b -> T-DX2c1 -> T-DX2c2 -> T-DX2d -> T-DX2R -> T-DX3 -> T-DX4 -> T-DX5a -> T-DX6 -> T-SB6 -> T-SB8 -> T-SB9`).
  2. **Writable-surface & shared-resource claim conflicts (`task-scheduler.ts:233-248`, `task-resource-claims.ts:125-135`):** `claimPathsOverlap` conservatively blocks concurrent dispatch whenever two tasks' `writableSurfaces` globs share a nested base (e.g., `runner-v2/test/**`, `runner-v2/src/solo-task-*.ts`, `docs/plans/simple-build-delegate-status/**`) OR share a `sharedResourceClaims` entry (`runner-v2/test/filesystem-mutation-routing.test.ts`). **ChatGPT's audit missed Gate #2.**

### 5.2 Task-by-Task Parallelism Audit (ChatGPT §5 Candidates)

| Workstream | `plan rev-15` Deps & `writableSurfaces` | Verdict | Engineering Rationale |
|---|---|---|---|
| **`T-DX2d`** (Retention/sweeper) | Deps: `[T-DX2c2]`. Writes `runner-v2/src/solo-task-*.ts`, `runner-start.ts`, `runner-v2/test/**`, `filesystem-mutation-routing.test.ts`. | **Genuinely Serial (vs `T-DX2c2`)** | Directly depends on `T-DX2c2`'s `exec-owner.json` + `proveExecOwnerDead` + retained-lock contract and edits the same `solo-task-exec-*.ts` modules. Also gated before `T-DX2R`. |
| **`T-DX2R`** (Independent ownership review) | Deps: `[T-DX2d]`. Writes `docs/runner-v2/dx2-owner-tether-review-2026-11-21.md`. | **Genuinely Serial** | Mandatory independent review over the complete integrated DX2 ownership tree `R = 29ad546b`. Must not be weakened or bypassed. |
| **`T-DX3`** (CLI verbs & args) | Deps: `[T-DX2d, T-DX2R]`. Writes `solo-task-*.ts`, `launcher.ts`, `cli.ts`, `runner-v2/test/**`. | **Partially Parallelizable (Pure Parser/Formatter Split Only)** | CLI parsing/refusal tables/paging (`solo-task-cli.ts`) could start after `T-DX2` contract freeze, **but** real-flow execution in `T-DX3` uncovered 3 deep `DX2` bugs (`soloTaskProjectGit`, `finishStopped.baseRevision`, post-cancel stop proof) that required `T-DX2d` integrated first. Full `T-DX3` could not close in parallel with `T-DX2c2`/`T-DX2d`. |
| **`T-DX4`** (`apply_worktree`, docs, guidance) | Deps: `[T-DX3]`. Writes `solo-task-*.ts`, `change-set.ts`, `runner-v2/test/**`, `AGENTS.md`, `docs/**`, `app/runner-guide/page.tsx`, `app/about/page.tsx`. | **Safe Contract-First Parallel (with Split/Narrowed Surfaces)** | `apply_worktree` patch/journaling logic in a dedicated module (`solo-task-apply.ts`) + user docs can develop in parallel with `T-DX3` once `SoloTaskResultV1` & `ExecTaskHost` contracts are frozen; only wiring into `solo-task-cli.ts` and `filesystem-mutation-routing.test.ts` must integrate after `T-DX3`. |
| **`T-DX5a`** (Self-update, release, shell shims) | Deps: `[T-DX4]`. Writes `runner-v2/src/self-update.ts`, `scripts/release/**`, `public/**`, `runner-v2/test/**`, `docs/runner-v2/guide.md`, `app/runner-guide/**`, `README.md`. | **Safe Parallel vs `T-DX3` & `T-DX4`** | Almost completely disjoint code surfaces (`self-update.ts`, `scripts/release/**`)! Only artificial `runner-v2/test/**` and `docs/runner-v2/guide.md` overlaps tie it to `T-DX4`. Narrowing test globs to exact files unlocks safe parallel execution with ordered integration before `T-DX6`. |
| **`T-SB6`** (Runner HTTP routes) vs **`T-DX4`/`T-DX5a`** | Deps: `[T-DX6]`. Writes `control-server.ts`, `solo-task-*.ts`, `live-model-output.ts`, `runner-start.ts`. | **Safe Parallel After `T-DX3` (if Phase Gate Relaxed)** | Depends on `SoloTaskService`/`SoloTaskRuntime` (already accepted in Phase 1 `T-SB1`–`T-SB7`!), NOT on `T-DX5a` self-update or `T-DX6` CLI verification. Putting `T-SB6` behind `T-DX6` is a pure phase-boundary choice, not a code dependency. |
| **`T-SB8`** (Web UI) vs **`T-SB6`** (HTTP routes) | Deps: `[T-SB6]`. Writes `lib/client/**`, `lib/db/schema.ts`, `lib/orchestrator/engine.ts`, `components/**`, `app/discussion/**`, `scripts/test-simple-build-state.mts`, `package.json`. | **100% Disjoint — Strongest Parallel Candidate** | **Zero source-file overlap** with `T-SB6` (or `T-DX4`/`T-DX5a`!) once `docs/plans/simple-build-delegate-status/SB8.md` is scoped per-task. Can build & unit-test against the frozen §6.4 HTTP route contract in parallel with `T-SB6`, then integrate in order (`T-SB6` -> `T-SB8` -> `T-SB9` end-to-end verification). |

**Bottom line on parallelism:** On the remaining 7 tasks (`T-DX3`..`T-SB9`), **safe contract-first parallel implementation + ordered integration** can run **`T-DX5a` + `T-SB6` + `T-SB8`** concurrently with `T-DX4` (up to 3 concurrent workers matching the 3 healthy providers), keeping `T-DX6` and `T-SB9` as ordered integration & final verification gates.

---

## 6. Feasibility & Architectural Risk Analysis of Proposed Improvements

### 6.1 ChatGPT's 9 Recommendations (Validated Against `runner-v2/src/`)

1. **Stream evidence-command output in real time (P0 — Confirmed)**
   - **Code reality:** `evidence-tools.ts:213-305` runs `OneShotCommandExecutor.execute`, waits until process exit + `verified_empty` cleanup, then hashes stdout/stderr artifacts and returns only a 6 KB / 3 KB tail. Zero live progress reaches the UI or model during a 5–25 min run.
   - **Feasibility:** High. Emit live stdout/stderr chunk events to Runner observability/UI (via existing `activity` channel in `delivery-execution.ts` / `live-model-output.ts`) while keeping final artifact hashing strictly post-exit + post-`verified_empty` cleanup.
   - **Architectural risk:** Low if live chunks are strictly **observability-only** (never treated as durable evidence or substituted for post-exit artifact hashes).
   - **Evidence-based impact:** Would have surfaced `T-DX2c2`'s `48.4s` failure (`#18784`) immediately rather than waiting `25m` (`1567.1s`) in the dark.

2. **Separate implementation dependencies from integration dependencies (P0 — Partially valid)**
   - **Code reality:** `TaskScheduler` (`task-scheduler.ts:229-248`) checks `dependencies` for *dispatch* readiness AND `findClaimConflict` over `writableSurfaces`. Separating `implementationDependencies` (required before worker dispatch) from `integrationDependencies` (required before `integration-manager` merge + boundary check) requires **both** schema support in `planning-contracts.ts` AND narrow per-task `writableSurfaces` (e.g., `runner-v2/test/solo-task-apply.test.ts` instead of `runner-v2/test/**`).
   - **Architectural risk:** **Medium-High.** If a parallel worker integrates onto a moved `integrationRevision`, its submitted evidence tree (`workingTreeIdentity.treeId`) becomes stale relative to the rebased tree. Must require mechanical rebase + fresh final-tree verification + independent review on the rebased tree before integration—never waive fresh-tree evidence.
   - **Evidence-based impact:** Could overlap `2`–`3` independent streams (`T-DX4` / `T-DX5a` / `T-SB6` / `T-SB8`), bounding wall-clock reduction on parallelizable phases to **35–55%** (capped by `min(healthyProviders=3, DAG width)` and serial integration/boundary checks).

3. **Detect hung test processes after tests finish (P0 — Confirmed with strict fail-closed constraint)**
   - **Code reality:** `T-DX2c2` (`#18761->#18762`) wasted **`~20 min`** idling after `node --test` printed all test results because an open handle kept the process alive until `1,500s`.
   - **Feasibility:** Medium. Detect Node test-runner completion markers (e.g., TAP `1..N` / `ℹ duration_ms`) followed by a bounded quiescence grace period (e.g., `15–30s` with zero new stdout/stderr), then terminate through the **existing managed process host** (preserving `verified_empty` Job/tree cleanup proof) and attach diagnostics (`--why-is-node-running` / open-handle summary if available).
   - **Architectural risk:** **High if mishandled.** Must **ALWAYS fail closed** (`exitCode: null`, `outcome: "hung_after_tests_completed"`, `isError` / non-zero evidence result) and **NEVER** coerce a hung teardown into `exitCode: 0`, because a leaked handle in production code (like a retained lock or unclosed host) is a real bug!
   - **Evidence-based impact:** On `T-DX2c2`, would have cut `#18761` from `26.1m` (`1567.1s`) to `~7–8m`, saving **`~18–19m`** (`11–12%` of Attempt 1 elapsed time).

4. **Critical-path optimizer during architectural planning (P1 — Confirmed)**
   - **Code reality:** `planning-review.ts` checks requirement coverage, not DAG width or unnecessary wildcard write claims. That allowed 15 consecutive plan revisions (`rev-1`..`rev-15`) to stay strictly width-1.
   - **Feasibility:** High. Add a deterministic mechanical DAG diagnostic (`criticalPathDepth`, `maxWidth`, `wildcardSurfaceCollisions`) surfaced to both Architect and Coverage Reviewer before `planning.plan_ready`.
   - **Architectural risk:** Low (advisory/lint gate; Architect retains semantic authority).

5. **Automatically choose asynchronous execution for long tests (P1 — Partially valid)**
   - **Code reality:** `run_evidence_command` ALREADY supports `timeoutMs` up to `1_800_000` (`30m`, `evidence-tools.ts:150`). The actual `90s` failures (`3` in `T-DX2c2`, `8` in `T-DX3`) happened in **`process.run`** (`SESSION_MAX_TIMEOUT_MS = 90_000`, `shell-session.ts:26`), exacerbated by outdated Architect guidance (`#1575`, `#1850`, `#2033`) telling workers that the evidence harness cancels at `~120s` (confusing `defaultTimeoutMs = 120_000` with `maximumTimeoutMs = 1_800_000`).
   - **Feasibility & better design:** Do **not** silently convert `run_evidence_command` into detached async `process.start` (which breaks single-record atomic working-tree/artifact evidence capture). Instead: (a) update worker/Architect prompts to pass explicit `timeoutMs` on `run_evidence_command` (e.g., `600_000`) and reserve `process.start` for daemons; (b) warn/reject long test invocations (`tsx --test`, `npm test`) inside `process.run` or stream `run_evidence_command`.
   - **Evidence-based impact:** Eliminates `~13m` of wasted `90s` shell timeouts on `T-DX3` and `~5m` on `T-DX2c2`, plus avoids manual `.dx3/` log-file + `process.read_output` polling loops (`9.2m` in `T-DX2c2` snap, `12.2m` full).

6. **Shard independent integration tests (P1 — Partially valid)**
   - **Code reality:** `runner-v2/test/solo-task-exec-*.test.ts` spawn real Node/PowerShell subprocesses, Windows Job objects, OS process-birth probes, SQLite WAL files, and nested Git worktrees (`--test-concurrency=1` is mandatory inside these files for isolation; `T-DX2c2` Attempt 1 failed precisely from Windows subprocess contention!).
   - **Feasibility:** Medium, **strictly opt-in via explicit manifest/tag** (e.g. `aiboard-validation.json` parallelizable pure-unit shards vs serial process-ownership shards). Never auto-shard stateful process-ownership/fencing suites on Windows.
   - **Architectural risk:** **High** if unguarded—false flakiness and Windows Job/handle contention would increase rejections rather than reduce them.

7. **Route independent debugging subtasks to idle workers (P1 — Partially valid / Low priority)**
   - **Code reality:** Worker subagents already exist (`runner-v2/src/subagent-tools.ts`), and in `T-DX2` Attempt 2 all 3 spawned debugging subagents suspended on `turn_limit` (`sessions.sqlite #13653`, `#13765`, `#13848`).
   - **Architectural risk:** Medium—re-priming a fresh worker with 300k tokens of task context costs full cache write (`~\$1.20+` per subagent) and risks divergent mental models. Only worthwhile for strictly read-only isolated log/bisect analysis after P0/P1 fixes land.

8. **Cache evidence using exact source and environment fingerprints (P2 — Partially valid; ALREADY EXISTS at 0% hit rate)**
   - **Code reality:** `runner-v2/src/command-evidence-reuse.ts` + `one-shot-command-executor.ts:290-334` ALREADY implement SHA-256 `commandReuseKey` over `tree.treeId`, `executable`, `arguments`, `workingDirectory`, `timeoutMs`, `environmentDigest`, `lockfileDigest`, `runtime.executableDigest`, and `executionContext`. Yet across **`1,572` command records**, **`reused_from = 0` (`0.0%`)** and only **`1`** record had an `executionSnapshot.key`.
   - **Why it missed:** (a) `commandReuseKey` requires `environment.runtime.kind === "node" && versionSource === "runner_node_same_executable"`, excluding `1,189` (`75.6%`) `npx`/`npm`/`git` commands; (b) it hashes absolute `workingDirectory` (so worker worktree vs reviewer worktree vs verification worktree NEVER match even on identical `tree.treeId`!); (c) `one-shot-command-executor.ts:290` excludes delivery-review and boundary runs.
   - **Feasibility & safety constraint:** Fixing relative-to-repo `cwd` normalization + resolved `node` binary identity for `npx`/`npm` scripts within a verified clean tree can unlock safe reuse for deterministic build/typecheck/lint commands (`typecheck:runner-v2`, `lint`, `bundle-closure`), while keeping **`freshExecution: true` mandatory** for independent delivery-review verification of changed ownership tests so review independence is never weakened!
   - **Evidence-based impact:** `T-DX2c2` ran `typecheck:runner-v2` (4×, `~4.6m`), `bundle-closure` (4×, `~2.3m`), `filesystem-mutation-routing` (3×, `~2.5m`); build-wide `1,572` command records include hundreds of repeated typecheck/lint/closure runs on unchanged trees, saving `~3–6m` per task where trees don't change between runs.

9. **Build Performance Inspector / Telemetry Dashboard (P2 — Confirmed)**
   - **Code reality:** `/v2/builds/:runId/observability` (`control-server.ts:972`) and `build-observability.ts` already project planning, safety, and verification views; `budget.sqlite`, `tool-ledger.sqlite`, `evidence.sqlite`, and `scheduler.sqlite` already hold every timestamp needed.
   - **Feasibility:** High, zero safety risk. Add a read-only `performance` projection exposing: inference vs tool vs review vs boundary vs pause time per task; live DAG width & blocked-task count; `read_only_stall` streak / pre-edit turn count; `evidence` reuse hit rate; rejection-reason histogram.

### 6.2 Four High-Impact Improvements Missed by ChatGPT's Dec 1 Audit

| # | Missed Bottleneck (Proven in SQLite) | Concrete Fix | Safety Impact | Evidence-Based Saving |
|---|---|---|---|---|
| **M1** | **`T-DX3` `read_only_stall` bypass:** `78` pre-edit turns (`83.17m` inference, `\$12.05`) reset 7× by `fold`, `npm ls`, `for`, read-only `node -e` (`agent-loop.ts:1040-1212`). Also 3× `read_only_stall` on `T-DX2b`. | (a) Add `fold`, `npm ls/view/explain`, read-only `for` loops over read-only bodies, and check `git status --porcelain` / workspace mutation hash for actual file progress; (b) add a **cumulative turns-before-first-edit** budget (warn at `20`, escalate/require edit plan at `35`) independent of shell-command classification. | Zero (improves efficiency without touching fencing/ownership). | Would have capped `T-DX3`'s `83.2m` pre-edit phase to `~20–30m` (saving **`~50–60m`** and **`~\$7–\$9`** on `T-DX3` alone, plus avoiding `gen:1` exhaustion). |
| **M2** | **`61.5%` review rejection rate (`24/39`)**, including 4 full rejections purely for **stale evidence** (`#520`, `#645`, `#812`, `#1424`), wasting `~25–48m` review + full rework each. | Add a mechanical **pre-submit tree-freshness gate in `submit_task`**: compute `submittedTreeId` and immediately reject `submit_task` in `<5s` (returning exact stale criterion IDs) if any criterion-mapped evidence record's `workingTreeIdentity.treeId !== submittedTreeId` (unless explicitly exempted). | **Strengthens** evidence integrity while keeping worker in the same session/cache! | Saves **`~30–60m` per avoided stale-evidence rejection** (`~2–3.5h` across the 4 observed stale rejections). |
| **M3** | **Delivery review `affectedTests` falling back to `full_suite`** (`delivery-execution.ts:1294-1338`), consuming `~528m` mechanical review execution and timing out at `30m` on `T-DX2c2` (`#1868`). | Fix `projectInventory` / `computeAffectedTests` (`affected-tests.ts`) to exclude non-test `.superpowers/**`, `*.md`, `*.spec.json` artifacts from `fullSuiteTests` and wire TypeScript module-graph import resolution for `runner-v2/src/*.ts` -> `runner-v2/test/*.test.ts` so `module_graph` rung actually hits instead of falling back to `full_suite` (keeping `full_suite` for final verification & explicit mandates). | Preserves fail-closed widening whenever import graph is incomplete or high-risk config changes occur. | Cuts typical `20.7m` active delivery review mechanical test phase (`~13.5m` avg) by **30–60%** on scoped changes (`~4–8m`/review, **`~2.5–5h`** across 39 reviews) and prevents 30m review timeouts (`#1868`). |
| **M4** | **`subprocess-runtime.sqlite` bloat (`2.03 GB`, `39,201` rows, `32,845+` `run-git:*` rows)** storing duplicate `output.tail` blobs up to `630 KB` twice per row, causing `~75s` cold Runner startup & observability spikes. | Deduplicate `output.tail` out of `mutations[]` for settled `verified_empty` rows and cap/archive settled `run-git:*` records once proven empty. | Preserves full integrity/HMAC for all active/unsettled & non-empty records (requires independent ownership review). | Cuts cold restart recovery from `~75s` to `<5s` and shrinks DB footprint by **>85%**. |

---

## 7. Prioritized Actionable Roadmap (Measurable Acceptance Criteria & Evidence-Bounded Estimates)

| Priority | Action | Target Modules | Measurable Acceptance Criteria | Evidence-Based Speedup Estimate |
|---|---|---|---|---|
| **P0-1** | **Pre-submit stale-evidence & tree-match guard in `submit_task`** | `runner-v2/src/worker-tools.ts`, `submission-scope*.ts` | 100% of submissions with any criterion-mapped evidence `treeId !== submittedTreeId` are refused mechanically in `<5s` before releasing worker claim; 0 stale-evidence review rejections in regression suite. | Saves **`30–60m`** per prevented stale rejection (`2–3.5h` on observed Build). |
| **P0-2** | **Harden `read_only_stall` with real workspace-mutation tracking + pre-edit turn cap** | `runner-v2/src/agent-loop.ts`, `worker-runtime.ts` | Replay of `T-DX3` turns `1..78` triggers warning by turn `20` and escalation/suspend by turn `35` despite `fold`, `npm ls`, `for`, `node -e`; verified on `agent-loop.test.ts`. | Saves **`50–60m`** (`~20%`) and **`\$7–\$9`** on research-heavy tasks like `T-DX3`. |
| **P0-3** | **Stream `run_evidence_command` output live + fail-closed post-test hang watchdog** | `runner-v2/src/evidence-tools.ts`, `execution-host.ts`, `one-shot-command-executor.ts` | Live stdout/stderr chunks visible in UI/observability within `2s`; a test fixture that prints TAP completion then leaks an open timer/handle terminates fail-closed (`hung_after_tests_completed`, `cleanup: verified_empty`) within `30s` of completion instead of hitting `1,500s` timeout. | Saves **`18–19m`** (`~12%` of task) per hung test suite; immediate failure visibility. |
| **P0-4** | **Fix `affected-tests.ts` inventory & module-graph selection for delivery reviews** | `runner-v2/src/affected-tests.ts`, `delivery-execution.ts` | `projectInventory` excludes `.superpowers/**` and non-executable `.md`/`.json` files; scoped changes in `runner-v2/src/*.ts` resolve via `module_graph` rung with verified completeness instead of falling back to `full_suite`; fail-closed widening preserved on config/barrel/unknown changes. | Saves **`4–8m`/review** (`~2.5–5h` across 39 reviews) and prevents `30m` `R-DX2C2-VALIDATION-TIMEOUT` rejections. |
| **P1-1** | **Separate `implementationDependencies` vs `integrationDependencies` + narrow `writableSurfaces` + planning critical-path lint** | `runner-v2/src/planning-contracts.ts`, `task-scheduler.ts`, `planning-review.ts` | Planning review emits width/critical-path/wildcard-surface diagnostics; disjoint tasks (e.g., `T-SB6` + `T-SB8`, or `T-DX4` + `T-DX5a`) achieve `concurrency ≥ 2` in scheduler integration tests while `integration-manager` merges in strict `integrationDependencies` order with fresh post-rebase verification + independent review. | **`35–55%` wall-clock reduction** on parallelizable multi-stream phases (bounded by `min(healthyProviders, DAG width)`). |
| **P1-2** | **Fix Architect/worker `timeoutMs` guidance & guard `process.run` against >90s test runs** | `runner-v2/src/agent-prompts.ts`, `shell-session.ts` | Prompts accurately state `run_evidence_command` supports up to `30m` (`timeoutMs` param) and `process.run` is `90s`; `process.run` detects test-runner timeouts and directs model to `run_evidence_command` with `timeoutMs`. | Eliminates **`5–13m`/task** of repeated `90s` shell timeouts & `.dx3/` polling boilerplate. |
| **P1-3** | **Fix existing `command-evidence-reuse.ts` cache (`0%` -> safe deterministic hits)** | `runner-v2/src/command-evidence-reuse.ts`, `one-shot-command-executor.ts` | Deterministic read-only checks (`typecheck`, `lint`, `bundle-closure`) keyed by repo-relative `cwd` + resolved Node/tool digest achieve `>50%` reuse on repeated identical `tree.treeId` runs; independent delivery reviews retain `freshExecution: true` for changed ownership suites. | Saves **`3–6m`/task** on repeated unchanged-tree checks without weakening review independence. |
| **P2-1** | **Extend `/v2/builds/:runId/observability` with Build Performance Inspector** | `runner-v2/src/build-observability.ts`, `control-server.ts`, Web UI | Endpoint returns per-task and run-wide breakdown of model inference (`budget.sqlite`), non-overlapping tool time (`tool-ledger.sqlite`), delivery review & boundary duration, pause time, DAG width, provider health capacity, and evidence reuse rate in `<200ms`. | Indirect (enables immediate detection of regressions like `0%` reuse, `cooldown` providers, or width-1 plans). |
| **P2-2** | **Compact settled `subprocess-runtime.sqlite` records (with independent ownership review)** | `runner-v2/src/subprocess-runtime.ts`, `durable-process-store.ts` | Settled `verified_empty` rows drop duplicate `mutations[].output.tail`; DB size drops `>85%` on 30k-row runs and cold Runner startup replay drops from `~75s` to `<5s` while keeping full HMAC/fencing on all active/unsettled rows. | Saves **`~70s` per Runner restart** and reduces RAM/disk pressure (`2.03 GB` -> `<300 MB`). |

---

## 8. Preservation of Standing Safety Invariants

Every P0–P2 recommendation above strictly preserves AIBoard Runner V2's standing rules (`AGENTS.md`):
- **No timeout inflation** to manufacture green runs.
- **No weakening of fail-closed process ownership, Job/tree fencing, or `verified_empty` cleanup proofs** (the post-test hang watchdog explicitly fails closed; any `subprocess-runtime.sqlite` compaction requires an independent adversarial review).
- **No bypassing of independent delivery review or ownership delta review (`T-DX2R`)** (parallel implementation still requires ordered integration, fresh post-rebase verification, and independent review over the final integrated diff).
- **No relaxation of `filesystem-mutation-routing.test.ts`** or project confinement.
