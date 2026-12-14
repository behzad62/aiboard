import { createHash } from "node:crypto";
import type {
  AgentActor,
  ToolAccessRequest,
  ToolCallBlock,
  ToolEffect,
  ToolExecutionContext,
  ToolResult,
} from "./agent-contracts.js";

export type ToolLedgerEventType =
  | "tool.started"
  | "tool.retry_started"
  | "tool.completed";

export interface ToolLedgerEvent {
  sequence: number;
  key: string;
  type: ToolLedgerEventType;
  fingerprint: string;
  occurredAt: string;
  result?: ToolResult;
  runId?: string;
  sessionId?: string;
  callId?: string;
  toolName?: string;
  extensionId?: string;
  effect?: ToolEffect;
  access?: ToolAccessRequest;
  actor?: AgentActor;
  outsideWorkspace?: boolean;
}

export interface BeginToolInvocation {
  key: string;
  fingerprint: string;
  callId: string;
  toolName: string;
  extensionId?: string;
  runId: string;
  sessionId: string;
  replaySafe: boolean;
  effect: ToolEffect;
  access: ToolAccessRequest;
  actor?: AgentActor;
  outsideWorkspace: boolean;
  occurredAt: string;
}

export type ToolLedgerDecision =
  | { state: "new" }
  | { state: "completed"; result: ToolResult }
  | { state: "in_doubt" }
  | { state: "conflict" };

export interface ToolInvocationLedger {
  begin(input: BeginToolInvocation): ToolLedgerDecision;
  complete(
    key: string,
    fingerprint: string,
    result: ToolResult,
    occurredAt: string
  ): void;
  events(key: string): ToolLedgerEvent[];
  listRun(runId: string): ToolLedgerEvent[];
  listSession?(runId: string, sessionId: string): ToolLedgerEvent[];
  close(): void;
}

export function toolInvocationKey(
  context: Pick<ToolExecutionContext, "runId" | "sessionId">,
  callId: string
): string {
  return `${context.runId}\0${context.sessionId}\0${callId}`;
}

export function toolInvocationFingerprint(call: ToolCallBlock): string {
  const canonical = canonicalJson([call.name, call.arguments]);
  // Desktop tools have no legacy fingerprints and do not need argument reconstruction.
  // Preserve compatibility with historical evidence consumers for other tool classes.
  return call.name.startsWith("desktop.") ? "sha256:" + createHash("sha256").update(canonical, "utf8").digest("hex") : canonical;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
