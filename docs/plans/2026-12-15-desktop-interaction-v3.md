# Desktop Interaction V3 (Windows)

Extends Desktop Accessibility V2 without changing existing coordinate or paste contracts.

## Operations

- `desktop_move`: coordinates or a fresh one-use elementId; moves without clicking, verifies cursor position and target window.
- `desktop_drag`: left-button drag between two physical coordinate pairs in the same foreground window, 8–2000 pixels. Checks both endpoints and every raster step of the straight path against native window root. After authorization and cursor positioning, queues mouse-down, bounded absolute virtual-desktop moves, mouse-up in one SendInput batch. No separate remotely held button state. Partial acceptance triggers immediate best-effort release and failure, not a retryable success. Windows can refuse cleanup or an app can change during a queued gesture; inspect before another action. Cross-window drag and timing-sensitive/OLE drag behaviors are not guaranteed.
- `desktop_wait_for`: active_window, text_exists, element_exists, element_enabled, focused_element. Exact accessible label/control type selector; text_exists refers to accessible names, not arbitrary editor contents, browser DOM or screenshots. Polls within 100–4000 ms, default 3000; bounded 200 nodes/depth 8; no focus change or value/text pattern read. Private/password subtrees excluded, known edit values redacted. Reports matched, timedOut, elapsedMs, scanLimited. Timeout is not evidence of absence. Helper startup/provider latency can add to wall time; existing owned-helper deadline remains authoritative. Owner authorization is rechecked each poll.
- `desktop_scroll`: coordinates or a fresh elementId; exact accessibility hit after the final permit.
- `desktop_keypress`: Win key/modifier, F13–F24, Insert, Apps, PrintScreen, Pause, lock keys and numpad. Win shortcuts may change foreground as an intended OS effect. No arbitrary key sequences or duplicate modifiers; full chord in one batch.

## Security and compatibility

Existing owner approval applies to all desktop operations, including waits. Move/drag use durable mutation admission and no automatic replay. Fresh V2 tickets are consumed once across click/move/scroll and remain scoped to a single caller/target. Remote-only, local stdio desktop operations remain disabled. Relay advertises `desktopInteraction: true` only with V2 capability. New operations and new arguments are rejected on old Runners; deploy relay first, then Runner. No change to installed Runner or production services in this implementation.

## Local evidence

- 123 Runner targeted regressions passed (including owned Windows helper and role, policy, admission, private jobs, static adapter checks), typecheck passed.
- 86 relay gateway/device-route tests passed, relay build passed.
- Existing V2 live fixture passed.
- New opt-in `runner-v2/test/desktop-windows-interaction-live.ps1` passed on disposable WinForms: hover without mouse down, 1 down/42 motion/1 up and button released, active-window/name/focus/enabled waits, missing name timeout, element scroll from first line 0 to 9, element hover, F13 received once, outside-window drag refused. No production app input. Win shortcuts were schema-tested, not live-tested to avoid changing the user's system UI.
- Actual Antigravity and direct remote MCP V3 acceptance require deployment and refreshed connector catalog.

## Independent review follow-up

Review found packet interpolation could round differently than raster validation, and wait sibling traversal needed deadline and permit rechecks. Both corrected; exact dispatched coordinates are now checked, and node/child/sibling queries recheck the polling deadline and permit. 33 focused tests and the complete V3 live fixture passed after correction. The relay-first deployment order is mandatory; V3 release must not be dispatched before compatible relay production readiness. V2 release v0.3.30 currently awaits protected signing environment approval.

Final review identified a large virtual desktop normalization edge case. The encoder now chooses an integer in the exact normalized interval and verifies decoded pixel equality before dispatch. The opt-in fixture compiles the actual pure encoder and checks 275,141 roundtrips across representative dimensions up to 65,536; all passed, as did the complete V3 fixture.
