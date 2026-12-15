# Native desktop accessibility v2 (Windows)

## Scope

Extend the existing eight governed desktop operations without changing the paste/submission safety contract. Existing coordinate calls remain valid.

- `desktop_inspect` accepts optional `view: "control" | "raw"` (default control), still limited to depth 0–8 and 1–300 nodes. It reports provider control type, native class and known native role, standard edit state, focus metadata and supported pattern hints. Native focus is separately reported even when the UIA control tree misses the focused child. `exactFocus` compares the provider runtime identity; `nativeFocused` compares the native HWND. The original `focused` is provider-reported and may also be true on containers. Capability booleans are hints, not permissions or guarantees of success; clickable means the provider reports a clickable point.
- `desktop_click` accepts either both physical coordinates or one freshly observed `elementId`. IDs are random, one-use observation tickets held only in the caller's bound Runner broker, scoped to the latest inspection generation, exact window/PID and a 120-second lifetime. The helper receives a private fingerprint of UIA identity, label/class/role, bounds and state, not the caller ticket. A new inspection or broker restart invalidates older tickets. The backend resolves the ID inside the approved foreground window with a bounded traversal and refuses missing/ambiguous/disabled/offscreen targets. It checks the exact accessibility hit (normalized to control view when requested), native visible root, PID, foreground, cursor, desktop and modifiers again before movement and each click. An unsupported or covered target fails rather than clicking a guessed nearby element. This is physical click dispatch, not UIA Invoke, SetValue, Select or an assertion of application success.
- Never return value/text pattern contents. Password nodes and raw descendants are redacted/pruned using provider or standard native edit metadata; unconfirmed raw ancestry is treated as private. Known native/UIA edit names are redacted because some providers place the value in Name. Metadata such as accessible names can still contain app-provided labels; inspection remains owner-approved and results private to the caller. No changes to paste or password input authorization.
- `devices_list` advertises `desktopAccessibility: true` only with Windows native desktop control. Relay gates explicit view and element ID calls on this flag, preserving previous Runner compatibility. Deploy relay first, then a signed Runner release. MCP clients may cache tool definitions and must refresh their connector/session.

## Local acceptance

The disposable WinForms fixture checks literal multiline Unicode paste and both submission modes, clipboard restoration, keyboard, coordinate clicks, scroll, resize, focus, both inspection views, native editable fallback despite UIA Pane, exact focused identity, truncation, element-ID click, unknown identity and previously observed disabled control refusal, edit Name suppression and password redaction. The relay gateway fixture checks capability gating, exclusive click argument forms, read/write scope and payload preservation. No production app input is needed. Chromium/Electron provider behavior and end-to-end MCP client discovery require separate production acceptance; raw view alone cannot create an accessibility tree if an app does not expose one.

No Linux/macOS desktop backend or direct semantic pattern invocation is included. Local stdio desktop operations remain disabled.

## Known limitations

UIA cannot guarantee that a provider has not replaced an element with a genuinely indistinguishable identity and metadata within the short observation lifetime; nor is native input dispatch atomic with UIA hit testing. No semantic Invoke/SetValue/Select action is used. A failed point/identity check must trigger fresh inspection rather than an automatic coordinate fallback.
