# AIBoard General Agent Mode (Redesigned Simple Build) — Implementation Plan

Date: 2026-12-09\
Status: Approved by Owner (2026-12-09). Replaces the Web Simple Build half (`SB6`, `SB8`, `SB9`) of `docs/plans/2026-11-03-simple-build-and-delegate.md` and unifies Runner-backed single-model Chat (`chat-agent-session.ts`) + Simple Build into one Antigravity-style General Agent Workspace.

---

## 1. Vision & Supported Workflows

General Agent Mode (Simple Build) is AIBoard's single-model local AI workspace — separate from **Full Build** (multi-agent verified app engineering) and **`aiboard exec`** (one-shot headless CLI delegation).

It must cleanly support:
1. **Brainstorming & discussion:** Multi-turn natural chat with zero ceremony (no forced `finish_task`). In default `ask` mode, reads, code inspection, web search, read-only MCP queries, and image/file attachments run freely with zero mutations — and seamlessly transition to gated actions in the same thread.
2. **AI-driven reverse engineering & evidence-backed analysis:** Official Hex-Rays IDA MCP (`stdio` `uvx ida-mcp stdio --agent=aiboard` and Streamable HTTP `http://127.0.0.1:8737` / IDA Nexus multi-agent collaboration), Ghidra MCP, ILSpy MCP, x64dbg MCP, REA, JADX MCP, Binary Ninja 6, radare2 MCP. Read-only inspection tools run freely; DB annotations, IDAPython execution, and binary/debugger execution hit inline **Needs-you** approval cards. Per-session MCP server picker keeps clean-room implementation projects isolated from RE MCP servers.
3. **Web search & research:** Provider-native web search (`web_search` / `googleSearch`, default ON, toggleable) + `research.fetch` + bundled `playwright-cli` + parallel read-only subagents.
4. **Arbitrary local CLI tools (Blender CLI, ffmpeg, Python, etc.) & AIBoard Remote tool parity:** Runs in the user's real working directory (no Git required!) via native shell (`bash` / `shell` / `process.run` / `process.start` + interactive `process.interact`/`process.write_stdin`) with live streaming output, background job control, **all AIBoard Remote local tools** — desktop/window/region screenshot capture (`image.capture_screenshot`), inline image display (`image.show`), 20-file batch read/patch (`batch_files_read`/`batch_files_patch`), `image.inspect` — and verified Windows Job cleanup on Stop.
5. **Cleaning / organizing files on drives:** Works on any non-Git folder plus user-authorized extra folders/drives (`authorizedRoots`). Under `ask` (default), every file write, move, delete, outside-workspace path, or shell command prompts via an inline **Needs-you** approval card with exact targets before running.
6. **Optional Git worktree isolation for coding:** When working inside a Git repository and wanting reviewable diffs, toggle **"Isolate edits in Git worktree"** to reuse the already-built `WorkspaceManager` + `SoloTaskFinish` + `SoloTaskHandoff` (secret-checked commit, diffstat, Apply / Keep / Export patch / Discard).

---

## 2. Owner Decisions (Approved 2026-12-09)

1. **Access modes (3 clean modes, switchable mid-conversation):**
   - **`ask`** *(default)* — combines safe read-only brainstorming/inspection with gated actions. Reads (`fs.read/list/search/stat`, `code.*`, `image.inspect`), web search, and read-only MCP tools (including loopback `127.0.0.1` Streamable HTTP) run freely; any file write/patch/move/delete, outside-workspace access, shell/CLI command, or mutating/execution/unannotated MCP call requires inline UI approval (**Approve once**, **Allow this tool for session**, or **Deny**).
   - **`workspace`** — auto-approves edits and CLI commands inside the active workspace (or optional Git worktree) + read-only MCP + web search; still requires UI approval for external folders/drives and mutating/execution/unannotated MCP tools (unless allowed for session).
   - **`full`** — auto-approves workspace, external folders/drives, CLI commands, and enabled session MCP tools (with explicit disclosure banner before first call; `RemotePathGuard` fixed denies still protect AIBoard home credentials, keys, `~/.ssh`, browser profiles, and OS credential stores on Runner tools).
2. **Mode unification:** Unify & upgrade Runner-backed single-model `Chat` (`chat-agent-session.ts`) + `Simple Build` into one seamless General Agent / Simple Build mode.
3. **Git is optional:** Direct folder execution works without Git (`project_not_repo` is never raised unless Git worktree isolation is explicitly toggled on).
4. **Build sequence:** Complete `aiboard exec` (`delegate` phase) in the current build (dropping obsolete `T-SB6`, `T-SB8`, `T-SB9`), then build packets `GA1`–`GA7` cleanly on top.

---

## 3. Architecture & Reused Primitives

Evolve Runner V2's existing multi-turn `ChatAgentSessions` (`runner-v2/src/chat-agent-session.ts`) into `AgentSessionService`, unifying:
- **Runner V2 existing primitives:** `ManagedMcpRuntime` (`stdio` + `streamable_http` + MCP Apps + elicitation), **AIBoard Remote's full local tool surface** (`image.capture_screenshot` [monitor/window/region via `screenshot-capture.ts`], `image.show`, `batch_files_read`/`batch_files_patch`, `process.interact`/`process.write_stdin`, `fs.*`, `git.*`, `image.inspect`), `ExtensionManagementService` (`extensions.*` in-chat install), `SkillCatalog`, `ExecutionHost` & Windows Job supervision, `LiveModelOutput` streaming, `SqlitePermissionStore`, `ArtifactStore` (with 16 KB spill previews), `agent-contracts.ts` `hostedTools`.
- **Completed `sb-core` primitives:** `SoloApprovalPolicy` (timed UI approval race + abort + viewer heartbeat), `RemotePathGuard` (all path-taking tools + subagents + AIBoard home secret protection), `SoloTaskStore` encrypted SQLite pattern, `WorkspaceManager` + `SoloTaskFinish` + `SoloTaskHandoff` (for optional Git worktree coding mode).

---

## 4. Detailed Capability Requirements

### 4.1 First-Class MCP & Reverse-Engineering Support
- **Per-session MCP server picker:** Defaults to project-scoped MCP servers; user can enable/disable specific installed servers per session so clean-room projects never see RE MCP servers unless opted in.
- **Loopback Streamable HTTP ≠ Internet:** `http://127.0.0.1:<port>` / `http://localhost:<port>` MCP servers (e.g., IDA Nexus) are never blocked by internet network rules or nagged on read-only calls.
- **Per-server MCP approval policy (`extension-mcp.ts`):** Replace binary `all` vs hard-deny `non_destructive` with `read_only` | `ask_on_write` (new default for both `stdio` and `streamable_http`) | `all`. Unannotated tools (e.g., GhidraMCP, ILSpy, x64dbg) route safely to `ask_on_write` UI approval instead of failing or forcing `"all"`.
- **Isolated Analysis VM opt-in (`mcp-remote.ts`):** Per-server `allowPrivateNetwork?: boolean` setting in Settings → Extensions allowing explicit user-authorized RFC1918 LAN/VM Streamable HTTP hosts (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`).
- **Configurable MCP call timeout:** Per-server override (default 120 s, max 900 s, always bounded by session abort/Stop) for heavy headless IDA/Ghidra/REA operations.
- **Runner-observed evidence tracking:** Record structured `filesTouched`, `commandsRun`, `mcpCalls` (server, tool, count, errors, artifact hashes), and `webSources` per turn/session, separated from model prose; support optional prompt presets (*General*, *Analysis / Reverse Engineering* enforcing hypothesis-vs-evidence discipline, *Coding*).

### 4.2 Native Web Search & Browsing
- Wire provider-native `web_search` in Runner V2 adapters:
  - `openai-compatible-model.ts` (OpenAI / ChatGPT Responses): `{ type: "web_search" }`
  - `anthropic-model.ts` (Anthropic Messages): `{ type: "web_search_20250305", name: "web_search" }`
  - `google-model.ts` (Google Gemini): `{ googleSearch: {} }` (respecting Gemini function-declaration compatibility)
  - OpenRouter: existing `openrouter:web_search` passthrough
- Fallback for providers without native search: `research.fetch` + bundled `playwright-cli` + optional Web Search MCP servers.
- Toggleable per session/turn (default ON in General Agent Mode; stays off in deterministic benchmarks and `aiboard exec` unless opted in).

### 4.3 Non-Git Folders, Authorized Roots, CLIs & Attachments
- Zero Git requirement for direct folder work.
- Editable `authorizedRoots: string[]` per session for external folders/drives (e.g., `D:\BlenderAssets`, `C:\Users\...\Downloads`). Paths outside workspace and `authorizedRoots` require explicit per-call approval; `RemotePathGuard` fixed denies always apply.
- Native shell tools (`bash` / `shell` / `process.run` / `process.start` / `process.interact` / `process.write_stdin`) run in the real working directory (unless Git worktree isolation is enabled) with streaming output and verified Windows Job teardown on Stop.
- Full AIBoard Remote tool parity: `image.capture_screenshot` (monitor, window by title, or region — added to `RUNNER_VISUAL_TOOLS` so multimodal models inspect captures directly; approval-gated in `ask` mode), `image.show` (render images/screenshots inline in the chat UI), and `batch_files_read` / `batch_files_patch` (up to 20 files per turn for speed and token efficiency).
- Full image & file attachment support passed into `AgentModelRequest.attachments`.
- `spawn_readonly_subagent` enabled in all 3 modes (`ask` / `workspace` / `full`), inheriting read-only MCP tools and web search.

### 4.4 Optional Git Worktree Isolation
- Optional `isolation: "direct" | "git_worktree"` toggle at session creation when the project is a Git repository, reusing `WorkspaceManager` + `SoloTaskFinish` + `SoloTaskHandoff` (secret-checked commit, diffstat, Apply / Keep / Export patch / Discard).

---

## 5. Packets (`GA1`–`GA7`)

| Packet | Scope | Primary Modules & Targeted Tests |
|---|---|---|
| **GA1** | **Agent Session Engine & Encrypted Store:** Evolve `ChatAgentSessions` into `AgentSessionService` with encrypted SQLite persistence, 3 live-switchable access modes (`ask` / `workspace` / `full`), `authorizedRoots`, attachments, streaming via `LiveModelOutput`, cancellation & restart recovery (no Git required). | `runner-v2/src/agent-session-contracts.ts`, `agent-session-store.ts`, `agent-session-service.ts`, `test/agent-session-*.test.ts`, `test/filesystem-mutation-routing.test.ts` (+ owner review record) |
| **GA2** | **Unified Approval Policy & Full Remote-Parity Tool Surface:** Wire `SoloApprovalPolicy` (upgraded with redacted argument previews + "Allow this tool for session") over all AIBoard Remote & Runner tools: `fs.*`, **`batch_files_read` / `batch_files_patch`**, `code.*`, `image.inspect`, **`image.capture_screenshot`** (monitor/window/region, added to `RUNNER_VISUAL_TOOLS`), **`image.show`**, read-only `git.*`, `process.run/start` + **`process.interact`/`process.write_stdin`**, `research.fetch`, `skills`, `extensions.*`, and `spawn_readonly_subagent` across all 3 modes. | `runner-v2/src/agent-session-tools.ts`, `solo-task-approvals.ts`, `image-tools.ts`, `role-capabilities.ts`, `test/agent-session-tools.test.ts`, `test/agent-session-approvals.test.ts` |
| **GA3** | **First-Class MCP (RE & Creative Tools):** Wire `ManagedMcpRuntime` into Agent sessions + `spawn_readonly_subagent`; per-session server picker; `read_only` / `ask_on_write` (default) / `all` server policy; loopback HTTP ≠ internet; `allowPrivateNetwork` VM opt-in; configurable call timeout; Runner-observed `mcpCalls` evidence summary. | `runner-v2/src/extension-mcp.ts`, `mcp-remote.ts`, `mcp-tools.ts`, `agent-session-tools.ts`, `test/agent-session-mcp.test.ts`, `test/mcp-remote.test.ts` |
| **GA4** | **Native Web Search Across Providers:** Wire `web_search` / `googleSearch` in `openai-compatible-model.ts`, `anthropic-model.ts`, `google-model.ts`, plus OpenRouter passthrough and per-session `webSearch` toggle. | `runner-v2/src/openai-compatible-model.ts`, `anthropic-model.ts`, `google-model.ts`, `test/provider-web-search.test.ts` |
| **GA5** | **Optional Git Worktree Isolation & Handoff:** Optional `isolation: "direct" \| "git_worktree"` mode reusing `WorkspaceManager`, `SoloTaskFinish`, and `SoloTaskHandoff` (Apply / Keep / Export patch / Discard). | `runner-v2/src/agent-session-service.ts`, `test/agent-session-worktree.test.ts` |
| **GA6** | **Runner HTTP Routes & Capabilities:** `/v2/agent-sessions/*` CRUD, message send/stop, live streaming, approvals viewer heartbeat, MCP server listing, authorized roots, and optional worktree handoff routes. | `runner-v2/src/control-server.ts`, `runner-start.ts`, `test/control-server-agent-sessions.test.ts` |
| **GA7** | **Web Agent Workspace UI:** Unify Runner Chat + Simple Build into `AgentWorkspaceView`: streaming chat, attachments, **inline `image.show` / screenshot rendering**, inline **Needs-you Approval Cards** (Approve once / Allow for session / Deny), 3-mode switcher (`Ask` / `Workspace` / `Full`), Web Search toggle, MCP server picker, Authorized Folders chips, expandable Runner Activity/Evidence drawer, and optional Git Worktree Handoff bar. | `lib/client/agent-session.ts`, `components/agent/AgentWorkspaceView.tsx`, `components/DashboardPage.tsx`, `app/discussion/discussion-client.tsx`, `scripts/test-agent-workspace*.mts`, `npx tsc --noEmit`, `npm run lint` |
