/**
 * Live SVG clip → its `_shotstack.svgClipData` entry.
 *
 * An SVG lives in the GraphicsEngine, and the template writer only sees its
 * side-band entry (and skips an entry with no `originalAsset`). Only an import
 * and the agent's `editor_add_svg` wrote one, so an SVG added in the editor (the
 * importer panel, the AI graphics panel, the track's add button, a motion
 * graphic) was in the preview and in no save; and nothing at save time read an
 * SVG's place, size or rotation back, so a drag or a resize of an imported one
 * was lost too. Both saves (`handleSave` in the editor host and
 * `saveProjectAsTemplate`) run this, as they run the shape sync.
 *
 * The numbers invert what the loaders do. They draw an SVG at
 * `entry.scale * clipWidth / viewBox.width` and put its centre at
 * `position + 0.5`, moved in by half its drawn size when `positionAnchor` names
 * an edge. An entry keeps its anchor, so an authored `left` + offset clip that
 * nobody moved is written back with the same anchor and offset.
 */

import { keyframesForSideband } from "./keyframes";

type Json = Record<string, unknown>;

export interface LiveSvgLike {
	id: string;
	trackId?: string;
	startTime?: number;
	duration?: number;
	svgContent?: string;
	viewBox?: { width?: number; height?: number };
	transform?: {
		position?: { x?: number; y?: number };
		scale?: { x?: number; y?: number };
		opacity?: number;
		rotation?: number;
	};
	keyframes?: unknown;
}

/** viewBox size the loaders give markup with no clip to ask: 100×100 when unset. */
function viewBoxOfMarkup(svg: unknown): { w: number; h: number } {
	if (typeof svg === "string") {
		const m = svg.match(/viewBox=["']([^"']+)["']/i);
		if (m) {
			const parts = m[1].trim().split(/[\s,]+/).map(Number);
			if (parts.length >= 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
				return { w: parts[2], h: parts[3] };
			}
		}
	}
	return { w: 100, h: 100 };
}

/**
 * The live clip's viewBox. Never the entry's `originalClip`: after one save and
 * reopen that holds the size on screen, and reading it as the viewBox scaled
 * the graphic by its own scale again.
 */
export function liveSvgViewBox(clip: LiveSvgLike, entry?: Json): { w: number; h: number } {
	const w = Number(clip.viewBox?.width) || 0;
	const h = Number(clip.viewBox?.height) || 0;
	if (w > 0 && h > 0) return { w, h };
	return viewBoxOfMarkup(clip.svgContent ?? entry?.svgSrc);
}

/** `fresh` unless it is the saved number again but for float noise. */
function settle(fresh: number, saved: unknown, tolerance: number): number {
	return typeof saved === "number" && Math.abs(fresh - saved) <= tolerance ? saved : fresh;
}

/** `entry` with the live clip's place, size, rotation, opacity, times, track and keyframes written in. */
export function syncSvgGeometry(
	entry: Json,
	clip: LiveSvgLike,
	canvas: { width?: number; height?: number },
): Json {
	const cw = canvas.width || 1080;
	const ch = canvas.height || 1080;
	const vb = liveSvgViewBox(clip, entry);
	const baseScale = Number(entry.scale) || 1;
	const sx = Math.abs(clip.transform?.scale?.x ?? 1);
	const sy = Math.abs(clip.transform?.scale?.y ?? 1);
	const drawnW = sx * vb.w;
	const drawnH = sy * vb.h;

	// An entry with no size is drawn at `entry.scale`; it stays sizeless while
	// the clip is still at that scale.
	const savedW = Number(entry.clipWidth) || 0;
	const savedH = Number(entry.clipHeight) || 0;
	let clipWidth = savedW;
	let clipHeight = savedH;
	const sized = savedW > 0 && savedH > 0;
	if (sized || Math.abs(sx - baseScale) > 1e-6 || Math.abs(sy - baseScale) > 1e-6) {
		clipWidth = settle(drawnW / baseScale, sized ? savedW : undefined, 1e-6 * Math.max(1, savedW));
		clipHeight = settle(drawnH / baseScale, sized ? savedH : undefined, 1e-6 * Math.max(1, savedH));
	}

	const anchorName = (entry.positionAnchor as string) || "center";
	const anchor = anchorName.toLowerCase();
	let aoX = 0;
	let aoY = 0;
	if (anchor.includes("left")) aoX = drawnW / 2 / cw;
	if (anchor.includes("right")) aoX = -(drawnW / 2) / cw;
	if (anchor.includes("top")) aoY = drawnH / 2 / ch;
	if (anchor.includes("bottom")) aoY = -(drawnH / 2) / ch;
	const saved = (entry.position ?? {}) as { x?: unknown; y?: unknown };
	const position = {
		x: settle((clip.transform?.position?.x ?? 0.5) - 0.5 - aoX, saved.x, 1e-9),
		y: settle((clip.transform?.position?.y ?? 0.5) - 0.5 - aoY, saved.y, 1e-9),
	};

	return {
		...entry,
		startTime: typeof clip.startTime === "number" ? clip.startTime : entry.startTime,
		duration: typeof clip.duration === "number" ? clip.duration : entry.duration,
		trackId: clip.trackId || entry.trackId,
		position,
		positionAnchor: anchorName,
		clipWidth,
		clipHeight,
		canvasWidth: cw,
		canvasHeight: ch,
		opacity: clip.transform?.opacity ?? entry.opacity ?? 1,
		rotation: clip.transform?.rotation ?? entry.rotation ?? 0,
		// Even when empty, so removed keyframes do not ride along in the spread.
		keyframes: keyframesForSideband(clip.keyframes),
	};
}

/** The entry for an SVG that has none: centre-anchored, its markup inline. */
export function svgSidebandEntry(
	clip: LiveSvgLike,
	canvas: { width?: number; height?: number },
): Json | null {
	const svg = clip.svgContent;
	if (typeof svg !== "string" || !svg.trim()) return null;
	const vb = liveSvgViewBox(clip);
	return syncSvgGeometry(
		{
			svgSrc: svg,
			positionAnchor: "center",
			scale: 1,
			opacity: 1,
			clipWidth: vb.w,
			clipHeight: vb.h,
			// `originalAsset` is what the exporter emits; without it the clip is skipped.
			originalAsset: { type: "svg", src: svg },
			// Empty: the exporter spreads this under the clip it writes, and a
			// width here was once read back as the viewBox.
			originalClip: {},
		},
		clip,
		canvas,
	);
}

/**
 * Sync every live SVG into `svgClipData`, in place, creating the entry of one
 * that has none. An entry whose clip is not in the engine is left as it is: a
 * remote SVG that failed to load this session is still part of the template.
 */
export function syncSvgClipsIntoSideband(
	svgClipData: Record<string, Json>,
	clips: readonly LiveSvgLike[],
	canvas: { width?: number; height?: number },
): { synced: number; created: number } {
	let synced = 0;
	let created = 0;
	for (const clip of clips) {
		const entry = svgClipData[clip.id];
		if (entry) {
			svgClipData[clip.id] = syncSvgGeometry(entry, clip, canvas);
			synced++;
			continue;
		}
		const fresh = svgSidebandEntry(clip, canvas);
		if (!fresh) continue;
		svgClipData[clip.id] = fresh;
		created++;
	}
	return { synced, created };
}

/** `svgClipData` without `clipId`; the same object when it holds no such entry. */
export function withoutSvgEntry<T extends Record<string, unknown>>(svgClipData: T, clipId: string): T {
	if (!(clipId in svgClipData)) return svgClipData;
	const { [clipId]: _gone, ...rest } = svgClipData;
	return rest as T;
}
