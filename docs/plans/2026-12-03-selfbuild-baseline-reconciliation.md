# Self-Build Baseline Reconciliation Report (2026-12-03)

**Run ID:** `native-39b8c502-f8ce-4dca-b86b-8fd35e34072b`\
**Live Migration Status:** **COMPLETE & VERIFIED via Trusted Kernel (Option A — 2026-12-03T05:21:40Z, event `#2058`)**\
**Live Run Status:** **PAUSED (never auto-resumed; 0 provider calls; 0 active claims; 0 quarantined blockers)**\
**Live Scheduler `integrationRevision`:** `68d9c3b2e677cee2b5efd3ccf540d4b4a6090657` (advanced from `eff67076bff3f081a6f0f452e1e7ea38f6abc683` / canonical head `96e3c725e56bcec3bba27e3924c6a4ae34a4fad9`)\
**Live Managed Integration Branch & Worktree:** `refs/heads/aiboard/native-39b8c502-f8ce-4dca-b86b-8fd35e340-e6a643a2b0/integration` at `68d9c3b2e677cee2b5efd3ccf540d4b4a6090657` (clean working tree)\
**Local `main` Refs (`D:\repos\aiboard-selfbuild` & `D:\repos\ai-discussion-board`):** Fast-forwarded to **`abc6f2150b598b1336778bd8e178a98c68d1b9cc`** (reviewed sync runtime; in-progress self-build tasks remain properly isolated on the managed integration branch until final verification and handoff)\
**Migrated `T-DX3:attempt:2` Worktree:** `C:\Users\b_a_s\AppData\Local\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80\workspaces\native-39b8c-e6a643a2b0\t-dx3-attemp-f13fc13879` (all 12 dirty files preserved cleanly on `68d9c3b2`, `waiting_guidance`, `t-dx3-c4-recovery-boundary`, `worker_T-DX3_2`)\
**Original `T-DX3:attempt:1` Worktree:** `...\t-dx3-attemp-fb1a9d9367` — **preserved 100% untouched byte-for-byte**

---

## Executive Summary

1. **Phase A — Semantic Two-Parent Merge (`cb3a3062`):**
   - Reconciled all 14 conflicting files (plus `provider-model-factory.ts` leaf extraction and a `37a2ccd2` regression fix in `filesystem-tools.ts`) between the managed integration branch (`96e3c725`, holding all 15 accepted tasks `T-SB1`..`T-DX2R` at `eff67076` + stop snapshot `96e3c725`) and latest `main` (`37a2ccd2`).
   - Independently audited with **`Verdict: APPROVED`** (`262d298b-c244-4769-ad62-ccd771184d46`).

2. **Phase B — Replay Fix + Trusted-Kernel Sync Build with Main + Option A Audited Conflict Overrides (`f0b36d6a`, `76410392`, `abc6f215`):**
   - **`f0b36d6a`**: Fixed a real replay crash at `T-SB2` when replaying the paused self-build's 2,055-event `scheduler.sqlite` on `37a2ccd2` (`isBaselineCurrentForIntegrationRevision` now walks recorded `docsV2` stop-snapshot chains rooted at `integrationRevision`, while still failing closed on stale pre-integration baselines) plus the `filesystem-tools.ts` brand-new file `.env`/`.key` secret-notice fix.
   - **`76410392`**: Implemented narrow owner-authorized `Sync Build with Main` via trusted kernel (`integration.baseline_synced`, atomic `<state>/baseline-sync/` journal, crash rollback & idempotent roll-forward, staged fresh-attempt migration, `projectHandoff`/quarantine/historical/pump refusals, `POST /v2/runs/:runId/build/sync-baseline` HTTP 409/200). Independently audited with **`Verdict: APPROVED`** (`4571e383-7c07-413e-8f7e-7c2b7816141e`).
   - **`abc6f215` (Option A)**: Implemented narrowly scoped, audited `resolvedFileOverrides` on `Sync Build with Main` across `scheduler-store.ts`, `workspace-manager.ts`, `baseline-sync.ts`, and `control-server.ts`:
     - Exact source-blob SHA-256 CAS, target-blob SHA-256 CAS, resolved-content SHA-256 verification, conflict-marker refusal, non-discard guard (`resolvedContentSha256 !== expectedTargetBlobSha256`), tracked-only refusal of untracked paths, canonical non-symlink regular-file checks on both `sourceRoot` and `destRoot`, and an **anti-bypass genuine-conflict proof** (single-file `git apply --3way` must actually conflict before `git checkout --force HEAD -- <relPath>` and writing resolved bytes).
     - Remaining non-overridden tracked diffs apply via `git diff --binary <head> -- . :(exclude)<relPath>` so unexpected conflicts in any other file still fail closed.
     - Only digests + paths (never file bodies) are recorded in the durable journal and `integration.baseline_synced` event; idempotent replay enforces identical override digest fingerprints.

3. **Phase C — Final Reconciled Candidate (`68d9c3b2`), Import-Boundary Audit Fix, Isolated Real Dry Run & Independent Approval:**
   - Merged `abc6f215` cleanly into `reconcile/selfbuild-latest-main` (`14a98143`), then audited and fixed the pre-existing `solo-task-import-boundary.test.ts` omission for DX2c/DX2d (`solo-task-exec-recovery.ts`, `solo-task-exec-retention.ts`, audited DX2c/DX2d direct imports in `solo-task-exec-admission.ts`/`solo-task-exec-host.ts`, and erased type-only chain via `solo-task-handoff.ts`) at **`68d9c3b2e677cee2b5efd3ccf540d4b4a6090657`** with zero boundary weakening (`solo-task-import-boundary.test.ts` **9/9 PASS**).
   - Ran a full isolated real-state dry run against `68d9c3b2` with the two audited Option A overlays (`runner-v2/src/launcher.ts` retaining both `"recover"` and `"exec"` commands/help lines, and `runner-v2/test/filesystem-mutation-routing.test.ts` adding DX3's exact 2 hunks across the CRLF->LF normalization). Inside migrated `T-DX3:attempt:2`: `tsc -p runner-v2/tsconfig.json --noEmit` passed (0 errors), and **32/33** tests passed across `launcher.test.ts`, `owner-process-recovery.test.ts`, `filesystem-mutation-routing.test.ts`, `solo-task-exec-host.test.ts`, and `solo-task-cli.test.ts` (the single failure is `solo-task-cli.test.ts:693` C4 console harness — the exact unfinished `t-dx3-c4-recovery-boundary` guidance item `T-DX3` is paused on).
   - Independent Baseline Sync Safety Reviewer (`4571e383`) audited `abc6f215`, `68d9c3b2` (including `solo-task-import-boundary.test.ts`), and both resolved overlays line-by-line and returned **`Verdict: APPROVED`** with zero blocking defects.

4. **Phase D — Backups, Fast-Forward Local `main`, Live Migration & Cold-Restart Verification:**
   - Saved a complete consistent pre-live backup at `C:\Users\b_a_s\AppData\Local\AIBoard\rollout-backups\pre-live-sync-20261203-090500` (all root SQLite DBs/WAL/SHM/keys, entire `builds/` tree, Git refs of both repos, `T-DX3:attempt:1` status/HEAD, integration worktree HEAD).
   - Fast-forwarded BOTH local `main` refs (`D:\repos\aiboard-selfbuild` and `D:\repos\ai-discussion-board` via clean `D:\repos\aiboard-main-rollout`) from `37a2ccd2` to **`abc6f2150b598b1336778bd8e178a98c68d1b9cc`** (explicitly keeping `main` on the reviewed sync runtime rather than prematurely merging the in-progress self-build integration branch `68d9c3b2`).
   - Executed live `POST /v2/runs/native-39b8c502-f8ce-4dca-b86b-8fd35e34072b/build/sync-baseline` through the real production Runner V2 (`runner-start.ts` at `abc6f215`):
     - First attempt demonstrated live fail-closed CAS rollback (HTTP `409` because Runner V2's isolated worktree checks out `68d9c3b2` with LF line endings rather than Windows CRLF; rolled back staged dir & journal cleanly and recorded `#2056 temp.record_cleared`).
     - After normalizing the two reviewed overlays to exact LF matching `68d9c3b2` (zero semantic change), `POST /build/sync-baseline` succeeded with **HTTP `200`** (`syncId: "owner-option-a-sync-2026-12-03"`, event `#2058 integration.baseline_synced`).
   - Cold-restarted a second Runner V2 instance (`Runner #2`) against the live migrated state to verify startup readiness: clean replay of all **2,058** scheduler events, `status: "paused"`, `integrationRevision: "68d9c3b2e677cee2b5efd3ccf540d4b4a6090657"`, all 15 accepted tasks strictly immutable, `T-DX3` on `attempt: 2` (`waiting_guidance`, `t-dx3-c4-recovery-boundary`, `worker_T-DX3_2`), `owner-recovery` unquarantined (`0` blockers), identical token/cost `usage` (`0` provider calls), and clean shutdown.

---

## Final Commit Map & Ancestry Proofs

| Repository / Worktree | Branch | Commit SHA | Notes |
|---|---|---|---|
| `D:\repos\aiboard-selfbuild` | `main` | `abc6f2150b598b1336778bd8e178a98c68d1b9cc` | Fast-forwarded (`37a2ccd2 -> f0b36d6a -> 76410392 -> abc6f215`), clean (`dirty=0`) |
| `D:\repos\ai-discussion-board` (checked out at `D:\repos\aiboard-main-rollout`) | `main` | `abc6f2150b598b1336778bd8e178a98c68d1b9cc` | Fast-forwarded cleanly via `aiboard-main-rollout` (`dirty=0`); `D:\repos\ai-discussion-board` working tree untouched on `claude/mcp-v2-release` |
| `D:\repos\aiboard-selfbuild-speed-maint` | `feat/sync-build-with-main` | `abc6f2150b598b1336778bd8e178a98c68d1b9cc` | Clean, **APPROVED** (`4571e383`) |
| `D:\repos\aiboard-selfbuild-reconcile` | `reconcile/selfbuild-latest-main` | `68d9c3b2e677cee2b5efd3ccf540d4b4a6090657` | Clean (`cb3a3062 -> 568a21a6 -> 14a98143 -> 68d9c3b2`), **APPROVED** (`262d298b` + `4571e383`) |
| Managed integration branch | `aiboard/native-39b8c502-f8ce-4dca-b86b-8fd35e340-e6a643a2b0/integration` | `68d9c3b2e677cee2b5efd3ccf540d4b4a6090657` | Fast-forwarded via trusted `IntegrationManager.fastForwardToVerifiedBaselineSync` |

### Verified Ancestry Proofs for Live Integration HEAD (`68d9c3b2e677cee2b5efd3ccf540d4b4a6090657`)
All 6 `git merge-base --is-ancestor <commit> 68d9c3b2e677cee2b5efd3ccf540d4b4a6090657` checks exit `0`:
- `96e3c725e56bcec3bba27e3924c6a4ae34a4fad9` (previous managed integration branch + stop snapshot)
- `eff67076bff3f081a6f0f452e1e7ea38f6abc683` (all 15 accepted tasks `T-SB1`..`T-DX2R`)
- `37a2ccd2f0e492afd722bdac907fd2db021359b7` (prior `main` with 18 speed commits + 21 runtime fixes)
- `70ae0d57dc727fdaac9867066f92bacf512cd6a9` (original run baseline ref)
- `76410392a0c07d093a9230720059e98e38ecd893` (Sync Build with Main core)
- `abc6f2150b598b1336778bd8e178a98c68d1b9cc` (current `main` with Option A audited conflict overrides)

---

## Live Migration Record (`#2058 integration.baseline_synced`)

- **Sync ID:** `owner-option-a-sync-2026-12-03`
- **Timestamp:** `2026-12-03T05:21:40.658Z`
- **Actor:** `{"role":"runner","id":"build-runtime"}` (`ownerAuthorized: true`, `authorizedBy: "owner"`)
- **Scheduler Events:**
  - `#2054` `architect.handoff_required` (`2026-12-02T08:25:20.069Z` — Anthropic credit balance pause, preserved)
  - `#2055` `project_docs.handoff_snapshot_committed` (`96e3c725`, preserved)
  - `#2056` `temp.record_cleared` (`2026-12-03T05:12:23.066Z` — live 409 CAS refusal rollback audit)
  - `#2057` `temp.creation_recorded` (`2026-12-03T05:21:29.032Z` — `T-DX3:attempt:2` worktree registration)
  - `#2058` `integration.baseline_synced` (`2026-12-03T05:21:40.658Z` — `eff67076 -> 68d9c3b2`, `status: "paused"`)
- **Accepted Tasks (15/15 Strictly Immutable):** `T-SB1`..`T-DX2R` remain `status: "integrated"` with exact original `integrationRevision` values.
- **Migrated `T-DX3` Provenance:**
  - `attempt`: `1 -> 2` (`assignedWorkerId`: `worker_T-DX3_2`)
  - `workspaceId`: `T-DX3:attempt:1 -> T-DX3:attempt:2`
  - `workspaceBaselineRevision`: `eff67076... -> 68d9c3b2e677cee2b5efd3ccf540d4b4a6090657`
  - `status`: `waiting_guidance` (`guidanceRequestId`: `t-dx3-c4-recovery-boundary`, open)
  - `newWorkspacePath`: `C:\Users\b_a_s\AppData\Local\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80\workspaces\native-39b8c-e6a643a2b0\t-dx3-attemp-f13fc13879`
  - `diffSha256`: `997579947202ad75748bdf55a20d4dacc30d892abb7b2b750f70150fe5b90719`
  - **All 12 Preserved Dirty Files (0 conflict markers):**
    - `docs/plans/simple-build-delegate-status/DX3.md`
    - `docs/runner-v2/filesystem-owner-review-2026-11-21-dx3.md`
    - `runner-v2/src/launcher.ts` *(audited override: source `696eca39...`, target `741d420d...`, resolved `83f9f147...`)*
    - `runner-v2/src/solo-task-cli.ts`
    - `runner-v2/src/solo-task-exec-host.ts`
    - `runner-v2/src/solo-task-exec-views.ts`
    - `runner-v2/src/solo-task-runtime.ts`
    - `runner-v2/src/solo-task-sweep-owners.ts`
    - `runner-v2/test/filesystem-mutation-routing.test.ts` *(audited override: source `20c93f27...`, target `66255d10...`, resolved `be953d2f...`)*
    - `runner-v2/test/fixtures/exec-console-signal.ps1`
    - `runner-v2/test/solo-task-cli.test.ts`
    - `runner-v2/test/solo-task-exec-host.test.ts`

---

## Verification Summary

| Gate | Scope | Result |
|---|---|---|
| Phase A merge reconciliation (`cb3a3062`) | Typechecks, bundle closure, UI inspector/parity tests, 37 Runner V2 test suites, Independent Reviewer (`262d298b`) | **PASS / APPROVED** |
| Phase B core Sync Build with Main (`f0b36d6a`, `76410392`) | Both typechecks, bundle closure, `baseline-sync` (5/5), `filesystem-mutation-routing` (2/2), `contract-first-parallelism` (6/6), `control-server-stop` (1/1), `docs-policy-v2-stop-revision` (18/18), Independent Reviewer (`4571e383`) | **PASS / APPROVED** |
| Option A conflict-override kernel (`abc6f215`) | Both typechecks, bundle closure, `baseline-sync` (7/7 including stale CAS, conflict markers, anti-bypass non-conflict refusal, unexpected 2nd conflict, crash rollback, reopen, idempotency, HTTP 400/200), `filesystem-mutation-routing` (2/2), `contract-first-parallelism` (6/6) | **15/15 PASS** |
| Import-boundary audit fix (`68d9c3b2`) | `solo-task-import-boundary.test.ts` (zero boundary weakening) | **9/9 PASS** |
| Isolated real-state Option A dry run (`68d9c3b2`) | Full 2,055-event copy -> 2,056 events, 15 accepted tasks immutable, all 12 `T-DX3` files migrated, `tsc --noEmit` (0 errors), `launcher` + `owner-process-recovery` + `filesystem-mutation-routing` + `solo-task-exec-host` + `solo-task-cli` inside `T-DX3:attempt:2` | **32/33 PASS** (1 failure is `T-DX3`'s open C4 guidance item) |
| Independent adversarial review (Option A kernel + `68d9c3b2` + both overlays) | Subagent `4571e383-7c07-413e-8f7e-7c2b7816141e` | **`Verdict: APPROVED`** |
| Live Sync + Cold Restart (`abc6f215` -> `68d9c3b2`) | Production `startRunner` -> `POST /build/sync-baseline` HTTP `200` -> clean shutdown -> `Runner #2` cold startup audit -> clean shutdown; live worktree/Git/SHA-256 verification; original `T-DX3:attempt:1` untouched | **100% VERIFIED** |

---

## Backups & Rollback Paths

1. **Pre-live consistent state & ref backup (2026-12-03 09:05):**
   `C:\Users\b_a_s\AppData\Local\AIBoard\rollout-backups\pre-live-sync-20261203-090500`
   (contains all root SQLite DBs/WAL/SHM/keys, entire `builds/` directory, Git refs of both repos, `T-DX3:attempt:1` status/HEAD, integration worktree HEAD).
2. **Pre-reconciliation state & `T-DX3` backup (2026-12-03 00:24):**
   `C:\Users\b_a_s\AppData\Local\AIBoard\rollout-backups\speed-20261203-002435`
3. **Mid-reconciliation Git ref snapshot:**
   `C:\Users\b_a_s\AppData\Local\AIBoard\rollout-backups\reconcile-20261203-023500`
4. **Original `T-DX3:attempt:1` worktree on disk (100% untouched):**
   `C:\Users\b_a_s\AppData\Local\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80\workspaces\native-39b8c-e6a643a2b0\t-dx3-attemp-fb1a9d9367`
5. **Untouched sibling processes:** Remote connector PID 13168 (`--remote` on `D:\repos`) remains running untouched; zero self-build Runner processes left running on port 8787.

---

## Remaining Blockers & Next Launch Instructions (When Owner Is Ready)

1. **Anthropic API Credit Balance (`#2054 architect.handoff_required`):** Resolve Anthropic billing/credits (or explicitly hand off Architect in UI) before resuming.
2. **Open `T-DX3` Guidance (`t-dx3-c4-recovery-boundary`):** `T-DX3` remains in `waiting_guidance` on `attempt: 2` (`68d9c3b2`) with all 12 dirty files preserved, ready for the Architect/owner guidance loop on C4 console-signal recovery once resumed.
3. **Non-blocking startup note:** Runner startup logged `startup-artifact-reachability: Artifact scan byte limit exceeded` (pre-existing due to accumulated self-build artifacts; cleanup is safely retained rather than deleting anything, and does not block startup or builds).
4. **Manual Launch Command (when ready to resume):**
   ```powershell
   npm run runner:v2 -- --project D:\repos\aiboard-selfbuild --state-dir C:\Users\b_a_s\AppData\Local\AIBoard\projects\e513220c7971bc2eca5210439b0d5610569cb18dda664ae7ba8a90a9d1855f80 --port 8787
   ```
   Open AI Board, verify the run loads as `paused` on `68d9c3b2` with 15 integrated tasks and `T-DX3` on `attempt: 2`, and manually resume.
