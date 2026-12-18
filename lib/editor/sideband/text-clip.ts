/**
 * The `_shotstack.textClipData` record for a live text clip, built the same way
 * by every save.
 *
 * Text clips live in the TitleEngine, not on the timeline, and the exporter
 * writes only what this side-band says about them. The editor's save used to
 * update records that already existed and leave a title added from the timeline
 * with none, which the exporter then dropped; the pipeline save synthesised one.
 * Both saves now go through here.
 */

import { keyframesForSideband } from "./keyframes";
import { textClipLiveToSaved } from "../text-clip-position";

export interface LiveTextClipLike {
	id: string;
	trackId: string;
	startTime: number;
	duration: number;
	text: string;
	style: {
		fontFamily?: string;
		fontSize?: number;
		fontWeight?: string | number;
		fontStyle?: string;
		color?: string;
		backgroundColor?: string;
		textAlign?: string;
		verticalAlign?: string;
		lineHeight?: number;
		maxWidth?: number;
	};
	transform: {
		position: { x: number; y: number };
		scale?: { x: number; y: number };
		opacity?: number;
		rotation?: number;
	};
	mergeKey?: string;
	timing?: unknown;
	keyframes?: unknown;
	animation?: {
		preset?: string;
		inDuration?: number;
		outDuration?: number;
		stagger?: number;
		unit?: string;
		params?: unknown;
	} | null;
}

export type TextClipRecord = Record<string, unknown>;

/**
 * The animation presets a ShotStack asset of each type can play, from its API
 * reference: a text asset only types out (TextAsset `animation.preset`), a
 * rich-text asset has six. A title asset has none.
 */
const SHOTSTACK_TEXT_PRESETS: Readonly<Record<string, readonly string[]>> = {
	text: ["typewriter"],
	"rich-text": ["fadeIn", "slideIn", "typewriter", "ascend", "shift", "movingLetters"],
};

/**
 * The animation a title's record carries to its ShotStack asset (the exporter
 * writes the record's onto the asset; OpenReel plays the live one from the
 * extension blob). That is the live preset when ShotStack can play it on that
 * asset, or when it is the preset the asset was authored with, so a ShotStack
 * render and an OpenReel render agree. Any other preset, and none, gives
 * undefined: ShotStack cannot play it, and the exporter takes the authored one
 * off rather than leave a different animation there. Before, the record kept
 * the import's preset, so a title changed from typewriter to fade in the
 * editor still typed out in a ShotStack render.
 */
export function shotstackTextAnimation(
	live: LiveTextClipLike["animation"],
	originalAsset: unknown,
): TextClipRecord | undefined {
	const preset = live?.preset;
	if (!live || !preset || preset === "none") return undefined;
	const asset = (originalAsset ?? {}) as { type?: unknown; animation?: { preset?: unknown } };
	const type = typeof asset.type === "string" ? asset.type : "text";
	const authored = asset.animation?.preset === preset;
	if (!authored && !SHOTSTACK_TEXT_PRESETS[type]?.includes(preset)) return undefined;
	return {
		preset,
		inDuration: live.inDuration,
		outDuration: live.outDuration,
		params: live.params ?? {},
		...(live.unit ? { unit: live.unit } : {}),
		...(typeof live.stagger === "number" ? { stagger: live.stagger } : {}),
	};
}

/**
 * Where a clip saved with no box wraps once loaded: the space from its position
 * to the canvas edge it reads toward, or the symmetric space around a centred
 * one. Both loads compute this and remember it on the record as
 * `fallbackMaxWidth`, so a save can tell a box the user set from one the load
 * made up and keep the clip widthless.
 */
export function fallbackTextBoxWidth(liveX: number, textAlign: string, canvasWidth: number): number {
	if (textAlign === "left") return Math.max(100, (1.0 - liveX) * canvasWidth);
	if (textAlign === "right") return Math.max(100, liveX * canvasWidth);
	const halfAvail = Math.min(liveX, 1.0 - liveX) * canvasWidth;
	return Math.max(100, halfAvail * 2);
}

export function textClipSidebandRecord(
	tc: LiveTextClipLike,
	existing: TextClipRecord | undefined,
	canvas: { width?: number; height?: number },
): TextClipRecord {
	const canvasWidth = canvas.width || 1080;
	const canvasHeight = canvas.height || 1080;
	const isAbsolute = existing?.absolutePosition === true;
	const textAlign = tc.style.textAlign ?? "center";

	// A saved relative position is the centre of the box; the live one is the
	// aligned edge. Absolute keeps the 0..1 point as it is.
	//
	// Left- or right-aligned text with no box holds its edge at the live x, and a
	// saved file can only say that with a box: the load reads a widthless clip as
	// centred on its position, so "left at 0.08" came back centred on 0.08 with
	// half of it off the frame. Such a clip is saved with the box the load would
	// have made up for it, from its edge to the canvas edge it reads toward, and
	// reopens left- or right-aligned at the same x.
	const edgeBox =
		!isAbsolute && !tc.style.maxWidth && (textAlign === "left" || textAlign === "right")
			? fallbackTextBoxWidth(tc.transform.position.x, textAlign, canvasWidth)
			: undefined;
	const boxWidth = edgeBox ?? tc.style.maxWidth;
	const pos = isAbsolute
		? { x: tc.transform.position.x, y: tc.transform.position.y }
		: textClipLiveToSaved(tc.transform.position, {
				textAlign,
				maxWidth: boxWidth,
				canvasWidth,
			});
	// Still where the load's reflow pushed it (reflowLoadedTextClips): the file
	// keeps the author's height, as it does when no merge row is in play.
	const savedY = (existing?.position as { y?: unknown } | undefined)?.y;
	if (
		!isAbsolute &&
		typeof existing?.reflowedLiveY === "number" &&
		existing.reflowedLiveY === tc.transform.position.y &&
		typeof savedY === "number"
	) {
		pos.y = savedY;
	}

	// A box the load made up for a widthless clip stays out of the saved file
	// while the clip still wraps at it and still reads centred. A resize, or an
	// alignment that needs an edge to hold, writes the box so the next load
	// agrees with this save about where the text sits.
	const fallback = existing?.fallbackMaxWidth;
	const keepWidthless =
		typeof fallback === "number" &&
		tc.style.maxWidth === fallback &&
		(isAbsolute || textAlign === "center");

	const record: TextClipRecord = {
		...(existing ?? {}),
		text: tc.text,
		startTime: tc.startTime,
		duration: tc.duration,
		trackId: tc.trackId,
		position: pos,
		absolutePosition: isAbsolute,
		scale: tc.transform.scale?.x ?? 1,
		opacity: tc.transform.opacity ?? 1,
		rotation: tc.transform.rotation ?? 0,
		fontFamily: tc.style.fontFamily,
		fontSize: tc.style.fontSize,
		fontWeight: tc.style.fontWeight,
		fontStyle: tc.style.fontStyle,
		color: tc.style.color,
		backgroundColor: tc.style.backgroundColor,
		textAlign: tc.style.textAlign,
		verticalAlign: tc.style.verticalAlign,
		lineHeight: tc.style.lineHeight,
		maxWidth: keepWidthless ? undefined : boxWidth,
		// The binding and the length policy, not this render's values: `text` and
		// the times above are the fallback and the resolved preview, which the
		// converter re-derives from these.
		mergeKey: tc.mergeKey,
		timing: tc.timing,
		// Written even when empty, so keyframes the user removed do not ride along
		// in the spread of the last save's record.
		keyframes: keyframesForSideband(tc.keyframes),
		// What the exporter writes onto the ShotStack asset; the live animation
		// rides in the extension blob. Undefined when ShotStack cannot play the
		// live preset there, and when the animation was removed: left as the
		// import read it, the exporter wrote it back and it returned on the next
		// open.
		animation: shotstackTextAnimation(tc.animation, existing?.originalAsset),
	};

	// A clip the editor or a pipeline made has no ShotStack asset to start from.
	// The exporter emits nothing without one, so build the smallest text asset;
	// it overlays the live text, font, alignment and background on top.
	if (!record.originalAsset) {
		const verticalAlign =
			tc.style.verticalAlign === "middle" ? "center" : (tc.style.verticalAlign ?? "center");
		record.originalAsset = {
			type: "text",
			text: tc.text,
			font: {
				family: tc.style.fontFamily,
				size: tc.style.fontSize,
				color: tc.style.color,
				...(tc.style.fontWeight && tc.style.fontWeight !== "normal"
					? { weight: String(tc.style.fontWeight) }
					: {}),
			},
			...(tc.style.backgroundColor && tc.style.backgroundColor !== "transparent"
				? { background: tc.style.backgroundColor }
				: {}),
			align: { horizontal: textAlign, vertical: verticalAlign },
		};
	}
	if (!record.originalClip) record.originalClip = {};

	// An absolute clip's position is read back from the asset's left/top, which
	// the import checks after padding, so the stale padding has to go.
	if (isAbsolute) {
		const origAsset = { ...(record.originalAsset as Record<string, unknown>) };
		origAsset.left = Math.round(pos.x * canvasWidth);
		origAsset.top = Math.round(pos.y * canvasHeight);
		delete origAsset.padding;
		record.originalAsset = origAsset;
	}

	return record;
}
