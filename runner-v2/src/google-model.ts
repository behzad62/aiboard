import type {
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  AssistantBlock,
  ModelTurn,
  ToolDefinition,
  ToolResult,
} from "./agent-contracts.js";
import {
  createToolNameCodec,
  fetchProviderJson,
  joinEndpoint,
  providerReportedTokenCount,
  serializedInputUsage,
  toolResultText,
  type ToolNameCodec,
} from "./provider-model-utils.js";
import { geminiToolVisualParts, withVisualMedia } from "./provider-visual-input.js";
import { visualsForCall } from "./tool-visual-input.js";
import { geminiThinkingConfig } from "./reasoning-effort.js";
import { collectGoogleStream } from "./native-provider-streaming.js";

const GEMINI_SIGNATURE_BYPASS = "skip_thought_signature_validator";

export interface GoogleModelOptions {
  baseUrl?: string;
  apiKey: string;
  modelId: string;
  reasoningEffort?: string;
  fetch?: typeof globalThis.fetch;
}

interface GoogleResponse {
  responseId?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<
        | { text?: string }
        | { functionCall?: { id?: string; name?: string; args?: unknown }; thoughtSignature?: string }
      >;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    /** Thinking tokens; billed as output but not included in candidatesTokenCount. */
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
    toolUsePromptTokenCount?: number;
    /** Implicit/explicit context-cache hits; a subset of promptTokenCount. */
    cachedContentTokenCount?: number;
  };
}

export class GoogleModel implements AgentModel {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(private readonly options: GoogleModelOptions) {
    if (!options.apiKey || !options.modelId) {
      throw new Error("Google model configuration is incomplete.");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async complete(request: AgentModelRequest): Promise<ModelTurn> {
    const toolNames = createToolNameCodec(request.tools);
    const system = request.messages
      .filter((message) => message.role === "system")
      .map(messageText)
      .filter(Boolean)
      .join("\n\n");
    const endpoint = joinEndpoint(
      this.options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta",
      `models/${encodeURIComponent(this.options.modelId)}:generateContent`
    );
    const thinkingConfig = geminiThinkingConfig(
      this.options.modelId,
      this.options.reasoningEffort
    );
    const body = JSON.stringify({
      ...(thinkingConfig
        ? {
            generationConfig: {
              thinkingConfig,
            },
          }
        : {}),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: withVisualMedia(
        toGoogleContents(request.messages, toolNames, request.toolVisuals),
        request.attachments,
        "gemini",
      ),
      ...(request.tools.length > 0
        ? { tools: [{ functionDeclarations: request.tools.map((tool) => toGoogleTool(tool, toolNames)) }] }
        : {}),
    });
    const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: request.signal,
      };
    const response = request.onTextDelta
      ? await collectGoogleStream(this.fetchImpl,
          `${endpoint.replace(":generateContent", ":streamGenerateContent")}?alt=sse&key=${encodeURIComponent(this.options.apiKey)}`,
          init, request.onTextDelta)
      : await fetchProviderJson<GoogleResponse>(this.fetchImpl,
          `${endpoint}?key=${encodeURIComponent(this.options.apiKey)}`, init);
    const candidate = response.candidates?.[0];
    const blocks: AssistantBlock[] = [];
    for (const [index, part] of (candidate?.content?.parts ?? []).entries()) {
      if ("text" in part && part.text) {
        blocks.push({ type: "text", text: part.text });
      } else if ("functionCall" in part && part.functionCall?.name) {
        blocks.push({
          type: "tool_call",
          callId: part.functionCall.id ?? `tool_${index + 1}`,
          name: toolNames.nativeFor(part.functionCall.name),
          arguments: part.functionCall.args ?? {},
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
      }
    }
    return {
      blocks,
      stopReason: blocks.some((block) => block.type === "tool_call")
        ? "tool_calls"
        : candidate?.finishReason === "MAX_TOKENS"
          ? "max_tokens"
          : "end_turn",
      ...(response.responseId ? { providerRequestId: response.responseId } : {}),
      usage: {
        ...serializedInputUsage(body, googleInputTokens(response.usageMetadata)),
        ...(providerReportedTokenCount(response.usageMetadata?.cachedContentTokenCount) !== undefined
          ? { cachedInputTokens: providerReportedTokenCount(response.usageMetadata?.cachedContentTokenCount) }
          : {}),
        ...(googleOutputTokens(response.usageMetadata) !== undefined
          ? { outputTokens: googleOutputTokens(response.usageMetadata) }
          : {}),
      },
    };
  }
}

function googleInputTokens(usage: GoogleResponse["usageMetadata"]): number | undefined {
  const prompt = providerReportedTokenCount(usage?.promptTokenCount);
  return prompt === undefined ? undefined : prompt + (providerReportedTokenCount(usage?.toolUsePromptTokenCount) ?? 0);
}
function googleOutputTokens(usage: GoogleResponse["usageMetadata"]): number | undefined {
  const total = providerReportedTokenCount(usage?.totalTokenCount), input = googleInputTokens(usage);
  if (total !== undefined && input !== undefined && total >= input) return total - input;
  const candidate = providerReportedTokenCount(usage?.candidatesTokenCount);
  return candidate === undefined ? undefined : candidate + (providerReportedTokenCount(usage?.thoughtsTokenCount) ?? 0);
}

function messageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return toolResultText(message.content);
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

interface GoogleContent extends Record<string, unknown> {
  role: "user" | "model";
  parts: unknown[];
}

function toGoogleContents(
  messages: readonly AgentMessage[],
  toolNames: ToolNameCodec,
  toolVisuals?: AgentModelRequest["toolVisuals"],
): GoogleContent[] {
  const contents: GoogleContent[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    const entry = toGoogleContent(message, toolNames, toolVisuals);
    if (entry.parts.length === 0) continue;
    const previous = contents.at(-1);
    // Gemini requires strict role alternation (user <-> model) and requires all parallel
    // functionResponse parts answering a model functionCall turn to live in a single user turn.
    if (previous && previous.role === entry.role) {
      previous.parts.push(...entry.parts);
    } else {
      contents.push(entry);
    }
  }
  // Gemini rejects a functionCall turn that does not immediately follow a user or functionResponse
  // turn; if history begins with a model turn, anchor it with a leading user turn.
  if (contents[0]?.role === "model") {
    contents.unshift({ role: "user", parts: [{ text: "Continue." }] });
  }
  return contents;
}

function toGoogleContent(
  message: AgentMessage,
  toolNames: ToolNameCodec,
  toolVisuals?: AgentModelRequest["toolVisuals"],
): GoogleContent {
  if (message.role === "tool") {
    const result = message.content as ToolResult;
    return {
      role: "user",
      parts: [{
        functionResponse: {
          id: result.callId,
          name: toolNames.wireFor(result.toolName),
          response: result.isError
            ? { error: result.error, content: toolResultText(result) }
            : { content: toolResultText(result) },
        },
      }, ...geminiToolVisualParts(visualsForCall({ toolVisuals }, result.callId))],
    };
  }
  if (typeof message.content === "string") {
    return { role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }] };
  }
  const content = Array.isArray(message.content) ? message.content : [];
  return {
    role: message.role === "assistant" ? "model" : "user",
    // Gemini carries reasoning continuity in thought signatures, not reasoning text.
    parts: content.filter((block) => block.type !== "reasoning").map((block) =>
      block.type === "text"
        ? { text: block.text }
        : {
            functionCall: {
              id: block.callId,
              name: toolNames.wireFor(block.name),
              args: block.arguments,
            },
            // Gemini 3+ rejects a replayed function call without its thought signature. History that
            // predates signature capture uses Google's documented validator bypass token.
            thoughtSignature: block.thoughtSignature ?? GEMINI_SIGNATURE_BYPASS,
          }
    ),
  };
}

function toGoogleTool(
  tool: ToolDefinition,
  toolNames: ToolNameCodec
): Record<string, unknown> {
  return {
    name: toolNames.wireFor(tool.name),
    description: tool.description,
    // `parameters` accepts only Google's OpenAPI subset (no additionalProperties, etc.) and rejects
    // the runner's strict tool schemas; `parametersJsonSchema` takes standard JSON Schema as-is.
    parametersJsonSchema: tool.inputSchema,
  };
}
