/**
 * Compiled scenes → ShotStack-shaped edit JSON.
 */

import { withClipMergeKey } from "@/lib/clip/merge";
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { svgInZone } from "./graphics-recipes";
import { compileScene } from "./recipes";
import type {
	CompiledClip,
	CompiledScene,
	ComponentRatio,
	SceneTransition,
} from "./types";

/**
 * How far the incoming scene is pulled back over the outgoing one.
 *
 * This is the whole difference between the two transitions. A crossfade
 * overlaps, so the two scenes are on screen together and dissolve into each
 * other. A dip to black must NOT overlap: the outgoing scene fades out to the
 * empty canvas, and only then does the incoming one fade in. Both used to
 * overlap — 0.5 against 0.6 — which is why "dip to black" looked like a
 * slightly slower crossfade and never showed any black.
 */
export const SCENE_TRANSITION_OVERLAP: Record<
	Exclude<SceneTransition, "cut">,
	number
> = {
	crossfade: 0.5,
	dipToBlack: 0,
};

/**
 * Both transitions fade; what differs is whether the fades overlap (see
 * {@link SCENE_TRANSITION_OVERLAP}). ShotStack has no "dip" primitive, so the
 * black comes from the gap rather than from the transition name.
 */
function transitionName(_kind: SceneTransition): string {
	return "fade";
}

/**
 * Center of a zone as a ShotStack offset from the canvas center. A positive
 * ShotStack `offset.y` moves UP, so a zone in the lower half of the canvas
 * gets a negative one. The sign used to be the other way round, which
 * mirrored every layout top-to-bottom: the title zone at the top landed at
 * the bottom and the picture zone at the bottom landed at the top.
 */
function zoneCenter(clip: CompiledClip): {
	position: string;
	offset: { x: number; y: number };
} {
	const cx = clip.zone.x + clip.zone.w / 2;
	const cy = clip.zone.y + clip.zone.h / 2;
	return { position: "center", offset: { x: cx - 0.5, y: 0.5 - cy } };
}

function round4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

/** The zone a media clip is fitted into, as the editor reads it. */
function mediaZone(clip: CompiledClip): { x: number; y: number; w: number; h: number } {
	return {
		x: round4(clip.zone.x),
		y: round4(clip.zone.y),
		w: round4(clip.zone.w),
		h: round4(clip.zone.h),
	};
}

function textAsset(clip: CompiledClip, canvasWidth: number) {
	return {
		type: "text",
		text: clip.text ?? "",
		font: {
			family: clip.fontFamily ?? "Inter",
			size: clip.fontSize ?? 48,
			color: clip.textColor ?? "#ffffff",
			weight: clip.fontWeight ?? 700,
		},
		alignment: clip.textAlign ?? "center",
		// The zone's width in canvas pixels: a fixed 1000-based width wrapped a
		// 16:9 column at half its real width.
		width: Math.round((clip.zone.w || 0.8) * canvasWidth),
		animation: {
			preset: clip.enter ?? "fade",
			duration: clip.inDuration ?? 0.5,
			...(clip.unit ? { unit: clip.unit } : {}),
			...(clip.stagger != null ? { stagger: clip.stagger } : {}),
		},
	};
}

function svgDataUrl(svg: string): string {
	return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** Graphic clips (shape, svg, lottie, particle, sound) as ShotStack-shaped assets. */
function graphicAsset(clip: CompiledClip, canvasWidth: number, canvasHeight: number) {
	switch (clip.kind) {
		case "shape":
			return {
				type: "shape",
				shape: clip.shape?.type === "circle" ? "circle" : "rectangle",
				width: Math.round(clip.zone.w * canvasWidth),
				height: Math.round(clip.zone.h * canvasHeight),
				// "none" is an outline only: a colour with no opacity, as the editor saves one.
				fill: clip.shape?.fill === "none" ? { color: "#ffffff", opacity: 0 } : { color: clip.shape?.fill ?? "#ffffff", opacity: clip.opacity ?? 1 },
				...(clip.shape?.stroke ? { stroke: { color: clip.shape.stroke, width: clip.shape.strokeWidth ?? 2 } } : {}),
				...(clip.shape?.type === "circle"
					? { circle: { radius: Math.round((Math.min(clip.zone.w * canvasWidth, clip.zone.h * canvasHeight) / 2)) } }
					: { rectangle: { width: Math.round(clip.zone.w * canvasWidth), height: Math.round(clip.zone.h * canvasHeight), cornerRadius: clip.shape?.cornerRadius ?? 0 } }),
			};
		case "svg":
			return { type: "svg", src: svgDataUrl(clip.svg ?? "<svg xmlns='http://www.w3.org/2000/svg'/>") };
		case "lottie":
			return { type: "lottie", ...(clip.lottie?.url ? { src: clip.lottie.url } : {}), ...(clip.lottie?.mediaId ? { mediaId: clip.lottie.mediaId } : {}), ...(clip.lottie?.json ? { json: clip.lottie.json } : {}) };
		case "particle":
			return { type: "particle", preset: clip.particle ?? "sparkle-magic" };
		case "sound":
			return { type: "audio", src: clip.sfx ? `/sfx/${clip.sfx}.wav` : "", volume: Math.round(10 ** ((clip.gainDb ?? -12) / 20) * 1000) / 1000 };
		default:
			return mediaAsset(clip);
	}
}

function mediaAsset(clip: CompiledClip) {
	const src = (clip.src ?? "").trim();
	return {
		type: clip.kind === "video" ? "video" : "image",
		// Empty footage stays a merge-field placeholder. A CDN stub (placehold.co)
		// used to land in originalUrl and block "Initializing editor..." on fetch.
		...(src ? { src } : {}),
		fit: clip.mediaFit ?? "cover",
		...(clip.trimStart != null && clip.trimStart > 0 ? { trim: clip.trimStart } : {}),
	};
}

function clipToShotstack(
	clip: CompiledClip,
	sceneStart: number,
	canvasWidth: number,
	boundary?: { transIn?: SceneTransition; transOut?: SceneTransition },
	sceneIndexForKenBurns = 0,
	canvasHeight = Math.round((canvasWidth * 9) / 16),
) {
	const isMedia = clip.kind === "media" || clip.kind === "video";
	const isGraphic =
		clip.kind === "shape" || clip.kind === "svg" || clip.kind === "lottie" || clip.kind === "particle" || clip.kind === "sound";
	const { position, offset } = zoneCenter(clip);
	const drawing = clip.kind === "svg" && svgInZone(clip.svg ?? "", clip.zone, canvasWidth, canvasHeight);
	const raw: Record<string, unknown> = {
		start: sceneStart + clip.start,
		length: clip.duration,
		position,
		// A picture is placed by its zone (below), so it carries no offset and
		// no scale of its own: the editor fits it into the box and the user's
		// later drag or zoom is a change from there.
		...(isMedia ? {} : { offset }),
		// A graphic's shapes, drawings and words are made in the size of their zone.
		scale:
			clip.kind === "background" || isMedia || clip.graphicKind
				? 1
				: Math.min(1, Math.max(clip.zone.w, clip.zone.h)),
		...(drawing ? { width: round4(drawing.width), height: round4(drawing.height) } : {}),
		...(isMedia ? { openreelZone: mediaZone(clip) } : {}),
		// Laid out by the composer: the editor must not reflow it against its
		// neighbours, which pushed a title off the bottom of the frame.
		...(clip.kind === "text" ? { openreelLayout: "zone" } : {}),
		...(isGraphic ? { openreelZone: mediaZone(clip) } : {}),
		asset:
			clip.kind === "background"
				? {
						type: "html",
						html: `<div style="background:${clip.color ?? "#000"};width:100%;height:100%"></div>`,
					}
				: clip.kind === "text"
					? textAsset(clip, canvasWidth)
					: clip.kind === "captions"
						? {
								type: "caption",
								text: clip.text ?? "",
								animation: { style: clip.captionStyle ?? "karaoke" },
							}
						: isGraphic
							? graphicAsset(clip, canvasWidth, canvasHeight)
							: mediaAsset(clip),
	};
	if (clip.openreelReveal) {
		raw.openreelReveal = clip.openreelReveal;
	}
	// Motion graphics ride as a sideband the editor compiles into keyframes on
	// load: lib/template/converter.ts collects it per clip and
	// packages/actioneditor-editor/editor/motion/pending-motion.ts applies it once the
	// project is in the store. The edit JSON has no keyframe channel of its own.
	if (clip.graphicKind || clip.motion) {
		raw.openreelMotion = {
			...(clip.graphicKind ? { kind: clip.graphicKind, over: clip.over ?? 0 } : {}),
			...(clip.motion ? { spec: clip.motion } : {}),
			zone: { x: clip.zone.x, y: clip.zone.y, w: clip.zone.w, h: clip.zone.h },
			...(clip.pathPoints ? { pathPoints: clip.pathPoints } : {}),
			...(clip.zoomTo ? { zoomTo: clip.zoomTo } : {}),
			...(clip.fillLength ? { fillLength: true } : {}),
			...(clip.wipeReveal ? { wipeReveal: clip.wipeReveal } : {}),
			...(clip.maskHole ? { maskHole: clip.maskHole } : {}),
			...(clip.rotate3d ? { rotate3d: clip.rotate3d } : {}),
			...(clip.muted ? { muted: true } : {}),
			...(clip.plateColor ? { plateColor: clip.plateColor } : {}),
			...(clip.textShadow ? { textShadow: true } : {}),
		};
	}
	if (clip.opacity != null && clip.opacity < 1) {
		raw.opacity = clip.opacity;
	}
	if (clip.kenBurns && (clip.kind === "media" || clip.kind === "video")) {
		// A slow push on a still: the converter turns the effect into scale
		// keyframes. Alternate the direction so consecutive stills differ.
		raw.effect = sceneIndexForKenBurns % 2 === 0 ? "kenBurnsIn" : "kenBurnsOut";
	}
	const trans: Record<string, string> = {};
	if (clip.crossfadeWithPrev) trans.in = "fade";
	if (boundary?.transIn) trans.in = transitionName(boundary.transIn);
	if (boundary?.transOut) trans.out = transitionName(boundary.transOut);
	if (Object.keys(trans).length > 0) raw.transition = trans;
	return withClipMergeKey(raw, clip.mergeKey, clip.id);
}

function zOrder(clip: CompiledClip): number {
	if (clip.kind === "background") return 0;
	if (clip.kind === "media" || clip.kind === "video") return 1;
	if (clip.kind === "shape" || clip.kind === "svg" || clip.kind === "lottie") return 2;
	if (clip.kind === "text") return 3;
	if (clip.kind === "particle") return 4;
	return 5;
}

/**
 * Where a lane sits in the editor's track list. The editor draws track 0 in
 * FRONT, so text lanes come first, pictures behind them and a dimmed backdrop
 * last. Lanes used to be listed in the order the clips were met, picture
 * first, which put every picture in front of the words on its slide.
 */
function laneRank(clip: CompiledClip): number {
	if (clip.kind === "sound") return 4;
	if (clip.slotKey === "BACKDROP") return 3;
	if (clip.kind === "media" || clip.kind === "video") return 2;
	if (clip.kind === "shape" || clip.kind === "svg" || clip.kind === "lottie") return 1;
	return 0;
}

export interface EditAudio {
	/** A music bed under the whole edit. */
	soundtrack?: { url: string; volume?: number };
	/** Short hits at timeline seconds (a whoosh on a cut, a pop when a name card lands). */
	sfx?: Array<{ url: string; start: number; duration?: number; volume?: number }>;
}

export function compiledToEdit(
	scenes: CompiledScene[],
	ratio: ComponentRatio,
	name = "Composed template",
	opts?: { sceneTransition?: SceneTransition } & EditAudio,
): Record<string, unknown> {
	const dims = dimensionsForRatio(ratio, "1080p");
	const tracks: Array<{ clips: Record<string, unknown>[] }> = [];
	// Group clips into tracks: background first, then media shareTracks, then each text clip, then captions.
	const lanes = new Map<string, { clips: Record<string, unknown>[]; over: number; rank: number; at: number }>();
	/**
	 * A graphic lies over the slide it was put on, and a later one over an earlier one. Of its own
	 * parts the later is in front, as when it is inserted by hand; of a slide's, the earlier.
	 */
	function lane(key: string, clip: CompiledClip): Record<string, unknown>[] {
		const kept = lanes.get(key);
		if (kept) return kept.clips;
		const made = { clips: [], over: clip.kind === "sound" ? -1 : (clip.over ?? 0), rank: laneRank(clip), at: clip.graphicKind ? -lanes.size : lanes.size };
		lanes.set(key, made);
		return made.clips;
	}

	const trans =
		opts?.sceneTransition && opts.sceneTransition !== "cut"
			? opts.sceneTransition
			: undefined;
	const overlap = trans ? SCENE_TRANSITION_OVERLAP[trans] : 0;
	let sceneStart = 0;
	scenes.forEach((scene, sceneIndex) => {
		const ordered = [...scene.clips].sort((a, b) => zOrder(a) - zOrder(b));
		for (const clip of ordered) {
			// Solid plates stay on timeline.background. Emitting them as HTML
			// forced the editor host through foreignObject Image() rasterize,
			// which Chrome never completes — Make 16:9 hung on Initializing.
			if (clip.kind === "background") continue;
			const key =
				clip.kind === "sound"
					? "sfx"
					: clip.shareTrack
						? `share:${clip.shareTrack}`
						: `${clip.kind}:${clip.id}`;
			const isLayer =
				clip.kind === "media" || clip.kind === "video" || clip.kind === "text";
			const atHead = clip.start < 0.05;
			const atTail =
				Math.abs(clip.start + clip.duration - scene.duration) < 0.05;
			lane(key, clip).push(
				clipToShotstack(
					clip,
					sceneStart,
					dims.width,
					{
						transIn:
							trans && isLayer && atHead && sceneIndex > 0 ? trans : undefined,
						transOut:
							trans && isLayer && atTail && sceneIndex < scenes.length - 1
								? trans
								: undefined,
					},
					sceneIndex,
					dims.height,
				),
			);
		}
		sceneStart += Math.max(0.1, scene.duration - overlap);
	});

	const frontToBack = [...lanes.values()].sort((a, b) => b.over - a.over || a.rank - b.rank || a.at - b.at);
	for (const { clips } of frontToBack) tracks.push({ clips });
	const sfx = (opts?.sfx ?? []).filter((hit) => hit.url && Number.isFinite(hit.start));
	if (sfx.length > 0) {
		tracks.push({
			clips: sfx.map((hit) => ({
				start: Math.max(0, hit.start),
				length: Math.max(0.1, hit.duration ?? 0.6),
				asset: { type: "audio", src: hit.url, volume: hit.volume ?? 0.8 },
			})),
		});
	}

	// One entry per key: slides bound to the same named asset share a key, and
	// the first slide's value stands for all of them.
	const mergeByKey = new Map<string, string>();
	for (const s of scenes) {
		for (const c of s.clips) {
			if (!c.mergeKey || !(c.text || c.src)) continue;
			const find = `{{ ${c.mergeKey} }}`;
			if (!mergeByKey.has(find)) mergeByKey.set(find, c.text || c.src || "");
		}
	}
	const merge = [...mergeByKey].map(([find, replace]) => ({ find, replace }));

	const plate = scenes
		.flatMap((s) => s.clips)
		.find((c) => c.kind === "background");
	void name;
	const soundtrack = opts?.soundtrack?.url
		? { src: opts.soundtrack.url, effect: "fadeOut", volume: opts.soundtrack.volume ?? 0.25 }
		: undefined;
	return {
		timeline: {
			background: plate?.color ?? scenes[0]?.background ?? "#000000",
			...(soundtrack ? { soundtrack } : {}),
			tracks,
		},
		output: {
			format: "mp4",
			fps: 30,
			size: { width: dims.width, height: dims.height },
		},
		merge,
	};
}

export function prototypeEdit(
	kindSlug: string,
	ratio: ComponentRatio,
): Record<string, unknown> {
	const compiled = compileScene({ kind: kindSlug, values: {} }, ratio);
	return compiledToEdit([compiled], ratio, kindSlug);
}
