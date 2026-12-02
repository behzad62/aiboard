import type {
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  AssistantBlock,
  ModelTurn,
  ToolDefinition,
  ToolResult,
} from "./agent-contracts.js";
import { parseToolArgumentsJson, serializedInputUsage } from "./provider-model-utils.js";

export interface AccountRunnerModelOptions {
  baseUrl: string;
  runnerPath: string;
  runnerToken: string;
  modelId: string;
  providerApiKey?: string;
  /** Optional dynamic lookup so long-lived runtimes pick up a restarted Account Runner's port/token. */
  resolveConnection?: () => {
    baseUrl: string;
    runnerToken: string;
    providerApiKey?: string;
  } | undefined;
  reasoningEffort?: string;
  inputCapabilities?: {
    image: boolean;
    document: boolean;
    audio: boolean;
    video: boolean;
  };
  readArtifact?: (hash: string) => Promise<Buffer>;
  fetch?: typeof globalThis.fetch;
}

export class ProviderTransportError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "ProviderTransportError";
  }
}

type RunnerEvent =
  | { type: "token"; content?: string }
  | {
      type: "tool_call";
      toolCall?: {
        id?: string;
        name?: string;
        arguments?: Record<string, unknown>;
        argumentsJson?: string;
      };
    }
  | {
      type: "usage";
      usage?: ModelTurn["usage"];
    }
  | {
      type: "error";
      error?: string;
      code?: string;
      status?: number;
      retryAfterMs?: number;
      errorMetadata?: {
        statusCode?: number;
        code?: string;
        retryAfterMs?: number;
      };
    }
  | { type: "done" };

export class AccountRunnerModel implements AgentModel {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(private readonly options: AccountRunnerModelOptions) {
    if (!options.baseUrl || !options.runnerPath || !options.runnerToken || !options.modelId) {
      throw new Error("Account runner model configuration is incomplete.");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async complete(request: AgentModelRequest): Promise<ModelTurn> {
    const wireNames = buildWireToolNames(request.tools);
    const attachments = await currentImageAttachments(
      request.messages,
      this.options
    );
    const originalNameFor = new Map(
      [...wireNames].map(([original, wire]) => [wire, original])
    );
    const liveConnection = this.options.resolveConnection?.();
    const baseUrl = liveConnection?.baseUrl || this.options.baseUrl;
    const runnerToken = liveConnection?.runnerToken || this.options.runnerToken;
    const providerApiKey = liveConnection ? liveConnection.providerApiKey : this.options.providerApiKey;
    const body = JSON.stringify({
      ...(providerApiKey
        ? { apiKey: providerApiKey }
        : {}),
      model: this.options.modelId,
      messages: request.messages.map((message) => toRunnerMessage(message, wireNames)),
      functionTools: request.tools.map((tool) =>
        toRunnerTool(tool, wireNames.get(tool.name)!)
      ),
      toolIntents: request.tools.length > 0
        ? [{ id: "function_calling", requirement: "required" }]
        : [],
      reasoningEffort: this.options.reasoningEffort,
      attachments: [...attachments, ...(request.attachments ?? []).map((item) => ({
        category: item.mimeType === "application/pdf" ? "document" : "image",
        filename: item.filename, mimeType: item.mimeType, base64Data: item.base64Data,
      }))],
      sessionId: request.sessionId,
      runtimeMode: "build",
      stream: true,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${baseUrl.replace(/\/$/, "")}/providers/${encodeURIComponent(
          this.options.runnerPath
        )}/chat`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-runner-token": runnerToken,
          },
          body,
          signal: request.signal,
        }
      );
    } catch (error) {
      if (request.signal?.aborted || error instanceof ProviderTransportError || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      throw new ProviderTransportError(
        error instanceof Error ? error.message : "Account runner request failed.",
        undefined,
        "network_error"
      );
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({})) as {
        error?: string;
        code?: string;
      };
      throw new ProviderTransportError(
        data.error ?? `Account runner request failed (${response.status}).`,
        response.status,
        data.code,
        retryAfter(response.headers.get("retry-after"))
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const data = await response.json().catch(() => ({})) as {
        content?: string;
        usage?: ModelTurn["usage"];
        error?: string;
      };
      if (data.error) throw new ProviderTransportError(data.error, response.status);
      const blocks = data.content
        ? normalizeTextualToolCalls(data.content, wireNames, originalNameFor)
        : [];
      return {
        blocks,
        stopReason: blocks.some((block) => block.type === "tool_call")
          ? "tool_calls"
          : "end_turn",
        usage: { ...data.usage, ...serializedInputUsage(body, data.usage?.inputTokens) },
      };
    }

    const blocks: AssistantBlock[] = [];
    let text = "";
    let usage: ModelTurn["usage"] = serializedInputUsage(body);
    let toolIndex = 0;
    let sawNativeToolCall = false;
    let livePublished = 0;
    for await (const event of readSse(response)) {
      if (event.type === "token" && event.content) {
        text += event.content;
        // Textual TOOL_CALL records carry raw tool arguments; never broadcast them.
        // Retain a short trailing lookahead so a marker split across SSE tokens
        // cannot flash into the browser before we recognize it.
        const marker = text.indexOf("TOOL_CALL ");
        const safeEnd = marker >= 0 ? marker : Math.max(0, text.length - 9);
        if (safeEnd > livePublished && !isProviderAnnotation(text)) {
          request.onTextDelta?.(text.slice(livePublished, safeEnd));
          livePublished = safeEnd;
        }
      } else if (event.type === "tool_call" && event.toolCall?.name) {
        sawNativeToolCall = true;
        if (text) {
          if (!text.includes("TOOL_CALL ") && !isProviderAnnotation(text))
            request.onTextDelta?.(text.slice(livePublished));
          blocks.push({ type: "text", text });
          text = "";
          livePublished = 0;
        }
        toolIndex += 1;
        blocks.push({
          type: "tool_call",
          callId: event.toolCall.id ?? `tool_${toolIndex}`,
          name: originalNameFor.get(event.toolCall.name) ?? event.toolCall.name,
          arguments: toolArguments(event.toolCall),
        });
      } else if (event.type === "usage" && event.usage) {
        usage = {
          ...usage,
          ...event.usage,
          ...serializedInputUsage(body, event.usage.inputTokens ?? (usage?.inputTokenSource === "reported" ? usage.inputTokens : undefined)),
          ...(event.usage.outputTokens !== undefined
            ? { outputTokens: event.usage.outputTokens }
            : {}),
        };
      } else if (event.type === "error") {
        const metadata = safeRunnerErrorMetadata(event);
        throw new ProviderTransportError(
          event.error ?? "Account runner stream failed.",
          metadata.status ?? response.status,
          metadata.code,
          metadata.retryAfterMs
        );
      }
    }
    if (text) {
      if (!text.includes("TOOL_CALL ") && !isProviderAnnotation(text))
        request.onTextDelta?.(text.slice(livePublished));
      blocks.push(
        ...(sawNativeToolCall
          ? [{ type: "text" as const, text }]
          : normalizeTextualToolCalls(text, wireNames, originalNameFor))
      );
    }
    return {
      blocks,
      stopReason: blocks.some((block) => block.type === "tool_call")
        ? "tool_calls"
        : "end_turn",
      usage,
    };
  }
}

function normalizeTextualToolCalls(
  text: string,
  wireNames: ReadonlyMap<string, string>,
  originalNameFor: ReadonlyMap<string, string>
): AssistantBlock[] {
  const blocks: AssistantBlock[] = [];
  const textLines: string[] = [];
  const flushText = () => {
    if (textLines.length === 0) return;
    const value = textLines.join("\n");
    if (value) blocks.push({ type: "text", text: value });
    textLines.length = 0;
  };

  for (const line of text.split(/\r?\n/)) {
    let remaining = line;
    while (remaining) {
      const markerIndex = remaining.indexOf("TOOL_CALL ");
      if (markerIndex < 0) {
        if (remaining.trim() && !isProviderAnnotation(remaining)) {
          textLines.push(remaining);
        }
        break;
      }
      const prefix = remaining.slice(0, markerIndex);
      if (prefix.trim() && !isProviderAnnotation(prefix)) {
        textLines.push(prefix);
      }
      const parsed = parseTextualToolCallAt(
        remaining,
        markerIndex + "TOOL_CALL ".length
      );
      if (!parsed) {
        textLines.push(remaining);
        break;
      }
      const originalName = originalNameFor.get(parsed.record.name) ??
        (wireNames.has(parsed.record.name) ? parsed.record.name : undefined);
      if (!originalName) {
        textLines.push(remaining);
        break;
      }
      flushText();
      blocks.push({
        type: "tool_call",
        callId: parsed.record.id,
        name: originalName,
        arguments: parsed.record.arguments,
      });
      remaining = remaining.slice(parsed.end);
    }
  }
  flushText();
  return blocks;
}

type TextualToolCallRecord = {
  id: string;
  name: string;
  arguments: unknown;
};

function parseTextualToolCall(value: string): TextualToolCallRecord | undefined {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof parsed.id !== "string" ||
      parsed.id.length === 0 ||
      typeof parsed.name !== "string" ||
      parsed.name.length === 0
    ) {
      return undefined;
    }
    return {
      id: parsed.id,
      name: parsed.name,
      arguments: parsed.arguments ?? {},
    };
  } catch {
    return undefined;
  }
}

function parseTextualToolCallAt(
  value: string,
  start: number
): { record: TextualToolCallRecord; end: number } | undefined {
  const end = balancedJsonObjectEnd(value, start);
  if (end === undefined) return undefined;
  const record = parseTextualToolCall(value.slice(start, end));
  return record ? { record, end } : undefined;
}

function balancedJsonObjectEnd(value: string, start: number): number | undefined {
  if (value[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}" && --depth === 0) {
      return index + 1;
    }
  }
  return undefined;
}

function isProviderAnnotation(value: string): boolean {
  return /^(?:RTLU\b|【|analysis\b.*\bto=|commentary\b.*\bto=|recipient_name=|to=functions\.)/i.test(
    value.trim()
  );
}

async function currentImageAttachments(
  messages: readonly AgentMessage[],
  options: Pick<
    AccountRunnerModelOptions,
    "inputCapabilities" | "readArtifact"
  >
): Promise<Array<{
  category: "image";
  filename: string;
  mimeType: string;
  base64Data: string;
}>> {
  if (options.inputCapabilities?.image !== true) return [];
  let latestAssistant = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "assistant") {
      latestAssistant = index;
      break;
    }
  }
  const images = new Map<
    string,
    { hash: string; mediaType: string; label?: string }
  >();
  for (const message of messages.slice(latestAssistant + 1)) {
    if (message.role !== "tool" || Array.isArray(message.content)) continue;
    const result = message.content as ToolResult;
    for (const block of result.content ?? []) {
      if (block.type !== "artifact" || !block.mediaType.startsWith("image/")) {
        continue;
      }
      images.set(block.hash, block);
    }
  }
  if (images.size === 0) return [];
  if (!options.readArtifact) {
    throw new Error("Image-capable account runtime has no artifact reader.");
  }
  return await Promise.all(
    [...images.values()].map(async (image) => {
      const bytes = await options.readArtifact!(image.hash);
      return {
        category: "image" as const,
        filename: imageFilename(image.label, image.mediaType, image.hash),
        mimeType: image.mediaType,
        base64Data: bytes.toString("base64"),
      };
    })
  );
}

function imageFilename(
  label: string | undefined,
  mediaType: string,
  hash: string
): string {
  const extension = mediaType === "image/jpeg"
    ? ".jpg"
    : mediaType === "image/webp"
      ? ".webp"
      : ".png";
  const base = label?.trim() || `artifact-${hash.slice(0, 12)}`;
  return base.toLowerCase().endsWith(extension) ? base : `${base}${extension}`;
}

function toRunnerMessage(
  message: AgentMessage,
  wireNames?: ReadonlyMap<string, string>
): {
  role: "system" | "user" | "assistant";
  content: string;
} {
  if (message.role === "tool") {
    return {
      role: "user",
      content: `TOOL_RESULT\n${serializeToolResult(message.content as ToolResult)}`,
    };
  }
  if (typeof message.content === "string") {
    return { role: message.role, content: message.content };
  }
  if (Array.isArray(message.content)) {
    return {
      role: message.role,
      content: message.content
      // Reasoning is only sent back where a provider profile asks for it.
      .filter((block) => block.type !== "reasoning")
      .map((block) =>
        block.type === "text"
          ? block.text
          : `TOOL_CALL ${JSON.stringify({
              id: block.callId,
              name: wireNames?.get(block.name) ?? block.name,
              arguments: block.arguments,
            })}`
      )
      .join("\n"),
    };
  }
  return {
    role: "user",
    content: `TOOL_RESULT\n${serializeToolResult(message.content)}`,
  };
}

function serializeToolResult(result: ToolResult): string {
  return JSON.stringify({
    callId: result.callId,
    toolName: result.toolName,
    isError: result.isError,
    error: result.error,
    content: result.content,
  });
}

function toRunnerTool(tool: ToolDefinition, wireName: string) {
  return {
    name: wireName,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  };
}

function buildWireToolNames(tools: readonly ToolDefinition[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const tool of tools) {
    const normalized = tool.name
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "tool";
    let candidate = normalized.slice(0, 64);
    let suffix = 2;
    while (used.has(candidate)) {
      const marker = `_${suffix}`;
      candidate = `${normalized.slice(0, 64 - marker.length)}${marker}`;
      suffix += 1;
    }
    used.add(candidate);
    result.set(tool.name, candidate);
  }
  return result;
}

function toolArguments(
  call: NonNullable<Extract<RunnerEvent, { type: "tool_call" }>["toolCall"]>
): unknown {
  if (call.arguments) return call.arguments;
  if (call.argumentsJson) return parseToolArgumentsJson(call.argumentsJson);
  return {};
}

async function* readSse(response: Response): AsyncIterable<RunnerEvent> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + match[0].length);
        const event = parseSseBlock(block);
        if (event) yield event;
      }
    }
    const tail = parseSseBlock(buffer);
    if (tail) yield tail;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

function parseSseBlock(block: string): RunnerEvent | undefined {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data || data === "[DONE]") return undefined;
  try {
    return JSON.parse(data) as RunnerEvent;
  } catch {
    return { type: "token", content: data };
  }
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function safeRunnerErrorMetadata(event: Extract<RunnerEvent, { type: "error" }>): {
  status?: number;
  code?: string;
  retryAfterMs?: number;
} {
  const nested = event.errorMetadata;
  const statusCandidate = nested?.statusCode ?? event.status;
  const codeCandidate = nested?.code ?? event.code;
  const retryAfterCandidate = nested?.retryAfterMs ?? event.retryAfterMs;
  return {
    ...(Number.isInteger(statusCandidate) &&
    statusCandidate! >= 100 &&
    statusCandidate! <= 599
      ? { status: statusCandidate }
      : {}),
    ...(typeof codeCandidate === "string" &&
    /^[A-Za-z0-9_.-]{1,64}$/.test(codeCandidate)
      ? { code: codeCandidate }
      : {}),
    ...(typeof retryAfterCandidate === "number" &&
    Number.isFinite(retryAfterCandidate) &&
    retryAfterCandidate >= 0
      ? { retryAfterMs: Math.round(retryAfterCandidate) }
      : {}),
  };
}
