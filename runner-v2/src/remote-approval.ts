import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { screenshotSchema } from "./screenshot-capture.js";
import { desktopApprovalDescription, desktopOperationForTool } from "./desktop-tools.js";
import { desktopOperations } from "./desktop-contracts.js";
import { gatewayCallSchema } from "./mcp-gateway-tools.js";
import { SHELL_NAMES } from "./shell-inventory.js";

export const APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "process.start", "process.run", "process.write_stdin", "process.interact", "process.signal", "mcp_tool_call", "image.capture_screenshot",
  ...desktopOperations.map((operation) => "desktop." + operation),
]);

export interface CommandApprovalSummary {
  readonly jobId: string;
  readonly code: string;
  readonly toolName: string;
  readonly executable: string;
  readonly argumentCount: number;
  readonly commandLine: string;
  readonly cwdCategory: "inside launch dir" | "outside" | "not applicable";
}

export interface CommandApprovalRequest {
  readonly summary: CommandApprovalSummary;
  readonly nonce: string;
  /** The conversation that asked (remoteSessionCode), shown only here; the dashboard gets its label from the relay. */
  readonly session?: string;
}

/** How long a waiting command stays answerable; the request's own expiry can make it shorter. */
export const COMMAND_APPROVAL_WINDOW_MS = 5 * 60_000;

/** One waiting command as the dashboard is told about it. The nonce only ever goes back in a signed answer. */
export interface CommandApprovalNotice extends CommandApprovalSummary {
  readonly nonce: string;
  readonly expiresAt: string;
}

/** What the person starting `aiboard remote --approve-commands` is told. */
export function commandApprovalsMessage(relayOrigin: string | undefined, hasTerminal: boolean): string {
  const page = relayOrigin ? relayOrigin + "/approvals" : undefined;
  const where = hasTerminal && page ? "in this terminal or at " + page
    : hasTerminal ? "in this terminal"
      : page ? "at " + page + " (this terminal cannot answer)" : "nowhere: this terminal cannot answer";
  return "Command approvals are on. Each remote command waits up to 5 minutes for your answer " + where + ".";
}

type TtyInput = Readable & {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

/** Validate only the admitted process payload, before constructing anything displayed. */
export function commandApprovalSummary(jobId: string, code: string, toolName: string, payload: unknown,
  workspace: string, forceWorkspace = false): CommandApprovalSummary {
  if (!APPROVAL_TOOLS.has(toolName) || !isRecord(payload)) throw new Error("Invalid approval payload.");
  if (desktopOperationForTool(toolName)) {
    const description = desktopApprovalDescription(toolName, payload);
    const displayed = escapeControls(description, 200);
    if (toolName === "desktop.batch" && displayed !== description) throw new Error("Batch approval summary cannot be displayed completely.");
    return Object.freeze({ jobId, code, toolName, executable: "Native desktop",
      argumentCount: Object.keys(payload).length, commandLine: displayed, cwdCategory: "not applicable" });
  }
  if (toolName === "image.capture_screenshot") {
    const input = screenshotSchema.parse(payload);
    const target = input.target === "window" ? input.windowTitle : input.target === "monitor" ? String(input.monitor ?? "primary") :
      `${input.x},${input.y} ${input.width}Ã—${input.height}`;
    return Object.freeze({ jobId, code, toolName, executable: "Desktop screenshot", argumentCount: 1,
      commandLine: escapeControls(input.target === "window" ? `Desktop pixels within foreground window: ${target}` : `${input.target} ${target}`, 200), cwdCategory: "not applicable" });
  }
  if (toolName === "mcp_tool_call") {
    const input = gatewayCallSchema.parse(payload);
    return Object.freeze({ jobId, code, toolName, executable: input.serverId, argumentCount: Object.keys(input.arguments ?? {}).length,
      commandLine: escapeControls(input.toolName, 200), cwdCategory: "not applicable" });
  }
  const launch = toolName === "process.start" || toolName === "process.run";
  const allowed = toolName === "process.start" ? ["command", "args", "cwd", "env", "interactive", "until", "waitMs", "render"] :
    toolName === "process.run" ? ["command", "args", "shell", "script", "cwd", "env", "timeoutMs", "render", "search", "shellSession"] :
    toolName === "process.write_stdin" ? ["processId", "writeId", "data", "appendNewline", "closeInput"] :
    toolName === "process.interact" ? ["processId", "data", "appendNewline", "closeInput", "until", "waitMs", "cursor", "stream", "maxBytes", "render", "lines"] :
      ["processId", "signal", "otherSession"];
  if (Object.keys(payload).some((key) => !allowed.includes(key))) throw new Error("Invalid approval payload.");
  let executable = "";
  let args: string[] = [];
  if (launch) {
    const command = typeof payload.command === "string" && payload.command.length > 0;
    const shell = toolName === "process.run" && (SHELL_NAMES as readonly string[]).includes(String(payload.shell)) && typeof payload.script === "string";
    if (command === shell || (payload.args !== undefined && (!Array.isArray(payload.args) || !payload.args.every((item) => typeof item === "string"))) ||
      (payload.cwd !== undefined && typeof payload.cwd !== "string") ||
      (payload.env !== undefined && (!isRecord(payload.env) || !Object.values(payload.env).every((item) => typeof item === "string"))) ||
      (payload.interactive !== undefined && typeof payload.interactive !== "boolean") ||
      (payload.timeoutMs !== undefined && (!Number.isSafeInteger(payload.timeoutMs) || Number(payload.timeoutMs) < 1)) ||
      (payload.shellSession !== undefined && (!shell || typeof payload.shellSession !== "string")) ||
      (shell && payload.args !== undefined) || (command && (payload.shell !== undefined || payload.script !== undefined))) {
      throw new Error("Invalid approval payload.");
    }
    executable = shell ? String(payload.shell) : String(payload.command);
    args = shell ? [String(payload.script)] : (payload.args as string[] | undefined) ?? [];
  } else if (toolName === "process.write_stdin" || toolName === "process.interact") {
    // process.interact carries no model writeId: its write identity is the admitted call.
    if (typeof payload.processId !== "string" || !payload.processId ||
      (toolName === "process.write_stdin" && (typeof payload.writeId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(payload.writeId))) ||
      (payload.data !== undefined && typeof payload.data !== "string") ||
      (payload.appendNewline !== undefined && typeof payload.appendNewline !== "boolean") ||
      (payload.closeInput !== undefined && typeof payload.closeInput !== "boolean")) throw new Error("Invalid approval payload.");
  } else if (typeof payload.processId !== "string" || !payload.processId ||
    !["SIGTERM", "SIGINT", "SIGKILL"].includes(String(payload.signal)) || (payload.otherSession !== undefined && typeof payload.otherSession !== "boolean")) {
    throw new Error("Invalid approval payload.");
  }
  const basename = executable.split(/[\\/]/).pop() ?? "";
  let line = "";
  if (launch) {
    for (const part of [basename, ...args]) {
      if (line.length >= 200) break;
      line += (line ? " " : "") + escapeControls(part, 200 - line.length - (line ? 1 : 0));
    }
  }
  return Object.freeze({
    jobId, code, toolName, executable: escapeControls(basename, 200), argumentCount: args.length,
    commandLine: line.slice(0, 200),
    cwdCategory: launch ? cwdCategory(workspace, forceWorkspace ? "." : typeof payload.cwd === "string" ? payload.cwd : ".") : "not applicable",
  });
}

function cwdCategory(workspace: string, cwd: string): "inside launch dir" | "outside" {
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(resolve(workspace, cwd));
    const part = relative(root, target);
    return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep)) ? "inside launch dir" : "outside";
  } catch { return "outside"; }
}

function escapeControls(value: string, limit: number): string {
  let output = "";
  for (const character of value) {
    const code = character.codePointAt(0)!;
    const escaped = code < 0x20 || (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
      ? "\\u" + code.toString(16).padStart(4, "0") : character;
    if (output.length + escaped.length > limit) break;
    output += escaped;
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one local key. A non-TTY, disconnect or abort supplies no decision. */
export async function promptCommandApproval(request: CommandApprovalRequest, input: TtyInput,
  write: (text: string) => void, signal?: AbortSignal, interrupt?: () => void): Promise<boolean | undefined> {
  if (!input.isTTY || !input.setRawMode || signal?.aborted) return undefined;
  const summary = request.summary;
  write("\nRemote command approval " + summary.code + " (job " + summary.jobId + ")\n" +
    "Tool: " + summary.toolName + "\nExecutable: " + (summary.executable || "(not available)") +
    "\nArguments: " + summary.argumentCount + "\nCommand: " + (summary.commandLine || "(not available)") +
    "\nCwd: " + summary.cwdCategory + (request.session ? "\nSession: " + request.session : "") + "\nAllow? [y/N] ");
  return await new Promise<boolean | undefined>((finish) => {
    let done = false;
    const wasRaw = input.isRaw === true;
    const settle = (answer?: boolean) => {
      if (done) return;
      done = true;
      input.off("data", onData); input.off("end", onEnd); input.off("error", onEnd);
      signal?.removeEventListener("abort", onEnd);
      try { input.setRawMode?.(wasRaw); } catch { /* stdin may already have closed */ }
      input.pause();
      write("\n");
      finish(answer);
    };
    const onData = (chunk: Buffer | string) => {
      const key = String(chunk)[0];
      if (key === "\u0003") { settle(); interrupt?.(); }
      else if (key !== undefined) settle(key === "y" || key === "Y");
    };
    const onEnd = () => settle();
    input.once("data", onData); input.once("end", onEnd); input.once("error", onEnd);
    signal?.addEventListener("abort", onEnd, { once: true });
    try { input.setRawMode!(true); input.resume(); } catch { settle(); }
  });
}
