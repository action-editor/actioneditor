import type { Effect } from "../types/timeline";

export type LayerType = "image" | "adjustment" | "text" | "shape" | "smart";

/**
 * The blend modes a layer can use, as a value so callers that have to validate
 * one at runtime — the MCP tool's schema, a panel's dropdown — read the same
 * list the type is built from. A second hand-written copy is how `softLight`
 * becomes `soft-light` in one place and silently stops working.
 */
export const PHOTO_BLEND_MODES = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "softLight",
  "hardLight",
  "colorDodge",
  "colorBurn",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
] as const;

export type PhotoBlendMode = (typeof PHOTO_BLEND_MODES)[number];

export interface PhotoLayer {
  readonly id: string;
  name: string;
  type: LayerType;
  content: ImageBitmap | null;
  /**
   * Where this layer's pixels are stored, so they can come back after a reload.
   *
   * `content` is an `ImageBitmap`, which no save format can hold. Pixels go to
   * the blob store under this id and the saved project keeps only the id, the
   * same split video and image media already use. `null` means the pixels have
   * not been committed yet — a layer in that state loads back empty.
   */
  contentMediaId: string | null;
  opacity: number;
  blendMode: PhotoBlendMode;
  visible: boolean;
  locked: boolean;
  mask: ImageBitmap | null;
  adjustments: Effect[];
  transform: LayerTransform;
}

export interface LayerTransform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  anchorX: number;
  anchorY: number;
}

export interface PhotoProject {
  readonly id: string;
  name: string;
  width: number;
  height: number;
  layers: PhotoLayer[];
  selectedLayerIndex: number;
  backgroundColor: string;
  /**
   * The media-library image this was opened from, when it was. Reopening the
   * same clip has to find the layer stack that already exists rather than start
   * a second one over the same photo.
   */
  sourceMediaId?: string | null;
}

/**
 * Only the adjustments that actually render. `whites`, `blacks` and `clarity`
 * were offered here with no branch in `applyAdjustments`, so asking for one
 * produced an adjustment that was stored, listed, saved, and ignored.
 */
export const ADJUSTMENT_TYPES = [
  "brightness",
  "contrast",
  "saturation",
  "temperature",
  "exposure",
  "highlights",
  "shadows",
  "vibrance",
] as const;

export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];

export interface AdjustmentParams {
  brightness: { value: number }; // -1 to 1
  contrast: { value: number }; // 0 to 2
  saturation: { value: number }; // 0 to 2
  temperature: { value: number }; // -1 to 1 (cool to warm)
  exposure: { value: number }; // -2 to 2
  highlights: { value: number }; // -1 to 1
  shadows: { value: number }; // -1 to 1
  vibrance: { value: number }; // -1 to 1
}

export interface BrushStroke {
  points: BrushPoint[];
  size: number;
  hardness: number;
  opacity: number;
  flow: number;
  spacing: number;
}

export interface BrushPoint {
  x: number;
  y: number;
  pressure: number;
}

/** The three tools `RetouchingEngine` implements. There is no fourth. */
export const RETOUCH_TOOLS = [
  "spotHeal",
  "cloneStamp",
  "redEyeRemoval",
] as const;

export type RetouchingTool = (typeof RETOUCH_TOOLS)[number];

export interface CloneSource {
  x: number;
  y: number;
  layerId: string | null;
}

export interface CreateLayerOptions {
  name?: string;
  type?: LayerType;
  content?: ImageBitmap;
  /** Set when the pixels in `content` are already in the blob store. */
  contentMediaId?: string | null;
  opacity?: number;
  blendMode?: PhotoBlendMode;
  insertAt?: number;
}

/**
 * A layer as saved: everything except the pixels, which are referenced by
 * {@link PhotoLayer.contentMediaId}. Masks are not persisted, because nothing
 * can author one yet.
 */
export interface PhotoLayerData {
  id: string;
  name: string;
  type: LayerType;
  contentMediaId: string | null;
  opacity: number;
  blendMode: PhotoBlendMode;
  visible: boolean;
  locked: boolean;
  adjustments: Effect[];
  transform: LayerTransform;
}

/** A photo project as saved. JSON-safe, which is what undo and templates need. */
export interface PhotoProjectData {
  id: string;
  name: string;
  width: number;
  height: number;
  selectedLayerIndex: number;
  backgroundColor: string;
  sourceMediaId?: string | null;
  layers: PhotoLayerData[];
}

export interface ReorderResult {
  success: boolean;
  layers: PhotoLayer[];
  error?: string;
}

export interface CompositeOptions {
  width?: number;
  height?: number;
  includeHidden?: boolean;
  backgroundColor?: string;
}

export const DEFAULT_LAYER_TRANSFORM: LayerTransform = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  anchorX: 0.5,
  anchorY: 0.5,
};

export const DEFAULT_BLEND_MODE: PhotoBlendMode = "normal";

export const DEFAULT_LAYER_OPACITY = 1;
