/**
 * Whiteboard hand overlay — shared by GraphicsEngine (export) and the editor
 * preview so the stroke-reveal and the following hand stay on the same
 * geometry.
 */

export interface DrawableStroke {
  d: string;
  len: number;
  stroke: string;
  width: number;
}

export interface HandOverlaySpec {
  id: string;
  file: string;
  tipOffset: { x: number; y: number };
}

export interface ViewBoxLike {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

const HAND_FILE = "/whiteboard-hands/hand.svg";
const HAND_TIP = { x: 0.2, y: 0.17 };

/** Catalog of renderable overlay ids (matches public/whiteboard-hands/manifest.json). */
export const WHITEBOARD_HAND_CATALOG: Record<string, Omit<HandOverlaySpec, "id">> =
  {
    hand: { file: HAND_FILE, tipOffset: HAND_TIP },
    "realistic-hand": { file: HAND_FILE, tipOffset: HAND_TIP },
    "cartoon-hand": { file: HAND_FILE, tipOffset: HAND_TIP },
    marker: {
      file: "/whiteboard-hands/marker.svg",
      tipOffset: { x: 0.18, y: 0.17 },
    },
    pen: { file: "/whiteboard-hands/pen.svg", tipOffset: { x: 0.18, y: 0.2 } },
    pencil: {
      file: "/whiteboard-hands/pencil.svg",
      tipOffset: { x: 0.18, y: 0.18 },
    },
  };

/** Generate / inspector skin ids that share the same vector as `realistic-hand`. */
export const WHITEBOARD_HAND_ALIASES: Record<string, string> = {
  "realistic-hand-light": "realistic-hand",
  "realistic-hand-tan": "realistic-hand",
  "realistic-hand-brown": "realistic-hand",
  "realistic-hand-dark": "realistic-hand",
};

export const WHITEBOARD_OVERLAY_TOOLS = ["hand", "marker", "pen", "pencil"] as const;
export type WhiteboardOverlayTool = (typeof WHITEBOARD_OVERLAY_TOOLS)[number];

export const WHITEBOARD_HAND_SKINS: ReadonlyArray<{ id: string; label: string }> =
  [
    { id: "realistic-hand-light", label: "Light" },
    { id: "realistic-hand", label: "Medium" },
    { id: "realistic-hand-tan", label: "Tan" },
    { id: "realistic-hand-brown", label: "Brown" },
    { id: "realistic-hand-dark", label: "Dark" },
    { id: "cartoon-hand", label: "Cartoon" },
  ];

/** Resolve a UI / settings style id to a file + tip. Null for "none" / unknown. */
export function resolveHandOverlaySpec(
  style: string | undefined,
): HandOverlaySpec | null {
  if (!style || style === "none") return null;
  const id = WHITEBOARD_HAND_ALIASES[style] ?? style;
  const spec = WHITEBOARD_HAND_CATALOG[id];
  if (!spec) return null;
  return { id, file: spec.file, tipOffset: spec.tipOffset };
}

export function overlayToolFromHandStyle(
  style: string | undefined,
): WhiteboardOverlayTool {
  if (
    !style ||
    style === "hand" ||
    style === "cartoon-hand" ||
    style.startsWith("realistic-hand")
  ) {
    return "hand";
  }
  if (style === "marker" || style === "pen" || style === "pencil") return style;
  return "hand";
}

/** Fade the hand out over the last 15% of the draw. */
export function whiteboardHandOpacity(drawProgress: number): number {
  const p = Math.max(0, Math.min(1, drawProgress));
  if (p >= 1) return 0;
  if (p <= 0.85) return 1;
  return Math.max(0, 1 - (p - 0.85) / 0.15);
}

/**
 * Place the overlay in clip-centered viewBox space so the tip sits on the
 * stroke frontier (same origin `renderSvgStrokeReveal` uses after restore).
 */
export function whiteboardHandDrawRect(
  frontier: { x: number; y: number },
  viewBox: ViewBoxLike,
  tip: { x: number; y: number },
): { x: number; y: number; size: number } {
  const size = Math.max(24, Math.min(viewBox.width, viewBox.height) * 0.4);
  const localX = frontier.x - viewBox.minX - viewBox.width / 2;
  const localY = frontier.y - viewBox.minY - viewBox.height / 2;
  return {
    x: localX - tip.x * size,
    y: localY - tip.y * size,
    size,
  };
}

/** Convert a drawable SVG element into path-data for measurement + Path2D. */
export function elementToPathData(el: Element): string | null {
  const tag = el.tagName.toLowerCase();
  const n = (a: string, d = 0): number => {
    const v = parseFloat(el.getAttribute(a) || "");
    return Number.isFinite(v) ? v : d;
  };
  switch (tag) {
    case "path":
      return el.getAttribute("d");
    case "line":
      return `M${n("x1")} ${n("y1")} L${n("x2")} ${n("y2")}`;
    case "polyline":
    case "polygon": {
      const nums = (el.getAttribute("points") || "")
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((v) => Number.isFinite(v));
      if (nums.length < 4) return null;
      let d = "";
      for (let i = 0; i + 1 < nums.length; i += 2) {
        d += `${i === 0 ? "M" : "L"}${nums[i]} ${nums[i + 1]} `;
      }
      if (tag === "polygon") d += "Z";
      return d.trim();
    }
    case "rect": {
      const x = n("x");
      const y = n("y");
      const w = n("width");
      const h = n("height");
      if (w <= 0 || h <= 0) return null;
      return `M${x} ${y} H${x + w} V${y + h} H${x} Z`;
    }
    case "circle": {
      const cx = n("cx");
      const cy = n("cy");
      const r = n("r");
      if (r <= 0) return null;
      return `M${cx - r} ${cy} a ${r} ${r} 0 1 0 ${r * 2} 0 a ${r} ${r} 0 1 0 ${-r * 2} 0`;
    }
    case "ellipse": {
      const cx = n("cx");
      const cy = n("cy");
      const rx = n("rx");
      const ry = n("ry");
      if (rx <= 0 || ry <= 0) return null;
      return `M${cx - rx} ${cy} a ${rx} ${ry} 0 1 0 ${rx * 2} 0 a ${rx} ${ry} 0 1 0 ${-rx * 2} 0`;
    }
    default:
      return null;
  }
}

function getMeasurePath(): SVGPathElement | null {
  if (typeof document === "undefined") return null;
  try {
    return document.createElementNS(
      "http://www.w3.org/2000/svg",
      "path",
    ) as SVGPathElement;
  } catch {
    return null;
  }
}

/**
 * Measure every drawable stroke in `svgMarkup` in renderer order. Returns null
 * when DOM/geometry is unavailable.
 */
export function measureDrawableStrokes(
  svgMarkup: string,
  opts?: { defaultWidth?: number },
): DrawableStroke[] | null {
  if (typeof DOMParser === "undefined") return null;
  const pathEl = getMeasurePath();
  if (!pathEl) return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
  } catch {
    return null;
  }
  if (doc.querySelector("parsererror")) return null;
  const root = doc.querySelector("svg");
  if (!root) return null;

  const els = Array.from(
    root.querySelectorAll("path,line,polyline,polygon,rect,circle,ellipse"),
  );
  if (els.length === 0) return null;

  const defaultWidth = opts?.defaultWidth ?? 2;
  const items: DrawableStroke[] = [];
  for (const el of els) {
    const d = elementToPathData(el);
    if (!d) continue;
    pathEl.setAttribute("d", d);
    let len = 0;
    try {
      len = pathEl.getTotalLength();
    } catch {
      len = 0;
    }
    if (!Number.isFinite(len) || len <= 0) continue;
    const strokeAttr = el.getAttribute("stroke");
    const fillAttr = el.getAttribute("fill");
    const stroke =
      strokeAttr && strokeAttr !== "none"
        ? strokeAttr
        : fillAttr && fillAttr !== "none"
          ? fillAttr
          : "#1f2937";
    const sw = parseFloat(el.getAttribute("stroke-width") || "") || defaultWidth;
    items.push({ d, len, stroke, width: sw });
  }
  return items.length > 0 ? items : null;
}

/** Point on the combined stroke at `progress` 0..1 (viewBox space). */
export function sampleStrokeFrontier(
  items: DrawableStroke[],
  progress: number,
): { x: number; y: number } | null {
  const pathEl = getMeasurePath();
  if (!pathEl || items.length === 0) return null;
  const total = items.reduce((sum, it) => sum + it.len, 0);
  if (total <= 0) return null;
  const revealed = Math.max(0, Math.min(1, progress)) * total;
  let cum = 0;
  for (const it of items) {
    pathEl.setAttribute("d", it.d);
    if (revealed <= cum + it.len) {
      const local = Math.max(0, revealed - cum);
      try {
        const pt = pathEl.getPointAtLength(local);
        return { x: pt.x, y: pt.y };
      } catch {
        return { x: 0, y: 0 };
      }
    }
    cum += it.len;
  }
  const last = items[items.length - 1];
  pathEl.setAttribute("d", last.d);
  try {
    const pt = pathEl.getPointAtLength(last.len);
    return { x: pt.x, y: pt.y };
  } catch {
    return { x: 0, y: 0 };
  }
}

/**
 * Progressive per-path stroke reveal. Caller must already be in clip-centered
 * space (origin at the viewBox center). Returns false if Path2D is missing.
 */
export function renderSvgStrokeReveal(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  items: DrawableStroke[],
  viewBox: ViewBoxLike,
  progress: number,
): boolean {
  if (typeof Path2D === "undefined" || items.length === 0) return false;
  const total = items.reduce((sum, it) => sum + it.len, 0);
  if (total <= 0) return false;
  const revealed = Math.max(0, Math.min(1, progress)) * total;

  ctx.save();
  ctx.translate(-viewBox.width / 2 - viewBox.minX, -viewBox.height / 2 - viewBox.minY);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  let cum = 0;
  for (const it of items) {
    let p2d: Path2D;
    try {
      p2d = new Path2D(it.d);
    } catch {
      cum += it.len;
      continue;
    }
    ctx.strokeStyle = it.stroke;
    ctx.lineWidth = it.width;
    if (revealed >= cum + it.len) {
      ctx.setLineDash([]);
      ctx.stroke(p2d);
    } else if (revealed > cum) {
      const localLen = revealed - cum;
      ctx.setLineDash([localLen, it.len]);
      ctx.lineDashOffset = 0;
      ctx.stroke(p2d);
      break;
    } else {
      break;
    }
    cum += it.len;
  }

  ctx.setLineDash([]);
  ctx.restore();
  return true;
}

/** Draw the hand overlay at the current frontier. No-op when faded or unsampled. */
export function renderWhiteboardHand(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  img: CanvasImageSource,
  items: DrawableStroke[],
  viewBox: ViewBoxLike,
  progress: number,
  tip: { x: number; y: number },
): boolean {
  const opacity = whiteboardHandOpacity(progress);
  if (opacity <= 0) return false;
  const frontier = sampleStrokeFrontier(items, progress);
  if (!frontier) return false;
  const rect = whiteboardHandDrawRect(frontier, viewBox, tip);
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.drawImage(img, rect.x, rect.y, rect.size, rect.size);
  ctx.restore();
  return true;
}
