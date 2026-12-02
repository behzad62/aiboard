import type {
  NativeTool,
  ToolCallBlock,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
  ValidationResult,
} from "./agent-contracts.js";

export type { ValidationResult } from "./agent-contracts.js";

export type AgentProtocolErrorCode =
  | "duplicate_call_id"
  | "invalid_call_id"
  | "invalid_lifecycle_batch";

export class AgentProtocolError extends Error {
  constructor(readonly code: AgentProtocolErrorCode, message: string) {
    super(message);
    this.name = "AgentProtocolError";
  }
}

export interface AgentToolRuntime {
  definitions(): ToolDefinition[];
  isLifecycleTool(name: string): boolean;
  isReadOnlyTool(name: string): boolean;
  assertUniqueCallIds(
    calls: readonly ToolCallBlock[],
    seenCallIds: ReadonlySet<string>
  ): void;
  invoke(
    call: ToolCallBlock,
    context: ToolExecutionContext
  ): Promise<ToolResult>;
}

export class ToolRegistry implements AgentToolRuntime {
  private readonly tools = new Map<string, NativeTool<unknown>>();

  register<TInput>(tool: NativeTool<TInput>): void {
    const name = tool.definition.name;
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(name)) {
      throw new Error(`Tool name ${name} is invalid.`);
    }
    if (!tool.definition.description.trim()) {
      throw new Error(`Tool ${name} requires a description.`);
    }
    if (this.tools.has(name)) throw new Error(`Tool ${name} is already registered.`);
    this.tools.set(name, tool as NativeTool<unknown>);
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()]
      .map((tool) => tool.definition)
      .filter((definition) => definition.modelVisible !== false)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  isLifecycleTool(name: string): boolean {
    return this.tools.get(name)?.definition.lifecycle === true;
  }

  isReadOnlyTool(name: string): boolean {
    return this.tools.get(name)?.definition.readOnly === true;
  }

  assertUniqueCallIds(
    calls: readonly ToolCallBlock[],
    seenCallIds: ReadonlySet<string>
  ): void {
    const current = new Set<string>();
    for (const call of calls) {
      if (!call.callId.trim()) {
        throw new AgentProtocolError(
          "invalid_call_id",
          "Tool call IDs must be non-empty."
        );
      }
      if (seenCallIds.has(call.callId) || current.has(call.callId)) {
        throw new AgentProtocolError(
          "duplicate_call_id",
          `Tool call ID ${call.callId} was already used.`
        );
      }
      current.add(call.callId);
    }
  }

  async invoke(
    call: ToolCallBlock,
    context: ToolExecutionContext
  ): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      // A model called review_task's claimDispositions argument as a tool, twice (tunnel run).
      const owner = [...this.tools.values()].find((candidate) => {
        const properties = (candidate.definition.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
        return candidate.definition.modelVisible !== false && properties !== undefined && Object.hasOwn(properties, call.name);
      });
      return failure(call, "unknown_tool", owner
        ? `Tool ${call.name} is not registered; ${call.name} is an argument of ${owner.definition.name}. Call ${owner.definition.name} with it.`
        : `Tool ${call.name} is not registered.`);
    }
    const malformed = malformedArgumentsInfo(call.arguments);
    if (malformed !== undefined) {
      // The provider sent arguments that are not valid JSON (or truncated mid-JSON at max_tokens).
      // Validating the wrapper object would report a missing field ("revision ... is required"),
      // which told a model nothing about its real mistake.
      const message = malformedArgumentsMessage(call.name, malformed);
      return {
        ...failure(call, "invalid_arguments_json", message),
        error: { code: "invalid_arguments_json", message },
      };
    }
    if (isOmittedArgumentsPlaceholder(call.arguments)) {
      // A verifier resent the history placeholder of its own earlier verdict as the verdict, and
      // was told only "unknown fields: omittedArguments" (tunnel run).
      const message = `Arguments for ${call.name} are the history placeholder of an earlier call, not arguments. Send the complete arguments again.`;
      return {
        ...failure(call, "invalid_arguments", message),
        error: { code: "invalid_arguments", message, issues: [message] },
      };
    }
    let validation: ValidationResult<unknown>;
    try {
      validation = tool.validate(call.arguments);
    } catch (error) {
      return failure(
        call,
        "invalid_arguments",
        error instanceof Error ? error.message : "Tool argument validation failed."
      );
    }
    if (!validation.ok) {
      // The model reads the message text, not `issues`: without them a coverage reviewer re-sent an
      // 8.7k-character verdict guessing at the fault (tunnel run).
      const message = `Arguments for ${call.name} are invalid: ${validation.issues.slice(0, 8).join("; ")}`;
      return {
        ...failure(call, "invalid_arguments", message),
        error: {
          code: "invalid_arguments",
          message,
          issues: [...validation.issues],
        },
      };
    }
    try {
      const output = await tool.execute(validation.value, {
        ...context,
        callId: call.callId,
        toolName: call.name,
      });
      if (output.lifecycle && tool.definition.lifecycle !== true) {
        return failure(
          call,
          "invalid_lifecycle_signal",
          `Non-lifecycle tool ${call.name} returned a lifecycle signal.`
        );
      }
      return { callId: call.callId, toolName: call.name, ...output };
    } catch (error) {
      return failure(
        call,
        "tool_execution_failed",
        error instanceof Error ? error.message : "Tool execution failed."
      );
    }
  }
}

/** The stub agent-loop puts in place of a settled call's bulky arguments. */
function isOmittedArgumentsPlaceholder(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 && Object.hasOwn(value, "omittedArguments");
}

function failure(
  call: ToolCallBlock,
  code: string,
  message: string
): ToolResult {
  return {
    callId: call.callId,
    toolName: call.name,
    content: [{ type: "text", text: message }],
    isError: true,
    error: { code, message },
  };
}

interface MalformedArgumentsInfo {
  raw: string;
  truncatedAtMaxTokens: boolean;
  truncatedBytes?: number;
}

function malformedArgumentsInfo(value: unknown): MalformedArgumentsInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record._malformedArgumentsJson !== "string") return undefined;
  const keys = Object.keys(record);
  const allowedKeys = new Set(["_malformedArgumentsJson", "_truncatedAtMaxTokens", "_truncatedBytes"]);
  if (!keys.every((key) => allowedKeys.has(key))) return undefined;
  return {
    raw: record._malformedArgumentsJson,
    truncatedAtMaxTokens: record._truncatedAtMaxTokens === true,
    ...(typeof record._truncatedBytes === "number" ? { truncatedBytes: record._truncatedBytes } : {}),
  };
}

function malformedArgumentsMessage(toolName: string, info: MalformedArgumentsInfo): string {
  if (info.truncatedAtMaxTokens) {
    const size = info.truncatedBytes !== undefined ? info.truncatedBytes : info.raw.length;
    const hint = size === 0
      ? "Keep your internal reasoning brief and emit a concise JSON payload so reasoning plus arguments fit comfortably within the output limit."
      : "Retry with a much more concise payload (shorter descriptions, compact acceptance criteria, no repeated prose) so reasoning plus the full JSON object fit comfortably within the output limit.";
    return `Tool call ${toolName} was NOT executed because the model response hit max_tokens mid-JSON (${size} bytes received before truncation; reasoning/thinking and tool arguments share the output token cap). ${hint}`;
  }
  const raw = info.raw;
  let detail = "the arguments could not be parsed";
  try {
    JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const position = Number(/position (\d+)/.exec(reason)?.[1]);
    detail = Number.isFinite(position)
      ? `${reason.split(" in JSON")[0]} at character ${position} of ${raw.length}, near: ${JSON.stringify(raw.slice(Math.max(0, position - 80), position + 40))}`
      : reason;
  }
  return `Arguments for ${toolName} are not valid JSON (${detail}). Check bracket/brace nesting and string escaping before that point; for a very large payload, resend it carefully as one complete JSON object.`;
}
