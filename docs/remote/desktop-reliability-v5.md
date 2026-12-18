# Desktop reliability V5

V5 extends the existing Windows desktop tools; it does not change the default approval posture. Deploy the compatible relay first, then update the Runner. The relay advertises V5 options only when it receives the Runner's desktopReliability capability. Older Runners remain compatible.

## Desktop approval

Inspect the effective policy with aiboard remote --policy. On the Runner machine, use one of the following mutually exclusive options:

- aiboard remote --desktop-disabled: refuse native desktop tools and remote screenshot capture.
- aiboard remote --desktop-always-ask: approve each desktop request.
- aiboard remote --desktop-session: explicitly approve all desktop tools for the current agent conversation. Nothing is granted to another conversation. Grants are memory-only and invalidated by restart, revocation or narrowing of policy.
- aiboard remote --desktop-always-allow: no per-operation approval for this trusted device. This allows access to the interactive desktop, including sensitive content, and should be used only with trusted agents.

Existing installations with no explicit desktop mode retain previous behavior (always ask when shell access is enabled; disabled otherwise). Explicit desktop permissions are independent of shell approvals; read-only, only-here, revocation, leases, foreground checks, clipboard protections and job auditing still apply. Only the local user can change the desktop policy. The relay dashboard displays the current mode and identifies session-wide consent separately from a single command.

## Paste, capture, inspect and errors

desktop_paste_text accepts optional focus=true and submit=true. The Runner focuses the exact observed window, checks the focused editable control, pastes, verifies exact insertion, and conditionally sends Enter, all under the same desktop mutex. It stops without further input if focus or authorization changes or verification fails. Verify the resulting application state separately; this does not prove a downstream application task succeeded.

Snapshots use extended DWM frame bounds in physical pixels and intersect those bounds with the virtual desktop, retaining size and identity checks. Inspection supports depth up to 24 and prioritizes the verified focused ancestry within the element budget.

Desktop execution errors retain a machine-readable runtime code and human-readable detail, not INVALID_ARGUMENT. An uncertain dispatched effect remains uncertain and must not be automatically retried. An agent should inspect actual state before issuing a new command.

## Tests

From runner-v2, run npm run typecheck and the desktop/remote policy and connector suites. On Windows, desktop-windows-bounds.ps1 is a non-interactive native-helper compilation and geometry regression. Run desktop-windows-efficiency-live.ps1, desktop-windows-live.ps1 and desktop-windows-browser-live.ps1 -IsolatedSandbox only in a disposable Windows Sandbox with clipboard redirection disabled. The browser fixture uses a fresh Chromium profile and reports a skip if no browser is installed. No host clipboard or user applications are needed.
