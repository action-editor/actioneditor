/**
 * The SVG, shape and text clips of a loaded template, built from its side-band
 * records (`_shotstack.svgClipData`, `shapeClipData`, `textClipData`).
 *
 * `shotstackToOpenReel` fills only those records; the clips the Graphics and
 * Title engines hold are made here. Two loads need them: the editor host, when
 * a person opens a template, and `reconstructTemplateGraphics`, which serves an
 * agent's `editor_open`, an idle wake and every render from a saved template.
 * Each had its own copy of this code, and the copies drifted: the host reflowed
 * titles the composer had placed, which the headless load left alone, and the
 * headless load dropped the emphasis animation of an SVG or a shape. So the
 * same template could open one way for a person and another way for an agent.
 * Both now call {@link engineClipsFromSideband}.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { OPENREEL_EXT_MERGE_KEY, type OpenReelExtensions, parseExtensions } from "./extensions";
import { isMergeAffectedTextRecord, reflowTextClipsToAvoidOverlap } from "./reflow-text-clips";
import { keyframesFromSideband } from "./sideband/keyframes";
import { applySvgAnimationExt } from "./svg-animation-apply";
import { textClipSavedToLive } from "./text-clip-position";
import { fallbackTextBoxWidth } from "./sideband/text-clip";

type Json = Record<string, any>;

type MeasureCtx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

export interface SidebandProject {
	settings: { width?: number; height?: number };
	_shotstack?: {
		svgClipData?: Record<string, any>;
		shapeClipData?: Record<string, any>;
		textClipData?: Record<string, any>;
		merge?: Array<{ find: string; replace: string }>;
	};
}

/** The `__OPENREEL_EXT__` merge blob of a converted template, or null. */
export function readTemplateExtensions(project: SidebandProject): OpenReelExtensions | null {
	try {
		const entry = project._shotstack?.merge?.find((m) => m && m.find === OPENREEL_EXT_MERGE_KEY);
		if (!entry?.replace) return null;
		return parseExtensions(entry.replace);
	} catch {
		return null;
	}
}

/** Per-clip transform and blend extensions, and the SVG and emphasis animations, onto an SVG or shape. */
export function applyGraphicExt(clip: any, ext: OpenReelExtensions | null): void {
	const ce = ext?.clips?.[clip.id];
	if (ce) {
		clip.transform = {
			...clip.transform,
			...(ce.borderRadius ? { borderRadius: ce.borderRadius } : {}),
			...(ce.rotate3d ? { rotate3d: ce.rotate3d } : {}),
			...(ce.perspective ? { perspective: ce.perspective } : {}),
			...(ce.crop ? { crop: ce.crop } : {}),
		};
		if (ce.blendMode) clip.blendMode = ce.blendMode;
		if (ce.blendOpacity != null) clip.blendOpacity = ce.blendOpacity;
		// An SVG's tint and fit, a shape's dashes and even outline (collectGraphicExt).
		if (ce.colorStyle) clip.colorStyle = { ...ce.colorStyle };
		if (ce.preserveAspectRatio) clip.preserveAspectRatio = ce.preserveAspectRatio;
		if (ce.dashArray?.length && clip.style?.stroke) {
			clip.style = { ...clip.style, stroke: { ...clip.style.stroke, dashArray: [...ce.dashArray] } };
		}
		if (ce.evenStroke && clip.style?.stroke) clip.style = { ...clip.style, stroke: { ...clip.style.stroke, even: true } };
	}
	const ea = ext?.emphasisAnimations?.[clip.id];
	if (ea) clip.emphasisAnimation = { ...ea };
	const sa = ext?.svgAnimations?.[clip.id];
	if (sa) applySvgAnimationExt(clip, sa);
}

/** Stroke, shadow, letter spacing and the rest, and the text and emphasis animations, onto a title. */
export function applyTextExt(clip: any, ext: OpenReelExtensions | null): void {
	const ce = ext?.clips?.[clip.id];
	if (ce) {
		clip.style = {
			...clip.style,
			...(ce.strokeColor ? { strokeColor: ce.strokeColor } : {}),
			...(ce.strokeWidth ? { strokeWidth: ce.strokeWidth } : {}),
			...(ce.shadowColor ? { shadowColor: ce.shadowColor } : {}),
			...(ce.shadowBlur ? { shadowBlur: ce.shadowBlur } : {}),
			...(ce.shadowOffsetX ? { shadowOffsetX: ce.shadowOffsetX } : {}),
			...(ce.shadowOffsetY ? { shadowOffsetY: ce.shadowOffsetY } : {}),
			...(ce.textDecoration ? { textDecoration: ce.textDecoration } : {}),
			...(ce.letterSpacing ? { letterSpacing: ce.letterSpacing } : {}),
			...(typeof ce.paragraphSpacing === "number" && ce.paragraphSpacing > 0 ? { paragraphSpacing: ce.paragraphSpacing } : {}),
			...(ce.breakWords ? { breakWords: true } : {}),
			...(ce.hangBullets ? { hangBullets: true } : {}),
			...(typeof ce.bulletTab === "number" && ce.bulletTab > 0 ? { bulletTab: ce.bulletTab } : {}),
		};
		clip.transform = {
			...clip.transform,
			...(ce.borderRadius ? { borderRadius: ce.borderRadius } : {}),
			...(ce.rotate3d ? { rotate3d: ce.rotate3d } : {}),
			...(ce.perspective ? { perspective: ce.perspective } : {}),
			...(ce.crop ? { crop: ce.crop } : {}),
		};
		if (ce.blendMode) clip.blendMode = ce.blendMode;
		if (ce.blendOpacity != null) clip.blendOpacity = ce.blendOpacity;
		if (ce.styledRuns?.runs?.length && typeof ce.styledRuns.text === "string") {
			clip.styledRuns = { text: ce.styledRuns.text, runs: ce.styledRuns.runs.map((r) => ({ ...r })) };
		}
	}
	const ta = ext?.textAnimations?.[clip.id];
	if (ta) {
		clip.animation = {
			preset: ta.preset,
			params: ta.params || {},
			inDuration: ta.inDuration,
			outDuration: ta.outDuration,
			stagger: ta.stagger,
			unit: ta.unit,
		};
	}
	const ea = ext?.emphasisAnimations?.[clip.id];
	if (ea) clip.emphasisAnimation = { ...ea };
}

/** An SVG's viewBox from its `viewBox` attribute; 100 x 100 when it has none. */
export function svgViewBoxOf(svgContent: string): { minX: number; minY: number; width: number; height: number } {
	let viewBox = { minX: 0, minY: 0, width: 100, height: 100 };
	const vbMatch = svgContent.match(/viewBox=["']([^"']+)["']/i);
	if (vbMatch) {
		const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
		if (parts.length >= 4 && parts.every(Number.isFinite)) {
			viewBox = { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
		}
	}
	return viewBox;
}

/**
 * The markup of a record's `svgSrc`: inline, a data URI, or fetched. Null when
 * it cannot be had, and the clip is then left out of this session; its record
 * stays, so the template still holds it.
 */
export async function resolveSvgMarkup(
	svgSrc: unknown,
	fetchText: (url: string) => Promise<string | null>,
): Promise<string | null> {
	if (typeof svgSrc !== "string" || !svgSrc) return null;
	const head = svgSrc.trimStart();
	if (head.startsWith("<svg") || head.startsWith("<?xml")) return svgSrc;
	if (svgSrc.startsWith("data:")) {
		const commaIdx = svgSrc.indexOf(",");
		if (commaIdx < 0) return null;
		const payload = svgSrc.slice(commaIdx + 1);
		return svgSrc.includes(";base64") ? atob(payload) : decodeURIComponent(payload);
	}
	if (svgSrc.startsWith("http")) return fetchText(svgSrc);
	return null;
}

/**
 * The SVG clip for a record. The record's `clipWidth` x `clipHeight` is the
 * size on screen, drawn as `scale` times that; its `position` is the centre
 * less 0.5, moved in by half the drawn size when `positionAnchor` names an edge
 * (ShotStack puts the graphic's own edge against that side of the frame).
 * `syncSvgGeometry` (lib/editor/sideband/svg-clip.ts) is the inverse.
 */
export function svgClipFromSideband(clipId: string, data: Json, svgContent: string): Json {
	const viewBox = svgViewBoxOf(svgContent);
	const svgPos = data.position as { x: number; y: number } | undefined;
	const clipW = (data.clipWidth as number) || 0;
	const clipH = (data.clipHeight as number) || 0;
	const baseScale = (data.scale as number) || 1;
	let scaleX = baseScale;
	let scaleY = baseScale;
	if (clipW > 0 && clipH > 0) {
		scaleX = baseScale * (clipW / viewBox.width);
		scaleY = baseScale * (clipH / viewBox.height);
	}

	const anchor = ((data.positionAnchor as string) || "center").toLowerCase();
	const cw = (data.canvasWidth as number) || 1080;
	const ch = (data.canvasHeight as number) || 1080;
	const renderedW = viewBox.width * scaleX;
	const renderedH = viewBox.height * scaleY;
	let anchorOffsetX = 0;
	let anchorOffsetY = 0;
	if (anchor.includes("left")) anchorOffsetX = renderedW / 2 / cw;
	if (anchor.includes("right")) anchorOffsetX = -(renderedW / 2) / cw;
	if (anchor.includes("top")) anchorOffsetY = renderedH / 2 / ch;
	if (anchor.includes("bottom")) anchorOffsetY = -(renderedH / 2) / ch;

	return {
		id: clipId,
		type: "svg",
		trackId: data.trackId || "track-graphics",
		startTime: data.startTime,
		duration: data.duration,
		svgContent,
		viewBox,
		preserveAspectRatio: "xMidYMid",
		// What the Graphics Engine gives a new SVG; a tint or another fit comes
		// from the extension blob (applyGraphicExt).
		colorStyle: { colorMode: "none", tintColor: "#ffffff", tintOpacity: 1 },
		transform: {
			position: {
				x: (svgPos?.x || 0) + 0.5 + anchorOffsetX,
				y: (svgPos?.y || 0) + 0.5 + anchorOffsetY,
			},
			scale: { x: scaleX, y: scaleY },
			rotation: (data.rotation as number) || 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: data.opacity,
		},
		keyframes: keyframesFromSideband(data),
	};
}

/**
 * The shape clip for a record. A shape is drawn into a square of
 * `min(cw, ch) * 0.15` scaled by its transform, so `width` x `height` becomes
 * that scale; the anchor works as an SVG's does. `syncShapeGeometry`
 * (lib/editor/sideband/shape-clip.ts) is the inverse.
 */
export function shapeClipFromSideband(clipId: string, data: Json): Json {
	const shapeType = (data.shapeType as string) || "rectangle";
	const fillColor = (data.fillColor as string) || "#cccccc";
	const fillOpacity = typeof data.fillOpacity === "number" ? Math.min(1, Math.max(0, data.fillOpacity)) : 1;
	const strokeColor = data.strokeColor as string | undefined;
	const strokeWidth = (data.strokeWidth as number) || 0;
	const cornerRadius = (data.cornerRadius as number) || 0;
	const w = (data.width as number) || 100;
	const h = (data.height as number) || 100;

	const shapePos = data.position as { x: number; y: number } | undefined;
	const anchor = ((data.positionAnchor as string) || "center").toLowerCase();
	const cw = (data.canvasWidth as number) || 1080;
	const ch = (data.canvasHeight as number) || 1080;

	let anchorOffsetX = 0;
	let anchorOffsetY = 0;
	if (anchor.includes("left")) anchorOffsetX = w / 2 / cw;
	if (anchor.includes("right")) anchorOffsetX = -(w / 2) / cw;
	if (anchor.includes("top")) anchorOffsetY = h / 2 / ch;
	if (anchor.includes("bottom")) anchorOffsetY = -(h / 2) / ch;

	// Corner radii are compensated in the renderer so they stay circular
	// despite the non-uniform scale.
	const baseSize = Math.min(cw, ch) * 0.15;

	return {
		id: clipId,
		type: "shape",
		trackId: data.trackId || "track-graphics",
		startTime: data.startTime,
		duration: data.duration,
		shapeType,
		style: {
			fill: { type: "solid", color: fillColor, opacity: fillOpacity },
			stroke: {
				color: strokeColor || "transparent",
				width: strokeWidth,
				opacity: strokeColor ? 1 : 0,
				dashArray: [],
			},
			cornerRadius,
		},
		transform: {
			position: {
				x: (shapePos?.x || 0) + 0.5 + anchorOffsetX,
				y: (shapePos?.y || 0) + 0.5 + anchorOffsetY,
			},
			scale: {
				x: ((data.scale as number) || 1) * (w / baseSize),
				y: ((data.scale as number) || 1) * (h / baseSize),
			},
			rotation: (data.rotation as number) || 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: data.opacity,
		},
		keyframes: keyframesFromSideband(data),
	};
}

/**
 * The title for a record. A relative clip's saved position is the centre of
 * its box and the live one the aligned edge (lib/editor/text-clip-position.ts). A
 * relative clip with no box reads centred and wraps at a box made up from its
 * position, which is remembered on the record as `fallbackMaxWidth` so a save
 * can keep the clip widthless.
 */
export function textClipFromSideband(clipId: string, data: Json, canvas: { width?: number; height?: number }): Json {
	const textPos = data.position as { x: number; y: number } | undefined;
	const isAbsolute = data.absolutePosition as boolean;
	const cw = canvas.width || 1080;
	const mw = data.maxWidth as number | undefined;
	let tAlign = (data.textAlign as string) || "center";

	let resolvedX: number;
	let resolvedY: number;
	if (isAbsolute) {
		resolvedX = textPos?.x || 0;
		resolvedY = textPos?.y || 0;
	} else {
		({ x: resolvedX, y: resolvedY } = textClipSavedToLive(textPos, {
			textAlign: tAlign,
			maxWidth: mw,
			canvasWidth: cw,
		}));
	}

	// Left or right alignment needs a box to hold an edge. A saved clip without
	// one has only its centre, so it reads centred.
	if (!mw && !isAbsolute) tAlign = "center";

	let effectiveMW = mw;
	if (!effectiveMW) {
		effectiveMW = fallbackTextBoxWidth(resolvedX, tAlign, cw);
		data.fallbackMaxWidth = effectiveMW;
	}

	return {
		id: clipId,
		trackId: data.trackId || "track-text",
		startTime: data.startTime,
		duration: data.duration,
		text: data.text,
		style: {
			fontFamily: data.fontFamily,
			fontSize: data.fontSize,
			color: data.color,
			backgroundColor: (data.backgroundColor as string) || undefined,
			fontWeight: data.fontWeight || "normal",
			fontStyle: (data.fontStyle as string) || "normal",
			textAlign: tAlign,
			verticalAlign: (data.verticalAlign as string) || "middle",
			lineHeight: (data.lineHeight as number) || 1.2,
			// From the extension blob below, when it is not 0.
			letterSpacing: 0,
			maxWidth: effectiveMW,
		},
		transform: {
			position: { x: resolvedX, y: resolvedY },
			scale: { x: data.scale, y: data.scale },
			rotation: (data.rotation as number) || 0,
			anchor: isAbsolute ? { x: 0, y: 0 } : { x: 0.5, y: 0.5 },
			opacity: data.opacity,
		},
		keyframes: keyframesFromSideband(data),
		...(data.animation ? { animation: data.animation } : {}),
		// `text` is the fallback; the binding and the length policy ride here. A
		// save reads both off this clip, so leaving them out turned a merge field
		// into literal text and a `fill` clip into a fixed one.
		...(data.mergeKey ? { mergeKey: data.mergeKey } : {}),
		...(data.timing ? { timing: data.timing } : {}),
	};
}

/**
 * The load-time reflow: titles that share the screen are pushed apart where a
 * merge field can have made one taller than the author's layout. A clip placed
 * by its own left/top (absolute) or by the composer's layout (`pinned`) is not
 * moved, and neither is a cluster with no merge-bound text: the author placed
 * those by hand, and the session that saved them never moved them.
 */
export function reflowLoadedTextClips(
	textClips: Json[],
	records: Record<string, any>,
	canvasHeight: number,
	measureCtx: MeasureCtx,
): void {
	if (textClips.length < 2) return;
	const relativeClips = textClips.filter((c) => {
		const data = records[c.id];
		return !data?.absolutePosition && !data?.pinned;
	});
	if (relativeClips.length < 2) return;
	const before = new Map<string, number>(relativeClips.map((c) => [c.id, c.transform?.position?.y]));
	reflowTextClipsToAvoidOverlap(relativeClips as any[], canvasHeight || 1080, measureCtx, {
		onlyClustersWith: (c: any) => isMergeAffectedTextRecord(records[c.id]),
	});
	// A push is for this session's screen, not the file: the record remembers
	// where the title was put, and a save while it is still there writes the
	// author's position (textClipSidebandRecord). Saving the push moved titles
	// that overlap during a hand-over down on every first open and save.
	for (const clip of relativeClips) {
		const data = records[clip.id];
		if (!data) continue;
		const y = clip.transform?.position?.y;
		if (typeof y === "number" && y !== before.get(clip.id)) data.reflowedLiveY = y;
		else delete data.reflowedLiveY;
	}
}

export interface EngineClipsOptions {
	/** Fetch a remote `svgSrc`. Null (or a throw) leaves that SVG out of this session. */
	fetchSvgText?: (url: string) => Promise<string | null>;
	/** For the reflow's line wrapping; a fresh canvas when there is a document. */
	measureCtx?: MeasureCtx;
	/** The parsed `__OPENREEL_EXT__` blob, when the caller already has it. */
	ext?: OpenReelExtensions | null;
}

async function fetchTextOrNull(url: string): Promise<string | null> {
	const res = await fetch(url);
	return res.ok ? res.text() : null;
}

/**
 * Every SVG, shape and title the template's records describe, with the
 * extension blob applied (stroke, letter spacing, animations, blend, crop) and
 * the load-time reflow done. The clips are new objects; only a text record's
 * `fallbackMaxWidth` is written back.
 */
export async function engineClipsFromSideband(
	project: SidebandProject,
	opts: EngineClipsOptions = {},
): Promise<{ svgClips: Json[]; shapeClips: Json[]; textClips: Json[] }> {
	const ext = opts.ext !== undefined ? opts.ext : readTemplateExtensions(project);
	const fetchText = opts.fetchSvgText ?? fetchTextOrNull;
	const shot = project._shotstack;

	const svgClips: Json[] = [];
	for (const [clipId, data] of Object.entries<any>(shot?.svgClipData ?? {})) {
		try {
			const svgContent = await resolveSvgMarkup(data?.svgSrc, fetchText);
			if (!svgContent) {
				console.warn(`[engine-clips] SVG ${clipId} has no markup to load; it stays in the template`);
				continue;
			}
			svgClips.push(svgClipFromSideband(clipId, data, svgContent));
		} catch (e) {
			console.warn(`[engine-clips] SVG ${clipId} failed:`, e);
		}
	}
	for (const clip of svgClips) applyGraphicExt(clip, ext);

	const shapeClips: Json[] = [];
	for (const [clipId, data] of Object.entries<any>(shot?.shapeClipData ?? {})) {
		try {
			shapeClips.push(shapeClipFromSideband(clipId, data));
		} catch (e) {
			console.warn(`[engine-clips] shape ${clipId} failed:`, e);
		}
	}
	for (const clip of shapeClips) applyGraphicExt(clip, ext);

	const records = shot?.textClipData ?? {};
	const textClips: Json[] = [];
	for (const [clipId, data] of Object.entries<any>(records)) {
		textClips.push(textClipFromSideband(clipId, data, project.settings));
	}
	for (const clip of textClips) applyTextExt(clip, ext);

	if (textClips.length > 1) {
		const measureCtx =
			opts.measureCtx !== undefined
				? opts.measureCtx
				: typeof document !== "undefined"
					? document.createElement("canvas").getContext("2d")
					: null;
		reflowLoadedTextClips(textClips, records, project.settings.height || 1080, measureCtx);
	}

	return { svgClips, shapeClips, textClips };
}
