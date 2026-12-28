import type {
  LottieClip,
  PluginClip,
  ShapeClip,
  StickerClip,
  SVGClip,
} from "@actioneditor/core";

export type HandlePosition = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export type InteractionMode = "none" | "move" | "resize";

/** Everything that lives on a `graphics` track and draws through one renderer. */
export type GraphicClipUnion =
  | ShapeClip
  | SVGClip
  | StickerClip
  | LottieClip
  | PluginClip;

export interface ClipTransform {
  position: { x: number; y: number };
  scale: { x: number; y: number };
  rotation: number;
  opacity: number;
  anchor: { x: number; y: number };
  borderRadius?: number;
  /** See core Transform.fitBox: a placed picture's box on the canvas. */
  fitBox?: { x: number; y: number; w: number; h: number };
  fitMode?: "contain" | "cover" | "stretch" | "none";
  /**
   * Carried so a media clip's 3D rotation reaches the preview at all: this
   * renderer draws flat, so `drawFrameWithTransform` folds these into scale and
   * rotation with the same helper the export uses. Without them here a plate
   * rotated in 3D stayed square in the editor and then arrived foreshortened in
   * the render.
   */
  rotate3d?: { x: number; y: number; z: number };
  perspective?: number;
  crop?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  /** What fills the canvas round the picture: see core Transform. */
  cropFillMode?: "blur" | "black";
  backgroundFill?: "blur" | "black" | "color";
  backgroundFillColor?: string;
}

export const DEFAULT_TRANSFORM: ClipTransform = {
  position: { x: 0, y: 0 },
  scale: { x: 1, y: 1 },
  rotation: 0,
  opacity: 1,
  anchor: { x: 0.5, y: 0.5 },
  borderRadius: 0,
};
