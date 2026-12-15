import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { NativeTool, ToolContentBlock, ToolExecutionContext, ToolExecutionOutput, ValidationResult } from "./agent-contracts.js";
import type { ArtifactStore } from "./artifact-store.js";
import { isHiddenWorkspacePath } from "./filesystem-tools.js";
import { RemotePathDeniedError, type RemotePathGuard } from "./remote-path-guard.js";
import { detectImageType, probeImage, IMAGE_LIMITS, ImageInspectionError, prepareImageForModel, type ImageCrop, type InspectableImageType, type PreparedImage } from "./image-inspection.js";

/**
 * Runner tools whose artifact blocks may carry model-visible image metadata. The evidence tools
 * deliver image outputs of a command (VF6) through visualArtifactOutput, like browser.screenshot.
 */
export const RUNNER_VISUAL_TOOLS: ReadonlySet<string> = new Set(["image.inspect", "browser.screenshot", "run_evidence_command", "inspect_evidence", "desktop.snapshot"]);

/**
 * Images AIBoard Remote returns in one tool result. The whole stored result has to stay inline (the connector's 256 KiB
 * INLINE_RESULT_MAX_BYTES), so it comes back in the one jobs_result page the relay decodes into MCP content: base64
 * makes 180 000 bytes 240 000, which leaves room for the rest of the result. image_inspect reads one image per call.
 */
export const REMOTE_IMAGE_LIMITS = Object.freeze({ maxBytes: 180_000, maxImagesPerCall: 1 });

/** MCP image content: the image itself in a tool result, base64 data plus its mimeType. */
export interface McpImageContent {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: InspectableImageType;
}

import { z } from "zod/v4";
import { screenshotSchema } from "./screenshot-capture.js";

export const showImagePathSchema = z.object({ path: z.string().min(1).max(4096) }).strict();

type Input = Record<string, unknown>;

export interface ImageToolsOptions {
  readonly artifacts: ArtifactStore;
  readonly hiddenPaths?: readonly string[];
  readonly pathGuard?: RemotePathGuard;
  /**
   * For the MCP surfaces (AIBoard Remote, local MCP), which return the image in the tool result itself as MCP image
   * content rather than as native image input in the model's next turn: the delivered image is at most maxBytes.
   */
  readonly inlineDelivery?: { readonly maxBytes: number };
}

export function createImageTools(options: ImageToolsOptions): NativeTool<unknown>[] {
  const tool: NativeTool<Input> = {
    definition: {
      name: "image.inspect",
      description: "Look at a PNG, JPEG or WebP image from the workspace (path) or an image artifact (artifactHash, e.g. a browser screenshot). On an image-capable model the image is shown to you as image input in your next turn; a text-only model gets metadata and an explicit not-shown result. Optional crop (PNG) and maxDimension (64-2048, default 1568) bound what is sent. SVG is text: read it with fs.read.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          artifactHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
          crop: { type: "object", properties: { x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 }, width: { type: "integer", minimum: 1 }, height: { type: "integer", minimum: 1 } }, required: ["x", "y", "width", "height"], additionalProperties: false },
          maxDimension: { type: "integer", minimum: IMAGE_LIMITS.minMaxDimension, maximum: IMAGE_LIMITS.maxMaxDimension },
        },
        additionalProperties: false,
      },
      readOnly: true,
      effect: "none",
    },
    validate: validate,
    assessAccess: (input) => typeof input.path === "string"
      ? { capability: "image.inspect", paths: [{ path: input.path, access: "read" }] }
      : { capability: "image.inspect" },
    execute: async (input, context) => {
      try {
        const loaded = typeof input.path === "string" ? await readWorkspaceImage(context, input.path, options.hiddenPaths, options.pathGuard) : await readArtifactImage(options.artifacts, input.artifactHash as string);
        const prepared = prepareImageForModel(loaded.bytes, {
          ...(input.crop ? { crop: input.crop as ImageCrop } : {}),
          ...(input.maxDimension !== undefined ? { maxDimension: input.maxDimension as number } : {}),
          // The file goes to a cloud client as it is, so it must be whole.
          ...(options.inlineDelivery ? { maxBytes: options.inlineDelivery.maxBytes, complete: true } : {}),
        });
        const sourceFacts = { ...loaded.reference, mediaType: prepared.source.mediaType, width: prepared.source.width, height: prepared.source.height,
          byteLength: prepared.source.byteLength, sha256: prepared.sourceDigest, ...(prepared.source.orientation ? { exifOrientation: prepared.source.orientation } : {}) };
        if (context.imageInput !== true) {
          return {
            content: [{ type: "json", value: { shown: false, reason: "model_lacks_image_input", source: sourceFacts } }],
            isError: true,
            error: { code: "image_input_unsupported", message: "This model cannot receive image input, so the image was not shown to it. Only metadata is available; do not describe the image's contents." },
          };
        }
        if (!options.inlineDelivery) return await deliver(options.artifacts, prepared, sourceFacts, loaded.label);
        // The byte limit can make the image smaller than maxDimension asked for; say so, and how to see detail.
        const crop = input.crop as ImageCrop | undefined;
        const wanted = Math.min((input.maxDimension as number | undefined) ?? IMAGE_LIMITS.defaultMaxDimension,
          Math.max(crop?.width ?? prepared.source.width, crop?.height ?? prepared.source.height));
        const reduced = Math.max(prepared.width, prepared.height) < wanted
          ? [`Reduced to ${prepared.width}x${prepared.height} to fit the ${options.inlineDelivery.maxBytes}-byte limit for an image in a tool result; inspect a crop of a region to see it in more detail.`] : [];
        return await deliver(options.artifacts, prepared, sourceFacts, loaded.label, true, reduced);
      } catch (error) {
        const code = error instanceof RemotePathDeniedError ? error.code : error instanceof ImageInspectionError ? error.code : "image_unreadable";
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], isError: true, error: { code, message } };
      }
    },
  };
  return [tool as NativeTool<unknown>];
}

/** Keep the exact source for transfer and bound the preview independently. */
export async function originalImageOutput(artifacts: ArtifactStore, bytes: Uint8Array, label: string, maxPreviewBytes: number): Promise<ToolExecutionOutput> {
  const image = probeImage(bytes);
  const stored = await artifacts.put(bytes, image.mediaType, label);
  const content: ToolContentBlock[] = [
    { type: "json", value: { artifactId: stored.hash, sha256: stored.hash, width: image.width, height: image.height,
      mimeType: image.mediaType, byteLength: bytes.byteLength } },
    { type: "artifact", hash: stored.hash, mediaType: image.mediaType, label },
  ];
  try {
    const view = prepareImageForModel(bytes, { maxBytes: maxPreviewBytes, complete: true });
    const preview = await artifacts.put(view.bytes, view.mediaType, label + " (preview)");
    content.push({ type: "artifact", hash: preview.hash, mediaType: view.mediaType, label: label + " (preview)",
      visual: { width: view.width, height: view.height, sourceDigest: stored.hash } });
  } catch { /* Unpreviewable images still have their complete original. */ }
  return { content, isError: false };
}

export function createMcpImageTools(options: ImageToolsOptions & {
  readonly capture?: (input: z.infer<typeof screenshotSchema>, signal?: AbortSignal, control?: ToolExecutionContext["screenshot"]) => Promise<Uint8Array>;
}): NativeTool<unknown>[] {
  const previewBytes = options.inlineDelivery?.maxBytes ?? REMOTE_IMAGE_LIMITS.maxBytes;
  const capture = options.capture;
  const captureTool: NativeTool<z.infer<typeof screenshotSchema>> = {
    definition: {
      name: "image.capture_screenshot", description: "Capture Windows desktop pixels as a native-resolution PNG. A window target captures the visible rectangle of the foreground window.",
      inputSchema: { ...z.toJSONSchema(screenshotSchema), type: "object" }, readOnly: true, effect: "none",
    },
    validate: (input) => validateImageInput(screenshotSchema, input),
    assessAccess: () => ({ capability: "image.capture_screenshot" }),
    execute: async (input, context) => {
      if (!capture) throw new Error("Screenshot capture is unavailable on this device.");
      return await originalImageOutput(options.artifacts, await capture(input, context.signal, context.screenshot), "Desktop screenshot", previewBytes);
    },
  };
  const showTool: NativeTool<z.infer<typeof showImagePathSchema>> = {
    definition: {
      name: "image.show", description: "Return an original PNG, JPEG, or WebP file from the project with a model preview when available.",
      inputSchema: z.toJSONSchema(showImagePathSchema), readOnly: true, effect: "none",
    },
    validate: (input) => validateImageInput(showImagePathSchema, input),
    assessAccess: (input) => ({ capability: "image.show", paths: [{ path: input.path, access: "read" }] }),
    execute: async (input, context) => {
      const loaded = await readWorkspaceImage(context, input.path, options.hiddenPaths, options.pathGuard);
      return await originalImageOutput(options.artifacts, loaded.bytes, loaded.label, previewBytes);
    },
  };
  return [captureTool as NativeTool<unknown>, showTool as NativeTool<unknown>];
}

function validateImageInput<T>(schema: z.ZodType<T>, input: unknown): ValidationResult<T> {
  const parsed = schema.safeParse(input);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, issues: parsed.error.issues.map((issue) => issue.message) };
}

/** Shared by browser.screenshot: store the bounded derivative and return a visual artifact block. */
export async function visualArtifactOutput(artifacts: ArtifactStore, bytes: Uint8Array, label: string): Promise<{ block: Extract<ToolExecutionOutput["content"][number], { type: "artifact" }>; facts: Record<string, unknown> } | undefined> {
  let prepared: PreparedImage;
  try { prepared = prepareImageForModel(bytes); } catch { return undefined; }
  const stored = prepared.transforms.length ? await artifacts.put(prepared.bytes, prepared.mediaType, `${label} (model view)`) : { hash: prepared.sourceDigest };
  return {
    block: { type: "artifact", hash: stored.hash, mediaType: prepared.mediaType, label,
      visual: { width: prepared.width, height: prepared.height, sourceDigest: prepared.sourceDigest, ...(prepared.transforms.length ? { transforms: [...prepared.transforms] } : {}) } },
    facts: { modelView: { artifactHash: stored.hash, width: prepared.width, height: prepared.height, transforms: prepared.transforms } },
  };
}

/**
 * A tool result's model-visible images as MCP image content, for a surface that returns the image in the result itself.
 * At most maxImages are converted, each only when it is at most maxBytes and its bytes still match their content address
 * and media type; every other block, and an image past a limit, stays as it is. Undefined when nothing was converted.
 * With an image in it, image.inspect's "not attached" JSON says the image is in this result.
 */
export async function mcpImageContent(content: readonly ToolContentBlock[], read: (hash: string) => Promise<Uint8Array | undefined>,
  limits: Readonly<{ maxBytes: number; maxImages: number }>): Promise<Array<ToolContentBlock | McpImageContent> | undefined> {
  let converted = 0;
  const out: Array<ToolContentBlock | McpImageContent> = [];
  for (const block of content) {
    if (block.type !== "artifact" || !block.visual || converted >= limits.maxImages || !INLINE_IMAGE_TYPES.has(block.mediaType)) { out.push(block); continue; }
    let bytes: Uint8Array | undefined;
    try { bytes = await read(block.hash); } catch { bytes = undefined; }
    if (!bytes || bytes.byteLength > limits.maxBytes || createHash("sha256").update(bytes).digest("hex") !== block.hash ||
      detectImageType(bytes) !== block.mediaType) { out.push(block); continue; }
    out.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: block.mediaType as InspectableImageType });
    converted += 1;
  }
  if (!converted) return undefined;
  return out.map((block) => {
    if (block.type !== "json" || !block.value || typeof block.value !== "object" || (block.value as { reason?: unknown }).reason !== IMAGE_NOT_ATTACHED) return block;
    const { shown: _shown, reason: _reason, ...rest } = block.value as Record<string, unknown>;
    return { type: "json", value: { shown: true, delivery: IMAGE_ATTACHED, ...rest } };
  });
}
const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

/**
 * An MCP surface's image.inspect result says the image is not attached until mcpImageContent puts the image block in
 * it: only the code that attaches the image may say it is there.
 */
const IMAGE_NOT_ATTACHED = "image_not_attached";
const IMAGE_ATTACHED = "image content in this result";

async function deliver(artifacts: ArtifactStore, prepared: PreparedImage, source: Record<string, unknown>, label: string,
  inline = false, extraNotes: readonly string[] = []): Promise<ToolExecutionOutput> {
  // The derivative is a new artifact; the source file or artifact is never modified.
  const stored = await artifacts.put(prepared.bytes, prepared.mediaType, label);
  const notes = [...prepared.notes, ...extraNotes];
  return {
    content: [
      { type: "json", value: {
        ...(inline ? { shown: false, reason: IMAGE_NOT_ATTACHED } : { shown: true, delivery: "native image input in your next turn" }),
        source,
        delivered: { artifactHash: stored.hash, mediaType: prepared.mediaType, width: prepared.width, height: prepared.height, byteLength: prepared.bytes.byteLength, transforms: prepared.transforms },
        ...(notes.length ? { notes } : {}),
      } },
      { type: "artifact", hash: stored.hash, mediaType: prepared.mediaType, label,
        visual: { width: prepared.width, height: prepared.height, sourceDigest: prepared.sourceDigest, ...(prepared.transforms.length ? { transforms: [...prepared.transforms] } : {}) } },
    ],
    isError: false,
  };
}

async function readWorkspaceImage(context: ToolExecutionContext, path: string, hiddenPaths?: readonly string[], pathGuard?: RemotePathGuard) {
  if (!context.workspacePath) throw new ImageInspectionError("image_unreadable", "Image inspection requires a workspace.");
  const workspace = await realpath(context.workspacePath);
  const target = resolve(context.workspacePath, path);
  // The tool argument never grants host access: the canonical target must stay inside the workspace.
  let canonical: string;
  try { canonical = await realpath(target); } catch { throw new ImageInspectionError("image_unreadable", `No file at ${path}.`); }
  const inside = relative(workspace, canonical);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new ImageInspectionError("image_outside_workspace", "Images can only be inspected inside the workspace.");
  if (await isHiddenWorkspacePath(context, target, hiddenPaths)) throw new ImageInspectionError("image_hidden_path", "This path is hidden from agents.");
  if (pathGuard) await pathGuard.assertAllowed(canonical, "read", { toolName: "image.inspect", principal: `${context.actor.role}:${context.actor.id}` });
  const details = await lstat(canonical);
  if (!details.isFile()) throw new ImageInspectionError("image_unreadable", `${path} is not a regular file.`);
  if (details.size > IMAGE_LIMITS.maxSourceBytes) throw new ImageInspectionError("image_too_large", `Image exceeds ${IMAGE_LIMITS.maxSourceBytes} bytes.`);
  return { bytes: await readFile(canonical), reference: { path: inside.split(sep).join("/") }, label: `Image ${inside.split(sep).join("/")}` };
}

async function readArtifactImage(artifacts: ArtifactStore, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new ImageInspectionError("invalid_arguments", "artifactHash must be a sha256 hex digest.");
  let bytes: Buffer;
  try { bytes = await artifacts.get(hash); } catch { throw new ImageInspectionError("image_unreadable", "No artifact with that hash is available to this run."); }
  return { bytes, reference: { artifactHash: hash }, label: `Image artifact ${hash.slice(0, 12)}` };
}

function validate(input: unknown): ValidationResult<Input> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, issues: ["input must be an object"] };
  const value = input as Input, issues: string[] = [];
  for (const key of Object.keys(value)) if (!["path", "artifactHash", "crop", "maxDimension"].includes(key)) issues.push(`${key} is not allowed`);
  if ((value.path === undefined) === (value.artifactHash === undefined)) issues.push("provide exactly one of path or artifactHash");
  if (value.path !== undefined && (typeof value.path !== "string" || !value.path)) issues.push("path must be a non-empty string");
  if (value.artifactHash !== undefined && typeof value.artifactHash !== "string") issues.push("artifactHash must be a string");
  if (value.maxDimension !== undefined && !Number.isSafeInteger(value.maxDimension)) issues.push("maxDimension must be an integer");
  if (value.crop !== undefined && (typeof value.crop !== "object" || value.crop === null)) issues.push("crop must be an object");
  return issues.length ? { ok: false, issues } : { ok: true, value };
}
