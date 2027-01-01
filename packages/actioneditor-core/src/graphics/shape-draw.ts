import type { Transform } from "../types/timeline";
import { cornerRadii, evenPen } from "./shape-outline";
import type { GradientStyle, ShapeClip, ShapeStyle } from "./types";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** A shape's side before its scale, as a share of the canvas's shorter side. */
export const SHAPE_SHARE = 0.15;

/** A fill with no colour of its own. */
const DEFAULT_FILL = "#3b82f6";

/**
 * How far a box without an outline reaches over its edge, in canvas pixels. Two
 * boxes whose edges meet share a pixel neither covers whole, and the background
 * shows through it as a thin line; a hair of overlap hides that.
 */
const SEAM_OVERLAP = 0.75;

function hasOutline({ stroke }: ShapeStyle): boolean {
  return !!stroke && stroke.width > 0 && (stroke.opacity ?? 1) > 0 && !!stroke.color && stroke.color !== "transparent";
}

/** The shape's outline as the context's path, its middle at 0,0 and `size` a side. */
function shapePath(ctx: Ctx, shape: Pick<ShapeClip, "shapeType" | "style" | "points">, scale: Transform["scale"], size: number): void {
  const { shapeType, style, points } = shape;
  const half = size / 2;
  ctx.beginPath();
  switch (shapeType) {
    case "circle":
    case "ellipse":
      ctx.ellipse(0, 0, half, half, 0, 0, Math.PI * 2);
      return;
    case "triangle":
      ctx.moveTo(0, -half);
      ctx.lineTo(half, half);
      ctx.lineTo(-half, half);
      ctx.closePath();
      return;
    case "arrow": {
      const head = size * 0.3;
      const shaft = size * 0.15;
      const neck = half - size * 0.3;
      ctx.moveTo(-half, -shaft);
      ctx.lineTo(neck, -shaft);
      ctx.lineTo(neck, -head);
      ctx.lineTo(half, 0);
      ctx.lineTo(neck, head);
      ctx.lineTo(neck, shaft);
      ctx.lineTo(-half, shaft);
      ctx.closePath();
      return;
    }
    case "line":
      ctx.moveTo(-half, 0);
      ctx.lineTo(half, 0);
      return;
    case "star": {
      const count = style.points || 5;
      const inner = half * (style.innerRadius || 0.5);
      for (let i = 0; i < count * 2; i++) {
        const radius = i % 2 === 0 ? half : inner;
        const angle = -Math.PI / 2 + (i * Math.PI) / count;
        ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
      }
      ctx.closePath();
      return;
    }
    case "polygon":
      if (points && points.length > 1) {
        for (const point of points) ctx.lineTo(point.x * size - half, point.y * size - half);
        ctx.closePath();
        return;
      }
      break;
    case "rectangle":
      break;
  }
  const over = hasOutline(style) ? 0 : SEAM_OVERLAP;
  const x = half + over / (Math.abs(scale.x) || 1);
  const y = half + over / (Math.abs(scale.y) || 1);
  if (style.cornerRadius && style.cornerRadius > 0) {
    ctx.roundRect(-x, -y, x * 2, y * 2, cornerRadii(style.cornerRadius, scale, half));
  } else {
    ctx.rect(-x, -y, x * 2, y * 2);
  }
}

/** The gradient over a shape whose middle is at 0,0. */
function shapeGradient(ctx: Ctx, gradient: GradientStyle, size: number): CanvasGradient {
  const half = size / 2;
  const angle = ((gradient.angle || 0) * Math.PI) / 180;
  const x = Math.cos(angle) * half;
  const y = Math.sin(angle) * half;
  const fill = gradient.type === "linear" ? ctx.createLinearGradient(-x, -y, x, y) : ctx.createRadialGradient(0, 0, 0, 0, 0, half);
  for (const stop of gradient.stops) fill.addColorStop(stop.offset, stop.color);
  return fill;
}

/**
 * Draws a shape clip into a context that is already at its place, turn, scale
 * and opacity. The preview and the export both draw with this, so a shape looks
 * the same in each.
 */
export function drawShape(ctx: Ctx, shape: ShapeClip, scale: Transform["scale"], width: number, height: number): void {
  const { style } = shape;
  const { fill, stroke, shadow } = style;
  const size = Math.min(width, height) * SHAPE_SHARE;
  // The clip's own opacity; the fill's and the outline's are on top of it, never instead of it.
  const alpha = ctx.globalAlpha;
  ctx.save();
  if (shadow) {
    ctx.shadowColor = shadow.color || "#000000";
    ctx.shadowBlur = shadow.blur || 0;
    ctx.shadowOffsetX = shadow.offsetX || 0;
    ctx.shadowOffsetY = shadow.offsetY || 0;
  }
  shapePath(ctx, shape, scale, size);
  if (fill?.type !== "none") {
    ctx.globalAlpha = alpha * (fill?.opacity ?? 1);
    ctx.fillStyle = fill?.type === "gradient" && fill.gradient ? shapeGradient(ctx, fill.gradient, size) : fill?.color || DEFAULT_FILL;
    ctx.fill();
  }
  if (stroke && stroke.width > 0) {
    ctx.globalAlpha = alpha * (stroke.opacity ?? 1);
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = stroke.lineCap || "butt";
    ctx.lineJoin = stroke.lineJoin || "miter";
    if (stroke.dashArray) {
      ctx.setLineDash(stroke.dashArray);
      ctx.lineDashOffset = stroke.dashOffset || 0;
    }
    if (stroke.even) evenPen(ctx, scale);
    ctx.stroke();
  }
  ctx.restore();
}
