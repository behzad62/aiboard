import { z } from "zod/v4";
import type { ArtifactStore } from "./artifact-store.js";
import { originalImageOutput } from "./image-tools.js";
import { probeImage } from "./image-inspection.js";
import type { NativeTool, ValidationResult } from "./agent-contracts.js";
import { DesktopExecutionError, desktopInputSchema, desktopOperations, desktopRequestSchema,
  type DesktopBackend, type DesktopOperation, type ParsedDesktopRequest } from "./desktop-contracts.js";

const descriptions: Record<DesktopOperation, string> = {
  snapshot: "Capture foreground visible window pixels and a bounded accessibility tree together; optionally mark numbered elements. Screenshots may contain private visible content. Requires owner approval.",
  batch: "Execute up to four individually validated click, move, scroll or keypress actions in one observed window. Stops at first failure; prior effects are not undone or replayed.",
  clipboard_get: "Read bounded plain Unicode clipboard text and its sequence; complex formats are refused. Clipboard contents may be sensitive.",
  clipboard_set: "Replace only plain text or empty clipboard with Unicode text if the approved expected sequence still matches; complex formats are refused. This is a deliberate persistent replacement.",
  windows_list: "List visible desktop windows with backend-scoped identities. Requires desktop access.",
  window_focus: "Activate an observed desktop window and confirm foreground focus.",
  paste_text: "Paste literal Unicode text, including line breaks, tabs and braces, into the focused control of an observed window. Set focus=true to activate the target within the same operation. Submit with one Enter only after exact readback in the same initially empty editable control. If readback is unavailable, paste without submission, verify insertion, then send Enter separately. Dispatch alone does not prove insertion.",
  click: "Click screen coordinates or a freshly observed elementId in the visible foreground target window. Element targeting re-resolves and hit-tests identity before dispatch.",
  keypress: "Dispatch one structured keyboard chord to the observed foreground window.",
  scroll: "Scroll at screen coordinates or a fresh elementId within the foreground target. Positive steps scroll up or right.",
  move: "Move the cursor without clicking to coordinates or a fresh accessibility element in the foreground target.",
  drag: "Dispatch a bounded left-button drag between two visible points of the same foreground window (8â€“2000 pixels).",
  wait_for: "Wait up to 4 seconds for the observed window to be active or an exact accessible name/control type condition. Does not read edit values or change focus. A timeout is not evidence of absence.",
  window_resize: "Maximize or change the bounds of the observed foreground window, returning its actual bounds.",
  inspect: "Inspect a bounded control or raw accessibility tree, focus and native edit metadata; does not return text or value pattern contents. Use observed elementId for clicks.",
};

export function desktopOperationForTool(name: string): DesktopOperation | undefined {
  return desktopOperations.find((operation) => name === "desktop." + operation);
}
export function isDesktopRead(operation: DesktopOperation): boolean {
  return operation === "windows_list" || operation === "inspect" || operation === "wait_for" || operation === "snapshot" || operation === "clipboard_get";
}
export function parseDesktopToolInput(operation: DesktopOperation, input: unknown): ValidationResult<ParsedDesktopRequest> {
  const parsed = desktopInputSchema(operation).safeParse(input);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((issue) => issue.message) };
  const request = desktopRequestSchema.safeParse({ ...(parsed.data as object), operation });
  if (!request.success) return { ok: false, issues: request.error.issues.map((issue) => issue.message) };
  if (request.data.operation === "batch") {
    try { batchApprovalDescription(request.data); }
    catch { return { ok: false, issues: ["Batch approval summary exceeds 200 characters; split into smaller batches."] }; }
  }
  return { ok: true, value: request.data };
}

/** Native definitions shared by future platform backends. Do not register in an ungoverned surface. */
export function createDesktopTools(backend: DesktopBackend, artifacts?: ArtifactStore): NativeTool<unknown>[] {
  return desktopOperations.map((operation): NativeTool<ParsedDesktopRequest> => {
    const name = "desktop." + operation;
    const readOnly = isDesktopRead(operation);
    return {
      definition: { name, description: descriptions[operation],
        inputSchema: { ...z.toJSONSchema(desktopInputSchema(operation), { io: "input" }), type: "object" },
        readOnly, effect: readOnly ? "none" : "external" },
      validate: (input) => parseDesktopToolInput(operation, input),
      assessAccess: () => ({ capability: name }),
      execute: async (input, context) => {
        if (!context.desktop?.authorize()) throw new Error("Desktop access was not authorized.");
        if (input.operation === "batch") {
          let completed = 0, actionStarted = false, lastStop: "no_effect" | "effect_outcome_unknown" | undefined;
          try {
            for (const action of input.actions) {
              actionStarted = false;
              context.signal?.throwIfAborted();
              if (!context.desktop.authorize()) throw new Error("Batch authorization withdrawn.");
              lastStop = undefined;
              actionStarted = true;
              await backend.execute({ ...action, target: input.target }, {
                authorize: () => context.desktop!.authorize(), stopped: effect => { lastStop = effect; },
              }, context.signal);
              if (!lastStop) throw new Error("Action has no verified stop evidence.");
              completed++;
              context.desktop.batchProgress?.(completed);
            }
          } catch {
            if (!actionStarted || lastStop) context.desktop.stopped?.(completed || (actionStarted && lastStop !== "no_effect") ? "effect_outcome_unknown" : "no_effect");
            const message = "Batch stopped after " + completed + " of " + input.actions.length + " actions; inspect before issuing further actions.";
            // Return evidence even when the signal has been aborted; a thrown cancellation
            // would otherwise lose the preceding dispatch count at the broker boundary.
            return { content: [{ type: "json", value: { operation: "batch", completed, total: input.actions.length,
              stopped: !actionStarted || !!lastStop, status: completed || (actionStarted && lastStop !== "no_effect") ? "outcome_unknown" : "failed" } }],
              isError: true, error: { code: "desktop_batch_stopped", message } };
          }
          context.desktop.stopped?.("effect_outcome_unknown");
          return { content: [{ type: "text", text: JSON.stringify({ operation: "batch", completed, dispatched: true }) }], isError: false };
        }
        let result: Awaited<ReturnType<DesktopBackend["execute"]>>;
        try { result = await backend.execute(input, context.desktop, context.signal); }
        catch (error) {
          if (!(error instanceof DesktopExecutionError)) throw error;
          return { content: [{ type: "text", text: error.message }], isError: true, error: { code: error.code, message: error.message } };
        }
        if (result.operation === "snapshot") {
          if (!artifacts || !result.image) throw new Error("Desktop snapshot image delivery is unavailable.");
          const { image, ...metadata } = result;
          const { data, ...imageMetadata } = image;
          const bytes = Buffer.from(data, "base64");
          const decoded = probeImage(bytes);
          if (decoded.mediaType !== image.mimeType || decoded.width !== image.width || decoded.height !== image.height || bytes.length > 110000) {
            throw new Error("Desktop snapshot image metadata did not match its captured bytes.");
          }
          const output = await originalImageOutput(artifacts, bytes, "Desktop accessibility snapshot", 110000);
          return { ...output, content: [{ type: "text", text: JSON.stringify({ ...metadata, image: imageMetadata }) }, ...output.content] };
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }], isError: false };
      },
    };
  }) as NativeTool<unknown>[];
}

/** Approval text contains target identity and action metadata, never the literal clipboard payload. */
export function desktopApprovalDescription(name: string, input: unknown): string {
  const operation = desktopOperationForTool(name);
  if (!operation) throw new Error("Unknown desktop tool.");
  const parsed = parseDesktopToolInput(operation, input);
  if (!parsed.ok) throw new Error("Invalid desktop approval payload.");
  const request = parsed.value;
  const target = "target" in request ? ` window ${request.target.windowId} (PID ${request.target.processId})` : "";
  switch (request.operation) {
    case "snapshot": return "Capture visible window pixels and accessibility metadata for" + target + ", annotated=" + request.annotated;
    case "clipboard_get": return "Read current plain-text clipboard contents and sequence";
    case "clipboard_set": return "Replace clipboard at sequence " + request.expectedSequence + " with " + request.text.length + " UTF-16 units";
    case "batch": return batchApprovalDescription(request);
    case "paste_text": return `Paste ${request.text.length} UTF-16 units to${target}; focus=${request.focus}; submit=${request.submit}`;
    case "click": return request.elementId ? "Click" + target + " element " + request.elementId + ", " + request.button + ", count=" + request.count : `Click${target} at (${request.x},${request.y}), ${request.button}, count=${request.count}`;
    case "move": return "Move cursor" + target + (request.elementId ? " to element " + request.elementId : " to (" + request.x + "," + request.y + ")");
    case "drag": return "Drag" + target + " from (" + request.from.x + "," + request.from.y + ") to (" + request.to.x + "," + request.to.y + ")";
    case "wait_for": return "Wait" + target + ", condition=" + request.condition + ", timeoutMs=" + request.timeoutMs;
    case "scroll": if (request.elementId) return "Scroll" + target + " element " + request.elementId + ", " + request.axis + ", steps=" + request.steps; return `Scroll${target} at (${request.x},${request.y}), ${request.axis}, steps=${request.steps}`;
    case "keypress": return `Keypress${target}: ${[...request.modifiers, request.key].join("+")}`;
    case "window_resize": return request.mode === "maximize" ? `Maximize${target}` :
      `Resize${target}: (${request.x},${request.y}) ${request.width}x${request.height}`;
    case "inspect": return `Inspect${target}, view=${request.view}, maxDepth=${request.maxDepth}, maxElements=${request.maxElements}`;
    case "window_focus": return `Focus${target}`;
    case "windows_list": return "List visible desktop windows and titles";
  }
}

function batchApprovalDescription(request: Extract<ParsedDesktopRequest, { operation: "batch" }>): string {
  const target = " window " + request.target.windowId + " (PID " + request.target.processId + ")";
  const summary = "Batch" + target + ": " + request.actions.map(action => {
    if (action.operation === "keypress") return "Key " + [...action.modifiers, action.key].join("+");
    const location = action.elementId ?? "(" + action.x + "," + action.y + ")";
    if (action.operation === "move") return "Move " + location;
    if (action.operation === "scroll") return "Scroll " + location + " " + action.axis + " " + action.steps;
    return "Click " + location + " " + action.button + " x" + action.count;
  }).join("; ");
  // Approval transport currently supports 200 characters. Never silently omit actions.
  if (summary.length > 200) throw new Error("Batch approval summary exceeds 200 characters; split into smaller batches.");
  return summary;

}
