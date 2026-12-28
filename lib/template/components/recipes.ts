/**
 * Compile a filled atomic scene into clips (tracks, starts, recipes).
 */

import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { getKind, isPortraitRatio, zonesFor } from "./catalog";
import { fitFontSize, stackLineZone } from "./fit-text";
import { getGraphicKind } from "./graphics-catalog";
import { compileGraphic } from "./graphics-recipes";
import { type Look, MOTION_KNOBS, type MotionSpec, motionForLook } from "./motion";
import { asString, parseBulletLines, parseMediaUrls } from "./parse-slots";
import { estimateSpeechSeconds, speechStarts } from "./speech-timing";
import type {
	AtomicScene,
	CompiledClip,
	CompiledScene,
	ComponentRatio,
	EnterPreset,
	RecipeSpec,
	ZoneMap,
	ZoneRect,
} from "./types";
import {
	DEFAULT_SECONDS_PER_IMAGE,
	DEFAULT_SECONDS_PER_LINE,
	MAX_IMAGES,
	MAX_SLIDE_OVERLAYS,
} from "./types";

export type CompileCaptionOpts = {
	mergePrefix?: string;
	canvasHeight?: number;
	canvasWidth?: number;
	/** Force the caption band reserved (tests / explicit compose). */
	reserveCaptionBand?: boolean;
	/** Auto karaoke will burn on spoken scenes. */
	karaokeCaptions?: boolean;
	/** Kokoro will speak slideshow / outro text. */
	narrateSlides?: boolean;
	/** How a captions slot highlights: karaoke (default) or one word at a time ("kinetic"). */
	captionStyle?: "karaoke" | "word-highlight";
	/** Motion graphics: the face box, Look and brand the recipes lay out against. */
	graphics?: import("./graphics-recipes").GraphicCompileOpts;
	/**
	 * A Look for the whole deck: media slots of scene kinds take its enter /
	 * exit / frame / emphasis / idle, and overlays compile in it. `graphics.look`
	 * wins when both are given.
	 */
	deckLook?: Look;
};

const MEDIA_MOTION_KNOBS = ["enter", "exit", "frame", "emphasis", "idle"] as const;

/**
 * The motion a media slot of a scene kind carries: the knobs a `motionSpec`
 * names (validated), on top of the deck Look's when there is one. Nothing
 * when neither is given, so a plain deck compiles exactly as before. `rest`
 * never comes through (the zone decides) and timing stays with the recipe.
 */
export function mediaSlotMotion(
	recipe: Pick<RecipeSpec, "motionSpec">,
	look?: Look,
): Partial<MotionSpec> | undefined {
	const over = recipe.motionSpec;
	if (!over && !look) return undefined;
	const base = look ? motionForLook(look) : undefined;
	const out: Partial<MotionSpec> = {};
	for (const knob of MEDIA_MOTION_KNOBS) {
		const raw = over?.[knob];
		const list = MOTION_KNOBS[knob] as readonly string[];
		const value = typeof raw === "string" && list.includes(raw) ? raw : base?.[knob];
		if (value != null) (out as Record<string, string>)[knob] = value;
	}
	if (typeof over?.shadow === "boolean") out.shadow = over.shadow;
	else if (base) out.shadow = base.shadow;
	return Object.keys(out).length > 0 ? out : undefined;
}

/** True when this scene will have karaoke or a captions slot — keep text out of that band. */
export function sceneReservesCaptionBand(
	scene: AtomicScene,
	opts?: Pick<
		CompileCaptionOpts,
		"karaokeCaptions" | "narrateSlides" | "reserveCaptionBand"
	>,
): boolean {
	if (opts?.reserveCaptionBand === true) return true;
	if (opts?.reserveCaptionBand === false) return false;
	const kind = getKind(scene.kind);
	if (!kind) return false;
	if (kind.slots.some((slot) => slot.type === "captions")) return true;
	if (!opts?.karaokeCaptions) return false;
	const voiceover = scene.values.AI_VOICEOVER;
	if (typeof voiceover === "string" && voiceover.trim()) return true;
	if (kind.role === "footage") return true;
	if (kind.slug.startsWith("footage") || kind.slug.startsWith("fitted_media")) {
		return true;
	}
	if (!opts.narrateSlides) return false;
	return (
		kind.role === "title" ||
		kind.role === "section" ||
		kind.role === "content" ||
		kind.role === "outro"
	);
}

let clipSeq = 0;
function nextId(prefix: string): string {
	clipSeq += 1;
	return `${prefix}_${clipSeq.toString(36)}`;
}

function mergeRecipe(
	base: RecipeSpec | undefined,
	over: Partial<RecipeSpec> | undefined,
): RecipeSpec {
	return { recipe: "all_at_once", ...base, ...over };
}

function zoneOf(zones: ZoneMap, key: string): ZoneRect {
	return zones[key] ?? { x: 0.08, y: 0.3, w: 0.84, h: 0.2, align: "left" };
}

function textClip(opts: {
	slotKey: string;
	mergeKey: string;
	text: string;
	zone: ZoneRect;
	start: number;
	duration: number;
	enter?: EnterPreset;
	inDuration?: number;
	unit?: CompiledClip["unit"];
	stagger?: number;
	fontSize?: number;
	reveal?: CompiledClip["openreelReveal"];
	shareTrack?: string;
	textColor?: string;
	align?: ZoneRect["align"];
}): CompiledClip {
	return {
		id: nextId("tx"),
		trackHint: "text",
		shareTrack: opts.shareTrack,
		slotKey: opts.slotKey,
		mergeKey: opts.mergeKey,
		start: opts.start,
		duration: opts.duration,
		zone: opts.zone,
		kind: "text",
		text: opts.text,
		enter: opts.enter ?? "fade",
		inDuration: opts.inDuration ?? 0.5,
		unit: opts.unit,
		stagger: opts.stagger,
		fontSize: opts.fontSize,
		fontFamily: "Inter",
		fontWeight: 700,
		textColor: opts.textColor ?? "#ffffff",
		textAlign: opts.align ?? opts.zone.align ?? "left",
		openreelReveal: opts.reveal,
	};
}

function compileTextSlot(
	slotKey: string,
	raw: string | string[] | undefined,
	recipe: RecipeSpec,
	zone: ZoneRect,
	sceneDuration: number,
	canvasHeight: number,
	canvasWidth: number,
	prefix: string,
): { clips: CompiledClip[]; duration: number } {
	const enter = recipe.enter ?? "fade";
	const inDuration = recipe.inDuration ?? 0.5;

	if (recipe.recipe === "stagger_lines") {
		const text = asString(raw);
		const fit = fitFontSize(text, zone, canvasHeight, { maxLines: 8, canvasWidth });
		return {
			clips: [
				textClip({
					slotKey,
					mergeKey: `${prefix}${slotKey}`,
					text,
					zone,
					start: 0,
					duration: sceneDuration,
					enter,
					inDuration,
					unit: "line",
					stagger: 0.25,
					fontSize: fit.fontSize,
				}),
			],
			duration: sceneDuration,
		};
	}

	if (
		recipe.recipe === "sequence_lines" ||
		recipe.recipe === "alternate_lr" ||
		recipe.recipe === "with_speech"
	) {
		const lines = parseBulletLines(raw);
		const items = lines.length > 0 ? lines : [asString(raw) || " "];
		const cycle: EnterPreset[] =
			recipe.recipe === "alternate_lr"
				? ["slide-left", "slide-right"]
				: [enter];
		let starts: number[];
		let speechTotal = 0;
		if (recipe.recipe === "with_speech") {
			const timed = speechStarts(items);
			starts = timed.starts;
			speechTotal = timed.total + 0.6;
		} else {
			const step = recipe.secondsPerItem ?? DEFAULT_SECONDS_PER_LINE;
			starts = items.map((_, i) => i * step);
			speechTotal = (starts[starts.length - 1] ?? 0) + step;
		}
		const stack = recipe.stack ?? "accumulate";
		const needed = Math.max(sceneDuration, speechTotal, items.length * 0.5);
		const clips: CompiledClip[] = [];
		for (let i = 0; i < items.length; i++) {
			const lineEnter = cycle[i % cycle.length];
			const start = starts[i] ?? 0;
			const duration =
				stack === "replace"
					? Math.max(0.4, (starts[i + 1] ?? needed) - start)
					: Math.max(0.4, needed - start);
			const lineZone = stackLineZone(zone, i, items.length);
			const fit = fitFontSize(items[i], lineZone, canvasHeight, {
				maxLines: 2,
				canvasWidth,
			});
			clips.push(
				textClip({
					slotKey,
					mergeKey: `${prefix}${slotKey}_LINE_${i + 1}`,
					text: items[i],
					zone: lineZone,
					start,
					duration,
					enter: lineEnter,
					inDuration,
					fontSize: fit.fontSize,
					shareTrack: stack === "replace" ? `${prefix}${slotKey}` : undefined,
					reveal: {
						recipe: recipe.recipe,
						lineIndex: i,
						speechHint: estimateSpeechSeconds(items[i]),
					},
				}),
			);
		}
		return { clips, duration: needed };
	}

	const text = asString(raw);
	const fit = fitFontSize(text, zone, canvasHeight, { maxLines: 3, canvasWidth });
	return {
		clips: [
			textClip({
				slotKey,
				mergeKey: `${prefix}${slotKey}`,
				text,
				zone,
				start: 0,
				duration: sceneDuration,
				enter,
				inDuration,
				fontSize: fit.fontSize,
			}),
		],
		duration: sceneDuration,
	};
}

function compileMediaSlot(
	slotKey: string,
	raw: string | string[] | undefined,
	recipe: RecipeSpec,
	zone: ZoneRect,
	sceneDuration: number,
	prefix: string,
	asVideo: boolean,
	trimStart?: number,
	look?: Look,
	/** A key the scene binds this slot to (a named asset), in place of the prefixed one. */
	boundKey?: string,
): { clips: CompiledClip[]; duration: number } {
	const urls = parseMediaUrls(raw).slice(0, MAX_IMAGES);
	const slotMergeKey = boundKey || `${prefix}${slotKey}`;
	const motion = mediaSlotMotion(recipe, look);
	const items = urls.length > 0 ? urls : [""];
	const fit: "cover" | "contain" =
		recipe.recipe === "contain"
			? "contain"
			: recipe.recipe === "cover"
				? "cover"
				: "cover";
	const contain = recipe.recipe === "contain";
	const cycle: EnterPreset[] =
		recipe.enterCycle ??
		// "Left, then right, then fade", which is what the catalog offers this
		// recipe as. Nothing ever set an `enterCycle` for it, so it fell through
		// to the single-entry default below and played as repeated fades.
		(recipe.recipe === "alternate_push"
			? ["slide-left", "slide-right", "fade"]
			: [recipe.enter ?? "fade"]);
	const step = recipe.secondsPerItem ?? DEFAULT_SECONDS_PER_IMAGE;
	const sequential =
		recipe.recipe === "sequence" ||
		recipe.recipe === "crossfade" ||
		recipe.recipe === "alternate_push" ||
		// Ken Burns is a per-image move. Leaving it out of this list did not
		// merely skip the animation on a multi-image slot — it took the
		// single-item path below, which keeps `items[0]` and drops the rest.
		recipe.recipe === "ken_burns";

	if (sequential && items.length > 1) {
		const needed = items.length * step;
		const clips: CompiledClip[] = items.map((src, i) => ({
			id: nextId("md"),
			trackHint: asVideo ? "video" : "image",
			shareTrack: `${prefix}${slotKey}`,
			slotKey,
			mergeKey: `${slotMergeKey}_${i + 1}`,
			start: i * step,
			duration: step + (recipe.recipe === "crossfade" ? 0.6 : 0),
			zone,
			kind: asVideo ? "video" : "media",
			src,
			enter: cycle[i % cycle.length],
			inDuration: 0.5,
			mediaFit: fit,
			barFill: recipe.barFill,
			kenBurns: recipe.recipe === "ken_burns",
			crossfadeWithPrev:
				recipe.recipe === "crossfade" && i > 0 ? 0.6 : undefined,
			...(asVideo && trimStart != null && trimStart > 0 ? { trimStart } : {}),
			...(motion ? { motion } : {}),
		}));
		return { clips, duration: needed };
	}

	return {
		clips: [
			{
				id: nextId("md"),
				trackHint: asVideo ? "video" : "image",
				slotKey,
				mergeKey: slotMergeKey,
				start: 0,
				duration: sceneDuration,
				zone,
				kind: asVideo ? "video" : "media",
				src: items[0],
				enter: recipe.enter ?? "fade",
				inDuration: 0.5,
				mediaFit: contain ? "contain" : fit,
				barFill: recipe.barFill,
				kenBurns: recipe.recipe === "ken_burns",
				...(asVideo && trimStart != null && trimStart > 0 ? { trimStart } : {}),
				...(motion ? { motion } : {}),
			},
		],
		duration: sceneDuration,
	};
}

export function compileScene(
	scene: AtomicScene,
	ratio: ComponentRatio,
	opts?: CompileCaptionOpts,
): CompiledScene {
	if (getGraphicKind(scene.kind)) {
		// A motion graphic: its own recipes, with the scene's `motion` read as
		// knob overrides rather than per-slot recipes.
		return compileGraphic(
			{
				kind: scene.kind,
				values: scene.values,
				durationSec: scene.duration,
				motion: (scene.motion as { MOTION?: Partial<MotionSpec> } | undefined)?.MOTION,
			},
			ratio,
			{
				canvasWidth: opts?.canvasWidth,
				canvasHeight: opts?.canvasHeight,
				mergePrefix: opts?.mergePrefix,
				captionBand: opts?.karaokeCaptions ?? opts?.reserveCaptionBand ?? true,
				...(opts?.deckLook ? { look: opts.deckLook } : {}),
				...opts?.graphics,
			},
		);
	}
	const look: Look | undefined = opts?.graphics?.look ?? opts?.deckLook;
	const kind = getKind(scene.kind);
	if (!kind) {
		throw new Error(`Unknown template component kind: ${scene.kind}`);
	}
	const prefix = opts?.mergePrefix ?? "";
	const sourceRatio =
		scene.sourceRatio ??
		scene.motion?.CLIP_SRC?.sourceRatio ??
		(kind.slug.startsWith("fitted_media")
			? isPortraitRatio(ratio)
				? "16:9"
				: "9:16"
			: undefined);
	const zones = zonesFor(kind.slug, ratio, sourceRatio, {
		reserveCaptionBand: sceneReservesCaptionBand(scene, opts),
	});
	// The size build-edit.ts makes the edit: a square video is 1080 wide, not 1920.
	const dims = dimensionsForRatio(ratio, "1080p");
	const dimsH = opts?.canvasHeight ?? dims.height;
	const dimsW = opts?.canvasWidth ?? dims.width;
	let duration = scene.duration ?? (kind.role === "footage" ? 8 : 5);
	const clips: CompiledClip[] = [];

	clips.push({
		id: nextId("bg"),
		trackHint: "background",
		slotKey: "BACKGROUND",
		mergeKey: `${prefix}BACKGROUND`,
		start: 0,
		duration,
		zone: { x: 0, y: 0, w: 1, h: 1 },
		kind: "background",
		color: kind.background.color,
	});

	if (scene.backdrop?.src) {
		const dim = Math.min(0.95, Math.max(0, scene.backdrop.dim ?? 0.6));
		clips.push({
			id: nextId("bd"),
			trackHint: "image",
			slotKey: "BACKDROP",
			// No merge key: the picture is baked in, not a field a row fills.
			mergeKey: "",
			start: 0,
			duration,
			zone: { x: 0, y: 0, w: 1, h: 1 },
			kind: "media",
			src: scene.backdrop.src,
			mediaFit: "cover",
			kenBurns: true,
			opacity: Math.round((1 - dim) * 100) / 100,
		});
	}

	for (const slot of kind.slots) {
		const recipe = mergeRecipe(
			kind.motion.defaults[slot.key],
			scene.motion?.[slot.key],
		);
		const raw = scene.values[slot.key];
		if (slot.type === "text") {
			const text = asString(raw).trim();
			if (!text) continue;
			const compiled = compileTextSlot(
				slot.key,
				raw,
				recipe,
				zoneOf(zones, slot.key),
				duration,
				dimsH,
				dimsW,
				prefix,
			);
			clips.push(...compiled.clips);
			duration = Math.max(duration, compiled.duration);
		} else if (slot.type === "captions") {
			clips.push({
				id: nextId("cap"),
				trackHint: "captions",
				slotKey: slot.key,
				mergeKey: `${prefix}${slot.key}`,
				start: 0,
				duration,
				zone: zoneOf(zones, slot.key),
				kind: "captions",
				text: asString(raw),
				captionStyle: opts?.captionStyle ?? "karaoke",
				textColor: "#ffffff",
			});
		} else {
			const compiled = compileMediaSlot(
				slot.key,
				raw,
				recipe,
				zoneOf(zones, slot.key === "CLIP_SRC" ? "CLIP_SRC" : "MEDIA"),
				duration,
				prefix,
				slot.type === "video",
				slot.type === "video" ? scene.sourceIn : undefined,
				look,
				scene.slotMergeKeys?.[slot.key],
			);
			clips.push(...compiled.clips);
			duration = Math.max(duration, compiled.duration);
		}
	}

	// Attribution on quote delayed 1.5s
	if (kind.slug === "quote") {
		const attr = clips.find((c) => c.slotKey === "ATTRIBUTION");
		if (attr) {
			attr.start = 1.5;
			attr.duration = Math.max(0.5, duration - 1.5);
			attr.enter = "slide-up";
		}
	}

	// three_up stagger 0.4s
	if (kind.slug === "three_up") {
		for (let i = 1; i <= 3; i++) {
			const clip = clips.find((c) => c.slotKey === `ITEM_${i}`);
			if (clip) {
				clip.start = (i - 1) * 0.4;
				clip.duration = Math.max(0.5, duration - clip.start);
			}
		}
	}

	for (const clip of clips) {
		if (clip.kind === "background") {
			clip.duration = duration;
		} else if (clip.shareTrack) {
			// sequential replace / crossfade — leave per-item duration
		} else if (clip.start === 0) {
			clip.duration = duration;
		} else {
			clip.duration = Math.max(0.4, duration - clip.start);
		}
	}

	// A timed overlay: the words appear and leave inside the scene (a brand name
	// card that must be up by the eighth second, not for the whole shot).
	if (scene.overlayAt) {
		const start = Math.max(0, Math.min(duration - 0.4, scene.overlayAt.startSec));
		const end = Math.max(start + 0.4, Math.min(duration, scene.overlayAt.endSec));
		for (const clip of clips) {
			if (clip.kind !== "text") continue;
			clip.start = start;
			clip.duration = end - start;
		}
	}

	// Graphics over the slide: each compiles on its own (`S3_G1_MEDIA`), keeps
	// out of the caption band when this scene reserves it, and is shifted to its
	// anchor second; nothing runs past the slide.
	if (scene.overlays?.length) {
		const band = sceneReservesCaptionBand(scene, opts);
		scene.overlays.slice(0, MAX_SLIDE_OVERLAYS).forEach((overlay, i) => {
			const compiled = compileGraphic(
				{
					kind: overlay.kind,
					values: overlay.values,
					...(overlay.durationSec != null ? { durationSec: overlay.durationSec } : {}),
					...(overlay.motion ? { motion: overlay.motion } : {}),
				},
				ratio,
				{
					canvasWidth: dimsW,
					canvasHeight: dimsH,
					captionBand: band,
					...(look ? { look } : {}),
					...opts?.graphics,
					mergePrefix: `${prefix}G${i + 1}_`,
				},
			);
			const at = Math.max(0, Math.min(Math.max(0, duration - 0.4), overlay.atSec ?? 0));
			for (const clip of compiled.clips) {
				const start = Math.round((clip.start + at) * 1000) / 1000;
				const end = Math.min(start + clip.duration, duration);
				if (end - start < 0.2) continue;
				clips.push({ ...clip, over: i + 1, start, duration: Math.round((end - start) * 1000) / 1000 });
			}
		});
	}

	const mergeKeys = [...new Set(clips.map((c) => c.mergeKey).filter(Boolean))];
	return {
		kind: kind.slug,
		duration,
		background: kind.background.color,
		clips,
		mergeKeys,
	};
}

export function compileScenes(
	scenes: AtomicScene[],
	ratio: ComponentRatio,
	opts?: Omit<CompileCaptionOpts, "mergePrefix" | "canvasHeight">,
): { scenes: CompiledScene[]; totalDuration: number; mergeKeys: string[] } {
	let t = 0;
	const compiled: CompiledScene[] = [];
	const mergeKeys: string[] = [];
	scenes.forEach((scene, i) => {
		const prefix = `S${i + 1}_`;
		const one = compileScene(scene, ratio, { ...opts, mergePrefix: prefix });
		compiled.push(one);
		t += one.duration;
		mergeKeys.push(...one.mergeKeys);
	});
	return { scenes: compiled, totalDuration: t, mergeKeys };
}
