# Native desktop control — Windows-first implementation plan

## Goal

Provide native Runner V2 desktop tools without the third-party Windows MCP dependency. Preserve one platform-neutral tool contract across Windows, Linux and macOS; advertise only capabilities implemented and allowed on the active backend.

## First slice (in progress)

- `runner-v2/src/desktop-contracts.ts`: strict request/result schemas and a backend interface.
- `runner-v2/src/desktop-windows.ts`: bounded, Runner-owned helper execution; authorization checked before launch and again before supplying input.
- `runner-v2/src/desktop-windows.ps1`: Windows window enumeration, identity-based focus, and plain-text clipboard paste, with optional single Enter.
- `runner-v2/test/desktop-contracts.test.ts`: portable schema and fail-closed tests.

The initial backend is deliberately **not yet exposed** as a remote or local MCP tool. The existing screenshot tool is unchanged.

## Planned tool surface

| Tool | Scope |
| --- | --- |
| desktop.windows_list | Window identities and titles, foreground status |
| desktop.window_focus | Focus an observed target, fail if not confirmed |
| desktop.paste_text | Preserve Unicode, tabs, line breaks and braces as data; submission explicitly opt-in |
| desktop.click | Screen or window coordinates with DPI-aware bounds and target checks |
| desktop.keypress | Explicit structured key/modifier chords |
| desktop.scroll | Bounded scroll deltas, explicit direction |
| desktop.window_resize | Move, resize and maximize supported windows |
| desktop.inspect | Platform accessibility tree, focused control and element identities |

Use stable external tool names and backend-neutral argument semantics. Window identities are backend-scoped, not permanent global identifiers. Coordinates are native desktop pixels with monitor origins included. Do not assume the backend supports all operations.

## Admission and lifecycle requirements (before enabling MCP exposure)

1. Register tool definitions in the Runner and relay catalogs, role allowlists, connector mapping, local MCP mapping, and capability negotiation. Inspect packaging so the helper is shipped in the installed Runner.
2. Add explicit desktop policy: never expose host desktop access to project-only, read-only, or restricted nested principals. Listing/inspection can reveal non-project information; treat as desktop access, not ordinary file reads.
3. Require owner approval for external desktop requests, following the existing screenshot approval model. Approvals must identify the operation, intended target and whether submission is requested. Do not put raw pasted text in general diagnostics.
4. Recheck authorization and cancellation at the last-mile boundary, before the owned helper receives arguments. Serialize desktop effects across sessions; bind request identity to the existing durable idempotency and audit mechanisms. A retry after uncertain dispatch must not silently repeat input.
5. Use precise result semantics: dispatch is not content insertion or application acknowledgement. On cancellation/failure after dispatch, preserve unknown-effect evidence rather than reporting no effect.
6. Verify target foreground immediately before input. Extend to focused-control identity and readback where supported; require explicit acknowledgement when reliable content verification is unavailable. Document the unavoidable foreground race between checking and OS dispatch. Do not bypass the OS foreground restrictions or interact with secure desktops.
7. Clipboard handling: first version refuses non-plain-text clipboard formats and restores prior plain text when the clipboard sequence is unchanged. This is not full rich-data preservation or an atomic clipboard transaction; improve ownership/restore semantics before general release. Do not overwrite an externally changed clipboard.
8. Use existing artifact transport for screenshots, with coordinate metadata; no extra tunnel.

## Platform strategy

- Windows: native Win32 window/session checks and STA clipboard helper; UI Automation for richer inspection, input target verification, and editor readback.
- Linux: separate X11 and Wayland capability probes. On Wayland, use supported desktop portals/compositor APIs and explicit user consent; never circumvent platform restrictions. Desktop features must report unavailable when a session cannot support them.
- macOS: Accessibility/Quartz and pasteboard APIs; report missing Accessibility/Screen Recording grants and do not silently request or bypass them.

## Acceptance gates

- Portable contract and permission tests, including unsupported platform, invalid targets and cancellation.
- Windows isolated test editor: multiline Unicode prompt with tabs and braces arrives intact; no Enter when submit=false and exactly one Enter when submit=true; prior plain-text clipboard preserved. Test external clipboard changes, refused rich clipboard, focus change, stale window identities and repeated request IDs.
- Native tool registration and relay parity tests; verify unsupported/restricted principals never reach the backend. Validate result/approval/error redaction.
- Targeted Runner tests and `npm run typecheck:runner-v2`; independent review before deployment. No live application messages as part of automated tests.

## Phase 2 progress — 2026-12-14

Implemented the Windows helper and named native tool definitions for all eight planned operations: windows_list, window_focus, paste_text, click, keypress, scroll, window_resize and inspect. The adapter rejects calls lacking the trusted desktop authorization context. Input schemas are operation-specific and strict; click/scroll use native desktop coordinates and foreground hit-testing; keypress accepts structured chords instead of SendKeys syntax; inspection is bounded and does not request text/value patterns. Approval descriptions include action/target metadata but omit pasted text.

Verification on the Windows development device:
- Eight targeted tests passed; Runner V2 typecheck passed.
- Native helper enumerated 36 windows and identified exactly one foreground window.
- Click, keypress, scroll and resize rejected a stale target without dispatching input.
- Native UI Automation inspection returned three elements with the requested depth bound and truncation flag.
- Live successful paste, click, keyboard, scroll, focus and resize remain unverified. The previous isolated paste fixture was refused because foreground focus could not be acquired.

The adapter is intentionally not registered in an active MCP surface yet. No deploy or commit has been made. Next integration must cover:
- Runner: remote-tool-runtime.ts, remote-approval.ts, remote-connector.ts, role-capabilities.ts and local-stdio-mcp.ts; ensure the trusted desktop control is forwarded and non-root/project-only clients cannot access host desktop.
- Relay (separate D:\repos\aiboard-tunnel repository): packages/relay/src/mcp-tools.ts, mcp-gateway.ts, device-route.ts, dashboard-client.ts and tool-list parity tests. Negotiate backend availability, require external owner approval, classify desktop mutations as durable write effects with idempotency, and ensure read-like desktop inspection also needs approval.
- Confirm the packaged Windows helper is included. Run dedicated isolated successful-input and clipboard recovery tests, including foreground changes, cancellation and uncertain dispatch, before enabling the tools in a release.

## Phase 3 progress — 2026-12-14

Source integration is implemented in the Runner and the separate aiboard-tunnel relay repository. External wire names are desktop_windows_list, desktop_window_focus, desktop_paste_text, desktop_click, desktop_keypress, desktop_scroll, desktop_window_resize, desktop_inspect.

- Runner role surface, governed broker, local stdio, remote connector routing, owner approval summaries and last-mile authorization are wired. Nested local sessions, project-only/read-only policies, disabled shell access and unsupported platforms are denied. Local root exposure is limited by policy, including approval settings.
- Remote desktop requests require approval even when generic command approvals are disabled. Relay desktop tools require devices.write scope, including window enumeration and inspection, and the selected Runner must explicitly advertise desktopControl on Windows. Mutations require an idempotency key and use the existing durable write admission. Errors after possible desktop input dispatch are conservatively classified as unknown outcome.
- Relay validates schemas, conveys the capability in devices_list, accepts desktop approval names, and gives requests the approval lifetime.
- Runner typecheck passed. Targeted Runner suite: 52/52; subsequently the approval suite including a new desktop replay test: 19/19. Relay build passed; targeted relay suite: 83/83.
- New tests cover missing capability, project-only denial, write-scope tool visibility, literal multiline payload and stable retry digest, mandatory approval and exactly-once fake-backend dispatch after approval. They do not establish live clipboard/GUI success.
- Packaging source inspection confirms tracked non-TypeScript files under runner-v2/src are copied into the installed bundle. The new helper must be committed/tracked and the generated release bundle independently checked. The relay must support the new status field before deploying a Runner advertising it.

Remaining gates: isolated live successful input/clipboard restoration test, complete cancellation/unknown-effect integration coverage, independent review, package verification and staged deployment. No commit, release, or live server restart has been performed.

## Phase 4 progress — 2026-12-14 (release blocked)

Native Windows validation uses the opt-in disposable WinForms fixture at runner-v2/test/desktop-windows-live.ps1. It never deliberately sends input to any production application.

- Live Control+A was received exactly once and selected the fixture text; a native click cleared the selection; the resize result was 720x420; Windows accepted scroll dispatch; foreground focus confirmation succeeded. Actual scroll displacement and activation from another foreground window remain unverified.
- Original SendKeys keyboard injection was replaced by a native SendInput batch with explicit accepted-packet count and best-effort partial-release cleanup. The fixture now uses native DPI coordinates.
- Paste was refused because the existing clipboard contains copied file objects. No clipboard contents were replaced. The fixture explicitly returns an incomplete exit code (2) when paste is skipped.
- Replaced the old clipboard read/check/write sequence with a native locked, bounded plain-text format snapshot and conditional restoration. File/rich/unknown clipboard formats remain refused. The native helper compiled and the non-paste live fixture passed after this change. Successful paste/restoration remain unverified. Focused native control is checked before paste and again before optional Enter. An app's consumption of the clipboard is not independently confirmed.
- Four new simulated cancellation/unknown-effect/retry tests passed. Approval suite 23/23. Runner typecheck passed.

### Independent review (Codex, read-only)

Verdict: block release; one P0, seven P1 and four P2 findings.

| Severity | Finding | Phase 4 disposition |
| --- | --- | --- |
| P0 | Durable admission registry omitted all six desktop mutations | Fixed using shared desktop operation list and write-class check. Production adapter regression covers all six and retry deduplication. End-to-end real runtime with injected desktop backend and restart still needed. |
| P1 | Other conversations could read desktop job results | Fixed cross-conversation jobReader exclusion; new regression passed. Same-principal reduced OAuth scope access still needs explicit review. |
| P1 | Literal paste text stored in ledger fingerprint | Fixed for desktop-only fingerprints using SHA-256, preserving legacy evidence formats for other tools. Ledger regression passed. Full sensitive logging audit pending. |
| P1 | Local retry identity resets on reconnect | Open. Need persistent authenticated client identity or disable local desktop effects until safe. |
| P1 | Forced cancellation can bypass clipboard restoration | Open. Need cooperative cleanup and recovery outside the killed helper. Native atomic snapshot alone does not solve this. |
| P1 | Enter can submit incorrect content if insertion is not verified | Open. Prefer separate verified submit or require content-level acknowledgement. |
| P1 | Authorization can expire after stdin while helper waits for mutex | Open. Need ready/authorize handshake or equivalent bounded serialization before dispatch. |
| P1 | Local device policy may be stale after initial pairing | Open. Need authoritative shared policy resolution. |
| P2 | Cleanup verification may be overstated on launch error | Open. Distinguish no input from verified process termination. |
| P2 | Large inspection result can spill to inaccessible local artifact | Open. Need bounded valid JSON or adequate inline result limit. |
| P2 | Availability/Windows identity validation too permissive | Open. Validate helper availability and target before approval; separate support from permission. |
| P2 | Release packaging tracks source files only | Source inspection confirmed; track all required files and add explicit helper archive assertion before release. |

Tests after review fixes: remote-admission + tool-ledger 17/17; remote-jobs 22/23 (new desktop privacy regression passed; one unchanged downstream plugin fixture fails with runtime.remoteExposedServerNames is not a function). No evidence of a production deployment or actual successful live paste. Nothing committed/deployed. Existing Windows MCP untouched.

Before release: resolve remaining P1/P2 issues, rerun successful isolated paste on plain-text clipboard, confirm actual scroll/focus behavior, run affected tests and independent re-review, verify bundle contents, and stage relay before Runner.

## Phase 4 hardening pass — 2026-12-14

- Replaced desktop reuse of the generic Git subprocess executor with a bounded, owned two-way helper protocol. The helper takes its Windows desktop mutex before requesting the payload. Each desktop effect requests a fresh permit; the Runner rechecks policy, authorization and cancellation before allowing it. EOF withdraws further permission. Cancellation allows five seconds for cooperative cleanup before termination. Verified stop evidence is reported only after the kernel proves cleanup. Abrupt process death can still prevent clipboard restoration and remains a release blocker.
- Automatic Enter now requires an initially empty, enabled, non-password editable control supporting UI Automation ValuePattern and exact normalized text readback from the same UIA runtime identity/native focus. The helper checks again after the final permit. Apps without this readback must paste without submission, verify separately, and request Enter separately. Successful live insertion and automatic submission are not yet verified.
- Temporarily disabled all native desktop tools in local stdio MCP (including root sessions) rather than pretending session-scoped retry keys or a stale policy database are durable/authoritative. Remote MCP remains integrated, with owner approval and durable admission. Restore local access only after persistent authenticated retry identity and authoritative policy resolution are implemented. This containment also prevents inaccessible local inspection artifact results.
- Windows backend availability now requires the PowerShell executable and helper file, and invalid Windows handle IDs are rejected before approval and relay routing. Added explicit release-bundle assertions for the three compiled desktop modules and the PowerShell helper. No bundle has yet been built or deployed.
- New focused tests exercise actual Runner-owned Windows enumeration, revoked authorization after helper readiness and after payload, cancellation after effect permission, and unverified cleanup. A real helper test revealed a closeInput/child-exit race, fixed by relying on independently verified kernel cleanup.
- Final targeted results: desktop contract, adapter and protocol 14/14 (including actual Windows owned enumeration); policy, approval, admission and local stdio 48/48; relay gateway/device-route 83/83. Live paste remains blocked by non-plain-text clipboard formats; user data was preserved.
- Remaining: independent clipboard recovery after forced death, live successful multiline paste and submission/clipboard recovery tests, broader same-principal result-scope privacy review, local support design, actual scroll/focus activation tests, independent re-review and release archive verification. Nothing committed, deployed or restarted in production.

## Phase 4 completion pass — 2026-12-14 (release not yet approved)

- Fixed real clipboard ownership bug: synthesized text formats can change the Windows sequence number. Use a unique registered marker and exact text digest under the clipboard lock. Atomically publish a DPAPI CurrentUser-encrypted bounded original-format snapshot before replacing the clipboard. Independent owned recovery runs after failed/cancelled paste and on startup when a previous journal exists. Recovery never blindly restores over unrelated clipboard contents.
- Live disposable editor verified exact multiline Unicode text, tabs/braces, zero Enter for submit=false, exactly one Enter for submit=true, and original clipboard restored in both cases. Standard native Edit/WinForms edit readback uses bounded WM_GETTEXT; other controls require supported writable UIA readback. Forced helper termination followed by independent recovery restored the original clipboard. These successful live tests preceded the final journal digest, restoration flag and ordinal-equality changes; those changes require another opt-in live test with a plain-text clipboard.
- Live keyboard/click/resize passed previously; measured vertical scroll changed first visible line from 0 to 3. Already-foreground focus confirmation passed; two-window activation remains unverified because foreground permission was refused and the interactive desktop became unavailable. No production application was intentionally targeted.
- Clipboard currently includes extra formats; preserved without modification. An experimental expansion to Chromium metadata formats did not pass live validation and was reverted. Plain text/empty clipboard only remains the supported contract.
- Read-only OAuth grants now use a domain-separated Runner principal so they cannot inherit private results from a write-enabled conversation. Relay regression passed. Fixed local stdio policy attachment to shared device database even before pairing; dynamic pairing regression passed. Local desktop access remains disabled pending authenticated stable retry identity and owner approval design.
- Independent Codex re-review cleared remote result access and the earlier authorization handshake issues. It reported three P1 findings: linguistic Unicode equality, interrupted restore deleting backup, and premature verified stop. Applied ordinal string equality, a durable restore flag with exact original-format verification, restart recovery, and stop evidence deferred until required recovery succeeds. A crash between clearing and publishing the marker or during partial restoration can still be ambiguous; retain encrypted backup and refuse further paste instead of overwriting unrelated data. Final changes have not had independent re-review.
- Desktop contracts/adapter/protocol 16/16, including real owned enumeration and two new recovery-order tests. Local stdio 8/8 including pairing regression. Remote jobs 23/23 after correcting the stale plugin fake's missing remoteExposedServerNames method. Relay 84/84. Runner typecheck passed. Earlier policy/admission suite 48/48; not rerun in full after final changes.
- Windows unsigned test bundle 0.0.0 built using a temporary Git index; archive contained all three desktop JS modules and the PS1 helper. Import closure passed. This bundle predates the last review fixes, so rebuild before release. No persistent index changes or publication.
- Remaining release gates: opt-in live paste/crash/partial-restoration tests of final code on plain text; independent re-review of last fixes; real activation test when OS permits; final bundle verification and staged deployment. Local desktop capability deliberately deferred pending durable authenticated local identity, explicit approvals and bounded result support. No commit or deploy.

## Final candidate verification — 2026-12-14

- Full affected Runner regression run: 106/106 (real owned Windows enumeration enabled). Latest focused run after marker-read fix: 16/16; typecheck passed. Relay 84/84 from previous pass (relay source unchanged since).
- Final live disposable editor passed both paste modes (exact multiline Unicode, 0/1 Enter, original clipboard restored), keyboard, click, actual scroll (0 to 3), resize (720x420) and foreground activation from the second fixture despite Windows declining the explicit foreground permission grant. Readback now retries transient unavailable values up to four times, retaining strict target checks and ordinal equality.
- Final targeted independent review found one P1: marker read failure could be mistaken for absence. Fixed with checked clipboard format enumeration and fail-closed reads. The live recovery fixture injected the read failure, proved the encrypted journal retained, injected interruption after original restoration but before journal deletion, then confirmed independent recovery and exact original clipboard. Ambiguous mid-format restoration retains its encrypted backup and refuses further paste; no blind overwrite. No other blocker identified by that targeted review.
- Unsigned Windows bundle and import closure verified before the final marker-read correction; rebuild from the final committed candidate through the release workflow. No local stdio desktop exposure; remote approvals and durable jobs only. This is deliberately Windows-first.
