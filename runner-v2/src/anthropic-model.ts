import type {
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  AssistantBlock,
  ModelTurn,
  ToolCallBlock,
  ToolDefinition,
  ToolResult,
} from "./agent-contracts.js";
import {
  createToolNameCodec,
  fetchProviderJson,
  isMalformedToolArguments,
  joinEndpoint,
  providerReportedTokenCount,
  serializedInputUsage,
  toolResultText,
  type ToolNameCodec,
} from "./provider-model-utils.js";
import { anthropicToolResultContent, withVisualMedia } from "./provider-visual-input.js";
import { visualsForCall } from "./tool-visual-input.js";
import { anthropicReasoningFields } from "./reasoning-effort.js";
import { collectAnthropicStream } from "./native-provider-streaming.js";
import { providerProtocolProfile } from "./provider-protocol-profiles.js";
import { TEXT_EDITOR_NAME, TEXT_EDITOR_REPLACES, TEXT_EDITOR_WIRE, supportsTextEditor, textEditorCall, textEditorResult } from "./anthropic-text-editor.js";
import { BASH_NAME, BASH_REPLACES, BASH_WIRE, bashAvailable, bashCall, bashResult, supportsBash } from "./anthropic-bash-tool.js";

/** One of Anthropic's own client tools, run as the generic tools it replaces. */
interface NativeTool {
  readonly name: string;
  readonly wire: Readonly<Record<string, unknown>>;
  readonly replaces: readonly string[];
  call(callId: string, input: unknown): ToolCallBlock;
  result(nativeInput: string, result: ToolResult): { text: string; isError: boolean };
}
const TEXT_EDITOR: NativeTool = { name: TEXT_EDITOR_NAME, wire: TEXT_EDITOR_WIRE, replaces: TEXT_EDITOR_REPLACES, call: textEditorCall, result: textEditorResult };
const BASH: NativeTool = { name: BASH_NAME, wire: BASH_WIRE, replaces: BASH_REPLACES, call: bashCall, result: bashResult };

export interface AnthropicModelOptions {
  baseUrl?: string;
  apiKey: string;
  modelId: string;
  maxTokens?: number;
  reasoningEffort?: string;
  /** false: offer only the generic tools, never Anthropic's own (the text editor, bash). */
  nativeTools?: boolean;
  /** Whether a bash can run here; default: Git Bash on Windows, bash elsewhere (anthropic-bash-tool.ts). */
  bashAvailable?: () => boolean;
  fetch?: typeof globalThis.fetch;
}

interface AnthropicResponse {
  id?: string;
  stop_reason?: string;
  content?: Array<
    | { type: "text"; text?: string }
    | { type: "tool_use"; id?: string; name?: string; input?: unknown }
  >;
  usage?: {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
  };
}

export class AnthropicModel implements AgentModel {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(private readonly options: AnthropicModelOptions) {
    if (!options.apiKey || !options.modelId) {
      throw new Error("Anthropic model configuration is incomplete.");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async complete(request: AgentModelRequest): Promise<ModelTurn> {
    const toolNames = createToolNameCodec(request.tools);
    const maxTokens = this.options.maxTokens ?? anthropicDefaultMaxTokens(this.options.modelId, Boolean(request.onTextDelta));
    const systemParts = request.messages
      .filter((message) => message.role === "system")
      .map(messageText)
      .filter(Boolean);
    const system = toAnthropicSystem(systemParts);
    const natives = this.nativeToolsFor(request);
    const replaced = new Set(natives.flatMap((tool) => tool.replaces));
    const tools = [...natives.map((tool) => ({ ...tool.wire })),
      ...request.tools.filter((tool) => !replaced.has(tool.name)).map((tool) => toAnthropicTool(tool, toolNames))];
    // Native calls in the history, by call id, so each is sent back as Claude wrote it with its result in that tool's form.
    const nativeCalls = new Map<string, { tool: NativeTool; input: string }>();
    for (const message of request.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type !== "tool_call" || !block.nativeCall) continue;
        const tool = natives.find((native) => native.name === block.nativeCall!.name);
        if (tool) nativeCalls.set(block.callId, { tool, input: block.nativeCall.input });
      }
    }
    const nonSystemMessages = request.messages.filter((message) => message.role !== "system");
    const mappedMessages = withStablePrefixCacheBreakpoint(
      nonSystemMessages,
      withVisualMedia(
        nonSystemMessages.map((message) =>
          toAnthropicMessage(message, toolNames, request.toolVisuals, nativeCalls)
        ),
        request.attachments,
        "anthropic",
      ),
    );
    const body = JSON.stringify({
      model: this.options.modelId,
      max_tokens: maxTokens,
      ...anthropicReasoningFields(
        this.options.modelId,
        this.options.reasoningEffort,
        maxTokens
      ),
      cache_control: { type: "ephemeral" },
      ...(system ? { system } : {}),
      messages: mappedMessages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(request.onTextDelta ? { stream: true } : {}),
    });
    const endpoint = joinEndpoint(this.options.baseUrl ?? "https://api.anthropic.com", "v1/messages");
    const init: RequestInit = {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body,
        signal: request.signal,
      };
    const response = request.onTextDelta
      ? await collectAnthropicStream(this.fetchImpl, endpoint, init, request.onTextDelta)
      : await fetchProviderJson<AnthropicResponse>(this.fetchImpl, endpoint, init);
    const blocks: AssistantBlock[] = [];
    for (const [index, block] of (response.content ?? []).entries()) {
      if (block.type === "text" && block.text) {
        blocks.push({ type: "text", text: block.text });
      } else if (
        block.type === "tool_use" &&
        block.name &&
        !isMalformedToolArguments(block.input) &&
        natives.some((tool) => tool.name === block.name)
      ) {
        blocks.push(natives.find((tool) => tool.name === block.name)!.call(block.id ?? `tool_${index + 1}`, block.input));
      } else if (block.type === "tool_use" && block.name) {
        blocks.push({
          type: "tool_call",
          callId: block.id ?? `tool_${index + 1}`,
          name: toolNames.nativeFor(block.name),
          arguments: block.input ?? {},
        });
      }
    }
    const inputUsage = anthropicInputUsage(response.usage);
    return {
      blocks,
      stopReason: blocks.some((block) => block.type === "tool_call")
        ? "tool_calls"
        : response.stop_reason === "max_tokens"
          ? "max_tokens"
          : "end_turn",
      ...(response.id ? { providerRequestId: response.id } : {}),
      usage: {
        ...inputUsage,
        ...serializedInputUsage(body, inputUsage.inputTokens),
        ...(response.usage?.output_tokens !== undefined
          ? { outputTokens: response.usage.output_tokens }
          : {}),
      },
    };
  }

  /**
   * Anthropic's own tools this request offers. Each goes only to a session that has every tool it replaces, so a
   * read-only session keeps its generic tools; bash also needs a bash on this computer.
   */
  private nativeToolsFor(request: AgentModelRequest): NativeTool[] {
    if (this.options.nativeTools === false) return [];
    const profile = providerProtocolProfile("anthropic")?.messages;
    const has = (tool: NativeTool) => tool.replaces.every((name) => request.tools.some((offered) => offered.name === name));
    return [
      ...(profile?.textEditor === true && supportsTextEditor(this.options.modelId) && has(TEXT_EDITOR) ? [TEXT_EDITOR] : []),
      ...(profile?.bash === true && supportsBash(this.options.modelId) && has(BASH) && (this.options.bashAvailable ?? bashAvailable)() ? [BASH] : []),
    ];
  }
}

/**
 * The default per-response output cap. A fixed 16,384 cut off whole-plan tool calls (21-34k output
 * tokens, more with thinking sharing the cap) mid-call, and 64k still truncated Opus 5.5 xhigh
 * adaptive thinking before the first `{` of `draft_planning_plan`. Streaming requests get 128k on
 * Opus 4.6+/5.x (and Fable/Mythos 5), 64k on other Claude 4.x/5 models, and 32k on Opus 4.0/4.1;
 * non-streamed ones keep ~16k so the request stays under HTTP timeouts.
 */
export function anthropicDefaultMaxTokens(modelId: string, streaming: boolean): number {
  if (!streaming) return 16_384;
  if (/^claude-opus-4(-[01])?(-\d{8})?$/.test(modelId)) return 32_000;
  if (/^claude-(opus-(4-[6-9]|5)|fable-5|mythos-5)/.test(modelId)) return 128_000;
  return /^claude-(fable|mythos|opus|sonnet|haiku)-[45]/.test(modelId) ? 64_000 : 16_384;
}

function anthropicInputUsage(
  usage: AnthropicResponse["usage"]
): {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
} {
  if (!usage) return {};
  const values = [
    usage.input_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens,
  ];
  if (values.some(
    (value) => value !== undefined && providerReportedTokenCount(value) === undefined
  )) return {};
  const hasInput = values.some((value) => value !== undefined);
  const input = providerReportedTokenCount(usage.input_tokens) ?? 0;
  const cacheRead = providerReportedTokenCount(usage.cache_read_input_tokens) ?? 0;
  const cacheWrite = providerReportedTokenCount(usage.cache_creation_input_tokens) ?? 0;
  return {
    ...(hasInput
      ? { inputTokens: input + cacheRead + cacheWrite }
      : {}),
    ...(usage.cache_read_input_tokens !== undefined
      ? { cachedInputTokens: usage.cache_read_input_tokens }
      : {}),
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheWriteInputTokens: usage.cache_creation_input_tokens }
      : {}),
  };
}

function messageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return toolResultText(message.content);
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function toAnthropicMessage(
  message: AgentMessage,
  toolNames: ToolNameCodec,
  toolVisuals: AgentModelRequest["toolVisuals"],
  nativeCalls: ReadonlyMap<string, { tool: NativeTool; input: string }>,
): Record<string, unknown> {
  if (message.role === "tool") {
    const result = message.content as ToolResult;
    const native = nativeCalls.get(result.callId);
    if (native) {
      const reply = native.tool.result(native.input, result);
      return { role: "user", content: [{ type: "tool_result", tool_use_id: result.callId, content: reply.text, ...(reply.isError ? { is_error: true } : {}) }] };
    }
    return {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: result.callId,
        content: anthropicToolResultContent(toolResultText(result), visualsForCall({ toolVisuals }, result.callId)),
        ...(result.isError ? { is_error: true } : {}),
      }],
    };
  }
  if (typeof message.content === "string") {
    return { role: message.role === "assistant" ? "assistant" : "user", content: message.content };
  }
  const content = Array.isArray(message.content) ? message.content : [];
  return {
    role: message.role === "assistant" ? "assistant" : "user",
    // Anthropic thinking needs its signed blocks, which are not captured yet; plain reasoning is not sent.
    content: content.filter((block) => block.type !== "reasoning").map((block) =>
      block.type === "text"
        ? { type: "text", text: block.text }
        : block.nativeCall && nativeCalls.has(block.callId)
          ? { type: "tool_use", id: block.callId, name: block.nativeCall.name, input: JSON.parse(block.nativeCall.input) as unknown }
          : {
            type: "tool_use",
            id: block.callId,
            name: toolNames.wireFor(block.name),
            input: block.arguments,
          }
    ),
  };
}

function toAnthropicTool(
  tool: ToolDefinition,
  toolNames: ToolNameCodec
): Record<string, unknown> {
  return {
    name: toolNames.wireFor(tool.name),
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

/**
 * Minimum byte length for a single system message to receive an explicit Anthropic `cache_control`
 * breakpoint. Short one-shot prompts (< 1 KB, well below Anthropic's 1,024-token cache minimum)
 * remain plain strings, while multi-part system prompts (e.g. `architect-system` +
 * `architect-instructions`) and substantial prompts (>= 1 KB) receive an ephemeral breakpoint so
 * the immutable `tools` + `system` prefix stays cached even when message[0] rotates across phase
 * compaction or wakeups.
 */
export const ANTHROPIC_SYSTEM_CACHE_MIN_BYTES = 1_024;

function toAnthropicSystem(
  systemParts: readonly string[],
): string | Array<{ type: "text"; text: string; cache_control: { type: "ephemeral" } }> | undefined {
  if (systemParts.length === 0) return undefined;
  const text = systemParts.join("\n\n");
  if (systemParts.length > 1 || Buffer.byteLength(text) >= ANTHROPIC_SYSTEM_CACHE_MIN_BYTES) {
    return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
  }
  return text;
}

// Keep aligned with `SUPERSEDED_RUNNER_SNAPSHOT_PREFIXES` in `agent-loop.ts` so cache breakpoints
// are placed only before snapshots that `omitSupersededRunnerSnapshots` actually drops.
const EPHEMERAL_RUNNER_SNAPSHOT_PREFIXES = [
  "context:",
  "action-resume:",
  "evidence-failure-reminder:",
  "turn-budget-reminder:",
] as const;

function isEphemeralRunnerSnapshot(message: AgentMessage): boolean {
  return EPHEMERAL_RUNNER_SNAPSHOT_PREFIXES.some((prefix) => message.id.startsWith(prefix));
}

function markCacheBreakpoint(
  mappedMessages: Record<string, unknown>[],
  targetIndex: number,
): Record<string, unknown>[] {
  const target = mappedMessages[targetIndex];
  if (!target) return mappedMessages;
  const content = target.content;
  if (typeof content === "string") {
    if (content.length === 0) return mappedMessages;
    const next = [...mappedMessages];
    next[targetIndex] = {
      ...target,
      content: [{ type: "text", text: content, cache_control: { type: "ephemeral" } }],
    };
    return next;
  }
  if (Array.isArray(content) && content.length > 0) {
    const lastBlock = content[content.length - 1];
    if (lastBlock && typeof lastBlock === "object") {
      if ("cache_control" in lastBlock) return mappedMessages;
      const nextContent = [...content];
      nextContent[content.length - 1] = {
        ...(lastBlock as Record<string, unknown>),
        cache_control: { type: "ephemeral" },
      };
      const next = [...mappedMessages];
      next[targetIndex] = { ...target, content: nextContent };
      return next;
    }
  }
  return mappedMessages;
}

/**
 * Place ephemeral cache breakpoints on the last stable conversation message immediately before
 * removable runner snapshots (`context:`, `action-resume:`, etc.):
 * 1. Right before the earliest remaining snapshot (even when mid-conversation after later turns),
 *    so when the next Architect/worker wakeup supersedes and drops that snapshot, the entire
 *    stable prefix before it still hits Anthropic's prompt cache.
 * 2. Right before any trailing snapshot block (if distinct), so consecutive wakeups sharing the
 *    same earlier context still hit cache.
 */
function withStablePrefixCacheBreakpoint(
  rawMessages: readonly AgentMessage[],
  mappedMessages: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (rawMessages.length !== mappedMessages.length || mappedMessages.length < 2) {
    return mappedMessages;
  }
  const indices = new Set<number>();
  const firstSnapshotIndex = rawMessages.findIndex((message) => isEphemeralRunnerSnapshot(message));
  if (firstSnapshotIndex > 0) {
    indices.add(firstSnapshotIndex - 1);
  }
  let trailingSnapshotStart = rawMessages.length;
  while (trailingSnapshotStart > 0 && isEphemeralRunnerSnapshot(rawMessages[trailingSnapshotStart - 1]!)) {
    trailingSnapshotStart -= 1;
  }
  if (trailingSnapshotStart < rawMessages.length && trailingSnapshotStart > 0) {
    indices.add(trailingSnapshotStart - 1);
  }
  let next = mappedMessages;
  for (const targetIndex of indices) {
    next = markCacheBreakpoint(next, targetIndex);
  }
  return next;
}
