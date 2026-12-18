import { z } from "zod/v4";

/** Desktop targets are identities observed from the backend, never fuzzy window titles. */
export const desktopWindowSchema = z.object({
  windowId: z.string().min(1).max(128).regex(/^[^\x00-\x20\x7f]+$/),
  processId: z.number().int().positive().max(0xffffffff),
}).strict();

const desktopCoordinate = z.number().int().min(-100000).max(100000);
const desktopSize = z.number().int().min(1).max(20000);
const elementId = z.string().regex(/^(?:control|raw):[a-f0-9]{64}$/);
const desktopView = z.enum(["control", "raw"]);
const clickLocation = (value: { x?: number; y?: number; elementId?: string }) =>
  value.elementId !== undefined ? value.x === undefined && value.y === undefined :
    value.x !== undefined && value.y !== undefined;
const point = z.strictObject({ x: desktopCoordinate, y: desktopCoordinate });
const waitSelector = z.union([
  z.strictObject({ name: z.string().min(1).max(512), controlType: z.string().min(1).max(128).optional() }),
  z.strictObject({ controlType: z.string().min(1).max(128) }),
]);
const waitCondition = z.enum(["active_window", "text_exists", "element_exists", "element_enabled", "focused_element"]);
const waitTimeout = z.number().int().min(100).max(4000).default(3000);
const waitOptions = { target: desktopWindowSchema, timeoutMs: waitTimeout, view: desktopView.default("control") };
const waitSelectorValid = (v: { condition: string; selector?: { name?: string; controlType?: string } }) =>
  v.condition === "active_window" ? v.selector === undefined :
  v.selector !== undefined && (v.condition !== "text_exists" || v.selector.name !== undefined);
const nativeEdit = z.enum(["editable", "readonly", "password", "disabled"]);
export const desktopKeySchema = z.enum([
  "Enter", "Escape", "Tab", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown",
  "Left", "Right", "Up", "Down", "Space",
  "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P",
  "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24",
  "Win", "Insert", "Apps", "PrintScreen", "Pause", "CapsLock", "NumLock", "ScrollLock",
  "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4", "Numpad5", "Numpad6",
  "Numpad7", "Numpad8", "Numpad9", "Multiply", "Add", "Subtract", "Decimal", "Divide",
]);
const modifiers = z.array(z.enum(["Control", "Alt", "Shift", "Win"])).max(4)
  .refine((items) => new Set(items).size === items.length, "Duplicate modifier");

const actionLocation = { x: desktopCoordinate.optional(), y: desktopCoordinate.optional(), elementId: elementId.optional() };
const batchAction = z.union([
  z.strictObject({ operation: z.literal("click"), ...actionLocation,
    button: z.enum(["left", "right", "middle"]).default("left"), count: z.union([z.literal(1), z.literal(2)]).default(1) }).refine(clickLocation),
  z.strictObject({ operation: z.literal("move"), ...actionLocation }).refine(clickLocation),
  z.strictObject({ operation: z.literal("scroll"), ...actionLocation, axis: z.enum(["vertical", "horizontal"]),
    steps: z.number().int().min(-10).max(10).refine(n => n !== 0) }).refine(clickLocation),
  z.strictObject({ operation: z.literal("keypress"), key: desktopKeySchema, modifiers: modifiers.default([]) })
    .refine(v => v.key !== "Win" || !v.modifiers.includes("Win")),
]);
const clipboardSequence = z.number().int().min(0).max(0xffffffff);
const clipboardText = z.string().min(1).max(16384).refine(v => !v.includes("\0"));
export const desktopRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("snapshot"), target: desktopWindowSchema, view: desktopView.default("control"),
    maxDepth: z.number().int().min(0).max(8).default(4), maxElements: z.number().int().min(1).max(50).default(40),
    annotated: z.boolean().default(true) }),
  z.strictObject({ operation: z.literal("batch"), target: desktopWindowSchema, actions: z.array(batchAction).min(1).max(4) }),
  z.strictObject({ operation: z.literal("clipboard_get") }),
  z.strictObject({ operation: z.literal("clipboard_set"), expectedSequence: clipboardSequence, text: clipboardText }),
  z.object({ operation: z.literal("windows_list") }).strict(),
  z.object({ operation: z.literal("window_focus"), target: desktopWindowSchema }).strict(),
  z.object({ operation: z.literal("click"), target: desktopWindowSchema,
    x: desktopCoordinate.optional(), y: desktopCoordinate.optional(), elementId: elementId.optional(),
    button: z.enum(["left", "right", "middle"]).default("left"),
    count: z.union([z.literal(1), z.literal(2)]).default(1),
  }).strict().refine(clickLocation, "Provide either both coordinates or one observed elementId."),
  z.object({ operation: z.literal("keypress"), target: desktopWindowSchema,
    key: desktopKeySchema, modifiers: modifiers.default([]),
  }).strict().refine((v) => v.key !== "Win" || !v.modifiers.includes("Win"), "Win cannot be both key and modifier."),
  z.object({ operation: z.literal("scroll"), target: desktopWindowSchema,
    x: desktopCoordinate.optional(), y: desktopCoordinate.optional(), elementId: elementId.optional(),
    axis: z.enum(["vertical", "horizontal"]),
    steps: z.number().int().min(-10).max(10).refine((n) => n !== 0),
  }).strict().refine(clickLocation, "Provide either both coordinates or one observed elementId."),
  z.object({ operation: z.literal("move"), target: desktopWindowSchema,
    x: desktopCoordinate.optional(), y: desktopCoordinate.optional(), elementId: elementId.optional(),
  }).strict().refine(clickLocation, "Provide either both coordinates or one observed elementId."),
  z.object({ operation: z.literal("drag"), target: desktopWindowSchema, from: point, to: point,
  }).strict().refine((v) => {
    const distance = Math.hypot(v.to.x - v.from.x, v.to.y - v.from.y);
    return distance >= 8 && distance <= 2000;
  }, "Drag must be between 8 and 2000 physical pixels."),
  z.object({ operation: z.literal("wait_for"), ...waitOptions, condition: waitCondition,
    selector: waitSelector.optional(),
  }).strict().refine(waitSelectorValid, "Supply an exact selector for an element condition; text_exists requires a name."),
  z.discriminatedUnion("mode", [
    z.object({ operation: z.literal("window_resize"), target: desktopWindowSchema,
      mode: z.literal("maximize"),
    }).strict(),
    z.object({ operation: z.literal("window_resize"), target: desktopWindowSchema,
      mode: z.literal("bounds"), x: desktopCoordinate, y: desktopCoordinate,
      width: desktopSize, height: desktopSize,
    }).strict(),
  ]),
  z.object({ operation: z.literal("inspect"), target: desktopWindowSchema,
    maxDepth: z.number().int().min(0).max(24).default(12),
    maxElements: z.number().int().min(1).max(300).default(100), view: desktopView.default("control"),
  }).strict(),
  z.object({
    operation: z.literal("paste_text"),
    target: desktopWindowSchema,
    text: z.string().min(1).max(262144).refine((text) => !text.includes("\0"), "NUL is not supported by the clipboard"),
    submit: z.boolean().default(false),
    focus: z.boolean().default(false),
  }).strict(),
]);

/** A named tool has an operation-specific schema without a redundant operation argument. */
const desktopInputSchemas = new Map<string, z.ZodType>();
for (const schema of desktopRequestSchema.options) {
  if (schema instanceof z.ZodObject) {
    const name = schema.shape.operation.value;
    const { operation: _operation, ...shape } = schema.shape;
    if (name === "click" || name === "move" || name === "scroll") {
      const common = { target: desktopWindowSchema,
        ...(name === "click" ? { button: z.enum(["left", "right", "middle"]).default("left"),
          count: z.union([z.literal(1), z.literal(2)]).default(1) } : {}),
        ...(name === "scroll" ? { axis: z.enum(["vertical", "horizontal"]),
          steps: z.number().int().min(-10).max(10).refine((n) => n !== 0) } : {}) };
      desktopInputSchemas.set(name, z.union([
        z.strictObject({ ...common, x: desktopCoordinate, y: desktopCoordinate }),
        z.strictObject({ ...common, elementId }),
      ]));
    } else if (name === "wait_for") {
      desktopInputSchemas.set(name, z.union([
        z.strictObject({ ...waitOptions, condition: z.literal("active_window") }),
        z.strictObject({ ...waitOptions, condition: z.literal("text_exists"),
          selector: z.strictObject({ name: z.string().min(1).max(512), controlType: z.string().min(1).max(128).optional() }) }),
        z.strictObject({ ...waitOptions, condition: z.enum(["element_exists", "element_enabled", "focused_element"]),
          selector: waitSelector }),
      ]));
    } else desktopInputSchemas.set(name, z.strictObject(shape));
  } else {
    desktopInputSchemas.set("window_resize", z.discriminatedUnion("mode",
      [schema.options[0].omit({ operation: true }), schema.options[1].omit({ operation: true })]));
  }
}

export const desktopOperations = [
  "windows_list", "window_focus", "paste_text", "click", "keypress", "scroll", "window_resize", "inspect", "move", "drag", "wait_for", "snapshot", "batch", "clipboard_get", "clipboard_set",
] as const;
export type DesktopOperation = typeof desktopOperations[number];

export function desktopInputSchema(operation: DesktopOperation): z.ZodType {
  const schema = desktopInputSchemas.get(operation);
  if (!schema) throw new Error("Unknown desktop operation.");
  return schema;
}

export type DesktopRequest = z.input<typeof desktopRequestSchema>;
export type ParsedDesktopRequest = z.output<typeof desktopRequestSchema>;
export const desktopResultSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("windows_list"), windows: z.array(desktopWindowSchema.extend({
    title: z.string(), foreground: z.boolean(),
  })) }).strict(),
  z.object({ operation: z.literal("window_focus"), focused: z.literal(true) }).strict(),
  z.object({ operation: z.literal("click"), dispatched: z.literal(true), count: z.union([z.literal(1), z.literal(2)]) }).strict(),
  z.object({ operation: z.literal("keypress"), dispatched: z.literal(true) }).strict(),
  z.object({ operation: z.literal("scroll"), dispatched: z.literal(true) }).strict(),
  z.object({ operation: z.literal("move"), dispatched: z.literal(true), x: desktopCoordinate, y: desktopCoordinate }).strict(),
  z.object({ operation: z.literal("drag"), dispatched: z.literal(true) }).strict(),
  z.object({ operation: z.literal("wait_for"), matched: z.boolean(), timedOut: z.boolean(),
    elapsedMs: z.number().int().nonnegative(), scanLimited: z.boolean(),
  }).strict().refine((v) => v.matched !== v.timedOut, "Wait result must report match or timeout."),
  z.object({ operation: z.literal("window_resize"), maximized: z.boolean(),
    bounds: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
  }).strict(),
  z.strictObject({ operation: z.literal("batch"), completed: z.number().int().min(1).max(4), dispatched: z.literal(true) }),
  z.strictObject({ operation: z.literal("clipboard_get"), sequence: clipboardSequence, format: z.enum(["text", "empty", "unsupported"]), text: z.string().max(16384).nullable() })
    .refine(v => (v.format === "text") === (v.text !== null)),
  z.strictObject({ operation: z.literal("clipboard_set"), sequence: clipboardSequence, written: z.literal(true) }),
  z.object({ operation: z.enum(["inspect", "snapshot"]), truncated: z.boolean(),
    image: z.strictObject({ data: z.string().max(180000).regex(/^[A-Za-z0-9+/]+={0,2}$/), mimeType: z.literal("image/jpeg"),
      width: z.number().int().positive().max(960), height: z.number().int().positive().max(960),
      source: z.strictObject({ x: z.number().int(), y: z.number().int(), width: z.number().int().positive(), height: z.number().int().positive() }),
      annotated: z.boolean(), markers: z.array(z.number().int().min(0).max(49)).max(50)
    }).optional(),
    view: desktopView.optional(),
    nativeFocus: z.object({ windowId: z.string(), className: z.string(), role: z.string().nullable().optional(), editKind: nativeEdit.nullable(),
      bounds: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative() }).nullable(),
    }).strict().nullable().optional(),
    elements: z.array(z.object({
      index: z.number().int().nonnegative(),
      parent: z.number().int().nonnegative().nullable(),
      depth: z.number().int().nonnegative(),
      name: z.string(),
      controlType: z.string(),
      elementId: elementId.nullable().optional(),
      nativeClass: z.string().nullable().optional(), nativeRole: z.string().nullable().optional(),
      nativeEditKind: nativeEdit.nullable().optional(),
      nativeFocused: z.boolean().optional(),
      exactFocus: z.boolean().optional(),
      capabilities: z.object({ editable: z.boolean(), focusable: z.boolean(), clickable: z.boolean().optional(), invoke: z.boolean(),
        select: z.boolean(), scroll: z.boolean(), scrollIntoView: z.boolean(), toggle: z.boolean(), expandCollapse: z.boolean(),
      }).strict().optional(),
      enabled: z.boolean(),
      focused: z.boolean(),
      offscreen: z.boolean(),
      bounds: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative() }).nullable(),
    }).strict()).max(300),
  }).strict().refine(v => v.operation === "snapshot" ? !!v.image && v.elements.length <= 50 : !v.image),
  z.object({ operation: z.literal("paste_text"), dispatched: z.literal(true), submitted: z.boolean(),
    clipboard: z.enum(["restored", "changed_externally", "restore_failed"]),
  }).strict(),
]);
export type DesktopResult = z.output<typeof desktopResultSchema>;

/** Supplied by trusted composition, not by the caller's tool arguments. */
export interface DesktopExecutionControl {
  authorize(): boolean;
  stopped?(effect: "no_effect" | "effect_outcome_unknown"): void;
  /** Confirmed preceding dispatches, emitted only after an individual action's verified stop. */
  batchProgress?(completed: number): void;
}

/** A bounded native execution failure, distinct from argument validation. */
export class DesktopExecutionError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "DesktopExecutionError"; }
}

export interface DesktopBackend {
  execute(request: DesktopRequest, control: DesktopExecutionControl, signal?: AbortSignal): Promise<DesktopResult>;
}
