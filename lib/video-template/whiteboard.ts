/**
 * video-template/whiteboard.ts — AI whiteboard hand-drawing explainer helpers.
 *
 * The heavy lifting (stroke-only SVG generation + the per-path `draw` reveal)
 * lives in svg-generator.ts and the GraphicsEngine renderer. This module adds:
 *   - whiteboard hand-overlay manifest loading/resolution,
 *   - frontier sampling so a hand/pen overlay can follow the active stroke,
 *   - the stroke-only line-art prompt hint.
 *
 * Scene assembly (white background + drawn SVG + narration/captions) is handled
 * by build-slides-into-editor.ts when `settings.whiteboardEnabled` is set.
 */

import { resolveHandOverlaySpec, WHITEBOARD_HAND_ALIASES } from "@actioneditor/core";

export interface HandOverlay {
	id: string;
	label: string;
	file: string | null;
	/** Normalized (0..1) position of the drawing tip within the PNG. */
	tipOffset: { x: number; y: number } | null;
}

interface HandManifest {
	version: number;
	overlays: HandOverlay[];
}

let manifestCache: HandOverlay[] | null = null;

/** Load the whiteboard hand-overlay manifest (cached). Never throws. */
export async function loadHandManifest(): Promise<HandOverlay[]> {
	if (manifestCache) return manifestCache;
	try {
		// Revalidate against the server so a stale cached manifest (e.g. an
		// older version that still points hand overlays at baked-background
		// PNGs) can't defeat the transparent-SVG fix after a deploy.
		const res = await fetch("/whiteboard-hands/manifest.json", {
			credentials: "omit",
			cache: "no-cache",
		});
		if (res.ok) {
			const data = (await res.json()) as HandManifest;
			manifestCache = data.overlays ?? [];
			return manifestCache;
		}
	} catch {
		/* fall through */
	}
	manifestCache = [{ id: "none", label: "None", file: null, tipOffset: null }];
	return manifestCache;
}

/** Resolve a hand overlay by id from the manifest (null when "none"/missing). */
export async function resolveHandOverlay(id: string | undefined): Promise<HandOverlay | null> {
	if (!id || id === "none") return null;
	const aliased = WHITEBOARD_HAND_ALIASES[id] ?? id;
	const overlays = await loadHandManifest();
	const fromManifest = overlays.find(
		(o) => (o.id === id || o.id === aliased) && o.file,
	);
	if (fromManifest) return fromManifest;
	const spec = resolveHandOverlaySpec(id);
	if (!spec) return null;
	return {
		id: spec.id,
		label: spec.id,
		file: spec.file,
		tipOffset: spec.tipOffset,
	};
}

/** Stroke-only line-art prompt hint appended to SVG generation for whiteboard. */
export const WHITEBOARD_STYLE_HINT =
	"Black single-weight outline strokes on transparent background, no fills, no shading.";

// ─── Frontier sampling (hand follows the pen) ─────────────────────────────────

interface FrontierItem {
	el: SVGPathElement;
	len: number;
}

/**
 * Build a sampler over the combined drawable geometry of an SVG (in the SAME
 * element order the renderer reveals them) so a hand overlay can be positioned
 * at the active stroke frontier for a given progress 0..1.
 *
 * Returns viewBox-space points; the caller converts to canvas-normalized coords.
 * Returns null when DOM/geometry is unavailable (hand overlay simply won't move).
 */
export function buildFrontierSampler(
	svgMarkup: string,
): null | ((progress: number) => { x: number; y: number }) {
	if (typeof DOMParser === "undefined" || typeof document === "undefined") return null;
	let doc: Document;
	try {
		doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
	} catch {
		return null;
	}
	const root = doc.querySelector("svg");
	if (!root || doc.querySelector("parsererror")) return null;

	const NS = "http://www.w3.org/2000/svg";
	const els = Array.from(
		root.querySelectorAll("path,line,polyline,polygon,rect,circle,ellipse"),
	);
	const items: FrontierItem[] = [];
	let total = 0;
	for (const el of els) {
		const d = elementToPathData(el);
		if (!d) continue;
		const p = document.createElementNS(NS, "path") as SVGPathElement;
		p.setAttribute("d", d);
		let len = 0;
		try {
			len = p.getTotalLength();
		} catch {
			len = 0;
		}
		if (!Number.isFinite(len) || len <= 0) continue;
		items.push({ el: p, len });
		total += len;
	}
	if (total <= 0) return null;

	return (progress: number) => {
		const revealed = Math.max(0, Math.min(1, progress)) * total;
		let cum = 0;
		for (const it of items) {
			if (revealed <= cum + it.len) {
				const local = Math.max(0, revealed - cum);
				try {
					const pt = it.el.getPointAtLength(local);
					return { x: pt.x, y: pt.y };
				} catch {
					return { x: 0, y: 0 };
				}
			}
			cum += it.len;
		}
		const last = items[items.length - 1];
		try {
			const pt = last.el.getPointAtLength(last.len);
			return { x: pt.x, y: pt.y };
		} catch {
			return { x: 0, y: 0 };
		}
	};
}

function elementToPathData(el: Element): string | null {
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
			for (let i = 0; i + 1 < nums.length; i += 2) d += `${i === 0 ? "M" : "L"}${nums[i]} ${nums[i + 1]} `;
			if (tag === "polygon") d += "Z";
			return d.trim();
		}
		case "rect": {
			const x = n("x"), y = n("y"), w = n("width"), h = n("height");
			if (w <= 0 || h <= 0) return null;
			return `M${x} ${y} H${x + w} V${y + h} H${x} Z`;
		}
		case "circle": {
			const cx = n("cx"), cy = n("cy"), r = n("r");
			if (r <= 0) return null;
			return `M${cx - r} ${cy} a ${r} ${r} 0 1 0 ${r * 2} 0 a ${r} ${r} 0 1 0 ${-r * 2} 0`;
		}
		case "ellipse": {
			const cx = n("cx"), cy = n("cy"), rx = n("rx"), ry = n("ry");
			if (rx <= 0 || ry <= 0) return null;
			return `M${cx - rx} ${cy} a ${rx} ${ry} 0 1 0 ${rx * 2} 0 a ${rx} ${ry} 0 1 0 ${-rx * 2} 0`;
		}
		default:
			return null;
	}
}
