import type {
  OpenAIFileSearchSettings,
  RemoteMcpServerSettings,
  ToolRuntimeRunnerSettings,
  ToolRuntimeSettings,
} from "@/lib/db/schema";
import type {
  ToolIntent,
  ToolResourceState,
} from "@/lib/providers/tool-capabilities";
import {
  buildProviderToolRequest,
  type ProviderToolRequest,
} from "@/lib/providers/tool-request";
import { getNativeRunnerHealth } from "./runner-v2";
import {
  NATIVE_RUNNER_NODE_POLICY_DESCRIPTION,
  supportsNativeRunnerNodeVersion,
} from "./native-build-policy";
import { getLauncherConnection } from "./local-runner-handoff";
import { getUserSettings, isInitialized, updateBrowserToolRuntimeRunner } from "./store";
import { saveHome, settingsPatchOps } from "./home-client";

export interface ToolRuntimeSignal {
  configured?: boolean;
  ready: boolean;
  detail?: string;
}

export interface ToolRuntimeSignals {
  runner: ToolRuntimeSignal;
  remoteMcp: ToolRuntimeSignal;
  openaiFileSearch: ToolRuntimeSignal;
  computerExecutor: ToolRuntimeSignal;
  browserExecutor: ToolRuntimeSignal;
}

export function buildToolResourceState(signals: ToolRuntimeSignals): ToolResourceState {
  const entry = (signal: ToolRuntimeSignal) => ({
    ready: signal.ready,
    ...(!signal.ready && signal.detail ? { reason: signal.detail } : {}),
  });
  return {
    prerequisites: {
      local_shell_executor: entry(signals.runner),
      local_editor_executor: entry(signals.runner),
      remote_mcp_server: entry(signals.remoteMcp),
      openai_vector_store: entry(signals.openaiFileSearch),
      computer_executor: entry(signals.computerExecutor),
      browser_executor: entry(signals.browserExecutor),
    },
  };
}

export function configuredOpenAIFileSearchIntent(
  settings: OpenAIFileSearchSettings | null | undefined,
): ToolIntent | undefined {
  if (!settings?.enabled) return undefined;
  const vectorStoreIds = [...new Set((settings.vectorStoreIds ?? []).map((id) => id.trim()).filter(Boolean))];
  if (vectorStoreIds.length === 0) return undefined;
  return {
    id: "file_search",
    requirement: "optional",
    parameters: { vectorStoreIds },
  };
}
/** Provider-hosted MCP bypasses the Runner's tool filter and is unavailable until it can be enforced. */
export function configuredRemoteMcpIntent(
  server: RemoteMcpServerSettings | null | undefined,
): ToolIntent | undefined {
  void server;
  return undefined;
}

export function applyToolRuntimeToRequest(
  request: ProviderToolRequest,
  settings: ToolRuntimeSettings = getToolRuntimeSettings(),
  providerId?: string,
): ProviderToolRequest {
  const remoteMcpIntent = configuredRemoteMcpIntent(settings.remoteMcpServer);
  const fileSearchIntent = providerId === "openai"
    ? configuredOpenAIFileSearchIntent(settings.openaiFileSearch)
    : undefined;
  return buildProviderToolRequest({
    toolIntents: [
      ...request.toolIntents.filter((intent) => intent.id !== "remote_mcp"),
      ...(remoteMcpIntent ? [remoteMcpIntent] : []),
      ...(fileSearchIntent ? [fileSearchIntent] : []),
    ],
    toolInventory: request.toolInventory,
    functionTools: request.functionTools,
    toolChoice: request.toolChoice,
  });
}

export function toolRuntimeSetupTarget(
  prerequisiteId: string,
): string | undefined {
  if (prerequisiteId === "remote_mcp_server") return "/settings?tab=extensions";
  return [
    "local_shell_executor",
    "local_editor_executor",
    "openai_vector_store",
  ].includes(prerequisiteId)
    ? "/settings?tab=tools"
    : undefined;
}

export function getToolRuntimeSettings(): ToolRuntimeSettings {
  return getUserSettings().toolRuntime ?? {};
}

export function getToolRuntimeRunner(): ToolRuntimeRunnerSettings | null {
  return getToolRuntimeSettings().runner ?? null;
}

/**
 * The saved Runner, or null while this browser's store is still loading. A component can render before the store
 * has loaded (a large store can take a while), and reading the store then throws "Client store not initialized",
 * which takes down the whole page. Such a component reads again once the store is ready (`useStoreLoaded`).
 */
export function getToolRuntimeRunnerIfLoaded(): ToolRuntimeRunnerSettings | null {
  return isInitialized() ? getToolRuntimeRunner() : null;
}

/**
 * The Runner a Settings card talks to: this tab's `aiboard` session first, then a Runner saved in this browser.
 * The session is never saved (its token belongs to this tab), so the saved Runner alone would tell everyone who
 * connected with `aiboard` to connect a Runner. The session needs no store; the saved Runner is read only once the
 * store has loaded.
 */
export function getSettingsRunnerConnection(): { url: string; token: string } | null {
  const launcher = getLauncherConnection();
  if (launcher) return { url: launcher.url, token: launcher.token };
  const runner = getToolRuntimeRunnerIfLoaded();
  return runner?.url && runner.token ? { url: runner.url, token: runner.token } : null;
}

/** Keeps `current` when `next` is the same Runner, so a re-read does not re-run effects that depend on it. */
export function sameRunnerConnection<T extends { url: string; token: string }>(current: T | null, next: T | null): T | null {
  return current && next && current.url === next.url && current.token === next.token ? current : next;
}

export const TOOL_RUNTIME_CHANGED_EVENT = "aiboard-tool-runtime-changed";

/**
 * Tells every component that follows the Runner to read it again: saving a Runner does this, and so does
 * disconnecting this tab's `aiboard` session, which saves nothing.
 */
export function notifyToolRuntimeChanged(): void {
  clearToolRuntimeStateCache();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(TOOL_RUNTIME_CHANGED_EVENT));
  }
}

/** The Tools tab's Runner connection names a Runner, not a user, so it stays in this browser (§5.8). */
export function saveToolRuntimeRunner(runner: ToolRuntimeRunnerSettings | null): void {
  updateBrowserToolRuntimeRunner(runner);
  notifyToolRuntimeChanged();
}

/** Saved to the AIBoard home. */
export async function saveOpenAIFileSearch(settings: OpenAIFileSearchSettings | null): Promise<void> {
  await saveHome((_view, current) => settingsPatchOps(current, { toolRuntime: { openaiFileSearch: settings } }));
  notifyToolRuntimeChanged();
}

/**
 * Saved to the AIBoard home: the server's fields to config.json and a typed
 * token to the home's credentials, in one batch. A server cleared to null also
 * removes its token. Leaving the token empty keeps the saved one.
 */
export async function saveRemoteMcpServer(server: RemoteMcpServerSettings | null): Promise<void> {
  const token = server?.authorizationToken?.trim();
  await saveHome((_view, current) => [
    ...settingsPatchOps(current, { toolRuntime: { remoteMcpServer: server ? { enabled: server.enabled, name: server.name, url: server.url } : null } }),
    ...(server === null
      ? [{ path: "credentials.remoteMcpAuthorizationToken", op: "remove" as const }]
      : token ? [{ path: "credentials.remoteMcpAuthorizationToken", op: "set" as const, value: { secret: token } }] : []),
  ]);
  notifyToolRuntimeChanged();
}

export async function resolveToolRuntimeResourceState(input: {
  runner?: ToolRuntimeRunnerSettings | null;
  checkRunner?: typeof getNativeRunnerHealth;
  checkRunnerHealth?: boolean;
} = {}): Promise<ToolResourceState> {
  const settings = isInitialized() ? getToolRuntimeSettings() : {};
  const runner = input.runner === undefined ? getSettingsRunnerConnection() : input.runner;
  const checkRunner = input.checkRunner ?? getNativeRunnerHealth;
  let runnerSignal: ToolRuntimeSignal;
  if (!runner?.url?.trim() || !runner.token?.trim()) {
    runnerSignal = {
      configured: false,
      ready: false,
      detail: "Connect Runner V2 in Tools settings to enable local shell and editor execution.",
    };
  } else if (input.checkRunnerHealth === false) {
    runnerSignal = {
      configured: true,
      ready: false,
      detail: "Runner V2 health was not needed for this provider call.",
    };
  } else {
    try {
      const health = await checkRunner({ url: runner.url.trim(), token: runner.token });
      if (!supportsNativeRunnerNodeVersion(health.nodeVersion)) {
        runnerSignal = {
          configured: true,
          ready: false,
          detail: `Runner V2 uses ${health.nodeVersion}; supported policy is ${NATIVE_RUNNER_NODE_POLICY_DESCRIPTION}.`,
        };
      } else {
        runnerSignal = {
          configured: true,
          ready: true,
          detail: `Runner V2 connected to ${health.projectPath}.`,
        };
      }
    } catch (error) {
      runnerSignal = {
        configured: true,
        ready: false,
        detail: error instanceof Error ? error.message : "Runner V2 is unreachable.",
      };
    }
  }

  const remote = settings.remoteMcpServer;
  const remoteIntent = configuredRemoteMcpIntent(remote);
  const remoteMcp: ToolRuntimeSignal = remoteIntent
    ? { configured: true, ready: true, detail: `Approved remote MCP server ${remote?.name}.` }
    : {
        configured: Boolean(remote?.name || remote?.url),
        ready: false,
        detail: "Provider-hosted MCP filtering is unsupported. Add the server as Runner-hosted in Extensions.",
      };

  const openaiFileSearchIntent = configuredOpenAIFileSearchIntent(settings.openaiFileSearch);
  const openaiFileSearch: ToolRuntimeSignal = openaiFileSearchIntent
    ? {
        configured: true,
        ready: true,
        detail: `OpenAI File Search uses ${(openaiFileSearchIntent.parameters?.vectorStoreIds as string[]).length} configured vector store(s).`,
      }
    : {
        configured: Boolean(settings.openaiFileSearch?.vectorStoreIds?.length),
        ready: false,
        detail: "Add and enable at least one OpenAI vector store ID in Tools settings.",
      };

  return buildToolResourceState({
    runner: runnerSignal,
    remoteMcp,
    openaiFileSearch,
    computerExecutor: {
      configured: false,
      ready: false,
      detail: "The web client does not yet include a same-turn computer-use execution bridge.",
    },
    browserExecutor: {
      configured: false,
      ready: false,
      detail: "The web client does not yet include a same-turn browser-use execution bridge.",
    },
  });
}
let cachedState: { key: string; expiresAt: number; value: ToolResourceState } | undefined;

function runtimeCacheKey(): string {
  const settings = isInitialized() ? getToolRuntimeSettings() : {};
  const runner = getSettingsRunnerConnection();
  return JSON.stringify({
    runner: runner ? { url: runner.url, token: runner.token } : null,
    remoteMcpServer: settings.remoteMcpServer ?? null,
    openaiFileSearch: settings.openaiFileSearch ?? null,
  });
}

export async function resolveToolRuntimeResourceStateCached(
  options: { maxAgeMs?: number; checkRunnerHealth?: boolean } = {},
): Promise<ToolResourceState> {
  const maxAgeMs = options.maxAgeMs ?? 5_000;
  const checkRunnerHealth = options.checkRunnerHealth !== false;
  const key = `${runtimeCacheKey()}|runner-health:${checkRunnerHealth}`;
  const now = Date.now();
  if (cachedState && cachedState.key === key && cachedState.expiresAt > now) {
    return cachedState.value;
  }
  const value = await resolveToolRuntimeResourceState({ checkRunnerHealth });
  cachedState = { key, expiresAt: now + maxAgeMs, value };
  return value;
}

export function clearToolRuntimeStateCache(): void {
  cachedState = undefined;
}
