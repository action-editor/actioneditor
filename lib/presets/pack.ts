/**
 * Preset packs: one JSON file of plain-data presets for the families the
 * engine already parameterises (filter looks, motion, particles, SVG
 * animations, PiP layouts, export settings, LUTs, stickers, sounds).
 *
 * Nothing in a pack runs. `parsePresetPack` checks every field against what
 * the engine reads (unknown fields are refused, numbers are clamped to the
 * range the consumer accepts), and `installPresetPack` adds the result to the
 * per-family registries. Applying a pack preset copies its values into the
 * clip, so a project that used one renders on the cloud renderer and on any
 * machine without the pack.
 *
 * Pure: no DOM, no Node built-ins, no network. Safe in the browser, on the
 * server and in a worker.
 *
 * Media (stickers, sounds) must be inline `data:` URLs, not https links. The
 * value is copied into the project (a sticker clip stores its image URL; a
 * sound is imported into the media library and uploaded like a local file), so
 * an inline payload is one every renderer can read, never taints the export
 * canvas for want of CORS headers, and cannot disappear or be swapped after
 * the pack was checked. The cost is size, which the limits below bound.
 *
 * Part of the preset-packs seam: the header of
 * packages/actioneditor-core/src/presets/preset-registry.ts lists the family
 * registries and the four places in this file a new family is written into
 * (PRESET_PACK_MAX_COUNT, `PresetPack`, `parsePresetPack`,
 * `installPresetPack`). A family is added to all four or to none.
 */

import { soundCatalogRegistry } from "@actioneditor/core/audio/sound-library-engine";
import { PARTICLE_EFFECT_TYPES, type ParticlePreset, particlePresetRegistry } from "@actioneditor/core/effects/particle-presets";
import { DEFAULT_PARTICLE_CONFIG, type ParticleConfig } from "@actioneditor/core/effects/particle-types";
import { stickerCatalogRegistry } from "@actioneditor/core/graphics/sticker-library";
import {
	SVG_ANIMATION_DURATION_RANGE,
	SVG_ANIMATION_PRESETS,
	type SVGAnimationPreset,
	svgAnimationPresetRegistry,
} from "@actioneditor/core/graphics/svg-animation-presets";
import type { GraphicAnimationType, StickerItem } from "@actioneditor/core/graphics/types";
import { LUT_PRESET_MAX_CHARS, type LutPreset, lutPresetRegistry, parseLutPreset } from "@actioneditor/core/presets/lut-presets";
import type { PresetRegistry } from "@actioneditor/core/presets/preset-registry";
import type { MoodTag, MusicGenre, SFXCategory, SoundCategory, SoundItem } from "@actioneditor/core/types/sound-library";
import {
	FILTER_CATEGORIES,
	type FilterEffect,
	type FilterEffectType,
	type FilterPreset,
	filterPresetRegistry,
} from "@actioneditor/core/video/filter-presets";
import { type PipPreset, pipPresetRegistry } from "@actioneditor/core/video/pip-presets";
import type { AudioExportSettings, VideoExportSettings } from "@actioneditor/core/export/types";
import { exportPresetRegistry, type PlatformExportPreset } from "@/packages/actioneditor-editor/services/export-presets";
import {
	type AnimatableProperty,
	type EasingFunction,
	type MotionPreset,
	motionPresetRegistry,
	type PresetCategory,
	type PresetKeyframe,
	type PresetPropertyTrack,
} from "@/packages/actioneditor-editor/services/motion-presets";

// ── limits ──────────────────────────────────────────────────────────────────

export const PRESET_PACK_VERSION = 1;
/** A whole pack, as UTF-8 JSON. */
export const PRESET_PACK_MAX_BYTES = 2 * 1024 * 1024;
/** One LUT's text. */
export const PRESET_PACK_MAX_LUT_BYTES = LUT_PRESET_MAX_CHARS;
/** One sticker's data: URL. */
export const PRESET_PACK_MAX_STICKER_BYTES = 256 * 1024;
/** One sound's data: URL. */
export const PRESET_PACK_MAX_SOUND_BYTES = 1024 * 1024;

/** Most entries a pack may carry per family. */
export const PRESET_PACK_MAX_COUNT = {
	filterLooks: 100,
	motionPresets: 100,
	particlePresets: 100,
	svgAnimations: 100,
	pipPresets: 100,
	exportPresets: 100,
	luts: 16,
	stickers: 64,
	sounds: 32,
} as const;

export type PresetPackFamily = keyof typeof PRESET_PACK_MAX_COUNT;
export const PRESET_PACK_FAMILIES = Object.keys(PRESET_PACK_MAX_COUNT) as PresetPackFamily[];

// ── the format ──────────────────────────────────────────────────────────────

/** An SVG entrance/exit: one of the built-in animation types with its own timing. */
export interface PackSvgAnimation {
	id: string;
	name: string;
	description: string;
	category: "entrance" | "emphasis" | "exit";
	type: GraphicAnimationType;
	duration: number;
	easing: string;
}

export interface PackSound {
	id: string;
	name: string;
	category: SoundCategory;
	subcategory: MusicGenre | SFXCategory;
	/** Seconds. */
	duration: number;
	bpm?: number;
	key?: string;
	tags: string[];
	mood?: MoodTag[];
	/** `data:audio/…;base64,…` */
	audioUrl: string;
	license: "royalty-free" | "creative-commons" | "custom";
	attribution?: string;
}

/**
 * A checked pack. It is still the file format: every preset id has become
 * `owner/name` and every number is in range, and `JSON.stringify(pack)` parses
 * back to the same pack.
 */
export interface PresetPack {
	packVersion: 1;
	/** `owner.name` */
	id: string;
	name: string;
	author: string;
	version: string;
	description?: string;
	filterLooks: FilterPreset[];
	motionPresets: MotionPreset[];
	particlePresets: ParticlePreset[];
	svgAnimations: PackSvgAnimation[];
	pipPresets: PipPreset[];
	exportPresets: PlatformExportPreset[];
	luts: LutPreset[];
	stickers: StickerItem[];
	sounds: PackSound[];
}

export type ParsePresetPackResult = { ok: true; pack: PresetPack } | { ok: false; error: string };

// ── checking helpers ────────────────────────────────────────────────────────

class Refusal extends Error {}

const refuse = (message: string): never => {
	throw new Refusal(message);
};

type Json = Record<string, unknown>;

/** A plain object with no key outside `allowed`. */
function object(value: unknown, path: string, allowed: readonly string[]): Json {
	if (!value || typeof value !== "object" || Array.isArray(value)) return refuse(`${path} must be an object.`);
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) refuse(`${path} has an unknown field "${key}".`);
	}
	return value as Json;
}

function array(value: unknown, path: string, max: number, min = 0): unknown[] {
	if (!Array.isArray(value)) return refuse(`${path} must be a list.`);
	if (value.length > max) refuse(`${path} has ${value.length} entries; at most ${max} are allowed.`);
	if (value.length < min) refuse(`${path} needs at least ${min}.`);
	return value;
}

function text(value: unknown, path: string, max: number): string {
	if (typeof value !== "string") return refuse(`${path} must be text.`);
	const trimmed = value.trim();
	if (!trimmed) refuse(`${path} must not be empty.`);
	if (trimmed.length > max) refuse(`${path} is longer than ${max} characters.`);
	// Control characters have no business in a label.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is being refused
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) refuse(`${path} contains control characters.`);
	return trimmed;
}

/** Text that may be left out, or left blank (a description). */
const optionalText = (value: unknown, path: string, max: number): string | undefined =>
	value === undefined ? undefined : typeof value === "string" && !value.trim() ? "" : text(value, path, max);

/** A finite number, pulled into [min, max]. */
function number(value: unknown, path: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return refuse(`${path} must be a number.`);
	return Math.min(max, Math.max(min, value));
}

const integer = (value: unknown, path: string, min: number, max: number): number => Math.round(number(value, path, min, max));

function boolean(value: unknown, path: string): boolean {
	if (typeof value !== "boolean") return refuse(`${path} must be true or false.`);
	return value;
}

function oneOf<T extends string | number>(value: unknown, path: string, options: readonly T[]): T {
	if (!options.includes(value as T)) return refuse(`${path} must be one of: ${options.join(", ")}.`);
	return value as T;
}

function tags(value: unknown, path: string): string[] {
	return array(value, path, 12).map((tag, i) => text(tag, `${path}[${i}]`, 32));
}

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const PACK_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/**
 * A preset's id as the registries know it: `owner/name`. A pack may write the
 * bare name, or the full id under its own owner; it may not claim another's.
 */
function presetId(value: unknown, path: string, owner: string, seen: Set<string>): string {
	if (typeof value !== "string") return refuse(`${path} must be text.`);
	const local = value.startsWith(`${owner}/`) ? value.slice(owner.length + 1) : value;
	if (!NAME.test(local) || local.length > 48) {
		refuse(`${path} "${value.slice(0, 60)}" must be a lowercase name (a-z, 0-9, -), optionally written ${owner}/name.`);
	}
	const id = `${owner}/${local}`;
	if (seen.has(id)) refuse(`${path} "${id}" is used twice.`);
	seen.add(id);
	return id;
}

// ── filter looks ────────────────────────────────────────────────────────────

/**
 * The ranges the effects engine and the Inspector's sliders work in
 * (video-effects-engine.ts, VideoEffectsSection.tsx): brightness is added to
 * the colour, contrast and saturation multiply it (the sliders stop at 200%),
 * blur is capped at 10 by the shader.
 */
function filterEffect(value: unknown, path: string): FilterEffect {
	const raw = object(value, path, ["type", "params"]);
	const type = oneOf<FilterEffectType>(raw.type, `${path}.type`, [
		"brightness",
		"contrast",
		"saturation",
		"hue",
		"blur",
		"sharpen",
		"vignette",
		"grain",
	]);
	const p = `${path}.params`;
	switch (type) {
		case "brightness": {
			const params = object(raw.params, p, ["value"]);
			return { type, params: { value: number(params.value, `${p}.value`, -1, 1) } };
		}
		case "contrast":
		case "saturation": {
			const params = object(raw.params, p, ["value"]);
			return { type, params: { value: number(params.value, `${p}.value`, 0, 2) } };
		}
		case "hue": {
			const params = object(raw.params, p, ["rotation"]);
			return { type, params: { rotation: number(params.rotation, `${p}.rotation`, -180, 180) } };
		}
		case "blur": {
			const params = object(raw.params, p, ["radius", "type", "angle"]);
			return {
				type,
				params: {
					radius: number(params.radius, `${p}.radius`, 0, 10),
					type: oneOf(params.type, `${p}.type`, ["gaussian", "box", "motion"] as const),
					...(params.angle === undefined ? {} : { angle: number(params.angle, `${p}.angle`, 0, 360) }),
				},
			};
		}
		case "sharpen": {
			const params = object(raw.params, p, ["amount", "radius", "threshold"]);
			return {
				type,
				params: {
					amount: number(params.amount, `${p}.amount`, 0, 2),
					radius: number(params.radius, `${p}.radius`, 0.1, 10),
					threshold: number(params.threshold, `${p}.threshold`, 0, 255),
				},
			};
		}
		case "vignette": {
			const params = object(raw.params, p, ["amount", "midpoint", "roundness", "feather"]);
			return {
				type,
				params: {
					amount: number(params.amount, `${p}.amount`, 0, 1),
					midpoint: number(params.midpoint, `${p}.midpoint`, 0, 1),
					roundness: number(params.roundness, `${p}.roundness`, 0, 1),
					feather: number(params.feather, `${p}.feather`, 0, 1),
				},
			};
		}
		case "grain": {
			const params = object(raw.params, p, ["amount", "size", "roughness", "colored"]);
			return {
				type,
				params: {
					amount: number(params.amount, `${p}.amount`, 0, 1),
					size: number(params.size, `${p}.size`, 0.5, 5),
					roughness: number(params.roughness, `${p}.roughness`, 0, 1),
					colored: boolean(params.colored, `${p}.colored`),
				},
			};
		}
	}
}

function filterLook(value: unknown, path: string, owner: string, seen: Set<string>): FilterPreset {
	const raw = object(value, path, ["id", "name", "category", "description", "effects"]);
	const effects = array(raw.effects, `${path}.effects`, 8, 1).map((e, i) => filterEffect(e, `${path}.effects[${i}]`));
	// A clip's effects are matched back to the look by type, so each appears once.
	const types = new Set(effects.map((e) => e.type));
	if (types.size !== effects.length) refuse(`${path}.effects lists an effect type twice.`);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		category: oneOf(
			raw.category,
			`${path}.category`,
			FILTER_CATEGORIES.map((c) => c.id),
		),
		description: optionalText(raw.description, `${path}.description`, 200) ?? "",
		effects,
	};
}

// ── motion presets ──────────────────────────────────────────────────────────

const MOTION_PROPERTIES: readonly AnimatableProperty[] = [
	"position",
	"position.x",
	"position.y",
	"scale",
	"scale.x",
	"scale.y",
	"rotation",
	"opacity",
];
const MOTION_EASINGS: readonly EasingFunction[] = [
	"linear",
	"ease",
	"ease-in",
	"ease-out",
	"ease-in-out",
	"ease-in-cubic",
	"ease-out-cubic",
	"ease-in-out-cubic",
	"ease-out-back",
	"ease-in-back",
];
/** Longest a motion preset may run, in seconds. */
const MOTION_MAX_SECONDS = 10;

/** What a keyframe value means depends on the property it drives. */
function motionValueRange(property: AnimatableProperty): [number, number] {
	if (property === "opacity") return [0, 1];
	if (property.startsWith("scale")) return [0, 10];
	if (property === "rotation") return [-3600, 3600];
	// Pixels from the clip's place; twice an 8K frame is further than any slide.
	return [-16000, 16000];
}

function motionPreset(value: unknown, path: string, owner: string, seen: Set<string>): MotionPreset {
	const raw = object(value, path, ["id", "name", "category", "description", "duration", "tracks", "tags"]);
	let last = 0;
	const tracks = array(raw.tracks, `${path}.tracks`, 8, 1).map((t, i): PresetPropertyTrack => {
		const tp = `${path}.tracks[${i}]`;
		const track = object(t, tp, ["property", "keyframes", "relative"]);
		const property = oneOf(track.property, `${tp}.property`, MOTION_PROPERTIES);
		const [min, max] = motionValueRange(property);
		const keyframes = array(track.keyframes, `${tp}.keyframes`, 32, 1).map((k, j): PresetKeyframe => {
			const kp = `${tp}.keyframes[${j}]`;
			const kf = object(k, kp, ["time", "value", "easing"]);
			const time = number(kf.time, `${kp}.time`, 0, MOTION_MAX_SECONDS);
			last = Math.max(last, time);
			return {
				time,
				value: number(kf.value, `${kp}.value`, min, max),
				...(kf.easing === undefined ? {} : { easing: oneOf(kf.easing, `${kp}.easing`, MOTION_EASINGS) }),
			};
		});
		return {
			property,
			keyframes,
			...(track.relative === undefined ? {} : { relative: boolean(track.relative, `${tp}.relative`) }),
		};
	});
	// The panel scales keyframe times by duration, so it is never zero and never
	// shorter than the last keyframe.
	const stated = raw.duration === undefined ? last : number(raw.duration, `${path}.duration`, 0.05, MOTION_MAX_SECONDS);
	const description = optionalText(raw.description, `${path}.description`, 200);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		category: oneOf<PresetCategory>(raw.category, `${path}.category`, ["entrance", "exit", "emphasis", "transition"]),
		...(description === undefined ? {} : { description }),
		duration: Math.max(0.05, stated, last),
		tracks,
		...(raw.tags === undefined ? {} : { tags: tags(raw.tags, `${path}.tags`) }),
	};
}

// ── particle presets ────────────────────────────────────────────────────────

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function color(value: unknown, path: string): string {
	if (typeof value !== "string" || !HEX_COLOR.test(value)) return refuse(`${path} must be a hex colour like #ff8800.`);
	return value;
}

/** An ordered pair (min ≤ max), each side clamped. */
function span(value: unknown, path: string, keys: readonly [string, string], min: number, max: number, ordered: boolean) {
	const raw = object(value, path, keys);
	const a = number(raw[keys[0]], `${path}.${keys[0]}`, min, max);
	const b = number(raw[keys[1]], `${path}.${keys[1]}`, min, max);
	return ordered && b < a ? [a, a] : [a, b];
}

/**
 * Any subset of the particle config; what is left out keeps the engine's
 * default. Ranges are the Inspector's sliders (ParticleEffectsSection.tsx)
 * widened to cover every built-in preset.
 */
function particleConfig(value: unknown, path: string): ParticleConfig {
	const raw = object(value, path, Object.keys(DEFAULT_PARTICLE_CONFIG));
	const d = DEFAULT_PARTICLE_CONFIG;
	const has = (key: keyof ParticleConfig) => raw[key] !== undefined;
	const n = (key: keyof ParticleConfig, min: number, max: number) =>
		has(key) ? number(raw[key], `${path}.${key}`, min, max) : (d[key] as number);

	let wind = { ...d.wind };
	if (has("wind")) {
		const w = object(raw.wind, `${path}.wind`, ["x", "y", "z"]);
		wind = {
			x: number(w.x, `${path}.wind.x`, -1000, 1000),
			y: number(w.y, `${path}.wind.y`, -1000, 1000),
			z: number(w.z, `${path}.wind.z`, -1000, 1000),
		};
	}
	const size = has("size") ? span(raw.size, `${path}.size`, ["min", "max"], 0.5, 100, true) : [d.size.min, d.size.max];
	const opacity = has("opacity")
		? span(raw.opacity, `${path}.opacity`, ["start", "end"], 0, 1, false)
		: [d.opacity.start, d.opacity.end];
	const lifetime = has("lifetime")
		? span(raw.lifetime, `${path}.lifetime`, ["min", "max"], 0.05, 30, true)
		: [d.lifetime.min, d.lifetime.max];

	return {
		particleCount: has("particleCount") ? integer(raw.particleCount, `${path}.particleCount`, 1, 500) : d.particleCount,
		speed: n("speed", 0, 1000),
		speedVariance: n("speedVariance", 0, 1000),
		gravity: n("gravity", -1000, 1000),
		wind,
		turbulence: n("turbulence", 0, 100),
		colors: has("colors")
			? array(raw.colors, `${path}.colors`, 16, 1).map((c, i) => color(c, `${path}.colors[${i}]`))
			: [...d.colors],
		size: { min: size[0], max: size[1] },
		opacity: { start: opacity[0], end: opacity[1] },
		lifetime: { min: lifetime[0], max: lifetime[1] },
		emissionRate: n("emissionRate", 1, 1000),
		emissionShape: has("emissionShape")
			? oneOf(raw.emissionShape, `${path}.emissionShape`, ["point", "line", "circle", "rectangle", "sphere"] as const)
			: d.emissionShape,
		emissionRadius: n("emissionRadius", 0, 2000),
		rotationSpeed: n("rotationSpeed", -50, 50),
		fadeIn: n("fadeIn", 0, 1),
		fadeOut: n("fadeOut", 0, 1),
		blendMode: has("blendMode")
			? oneOf(raw.blendMode, `${path}.blendMode`, ["normal", "add", "multiply", "screen"] as const)
			: d.blendMode,
	};
}

function particlePreset(value: unknown, path: string, owner: string, seen: Set<string>): ParticlePreset {
	const raw = object(value, path, ["id", "name", "type", "description", "config"]);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		type: oneOf(raw.type, `${path}.type`, PARTICLE_EFFECT_TYPES),
		description: optionalText(raw.description, `${path}.description`, 200) ?? "",
		config: particleConfig(raw.config ?? {}, `${path}.config`),
	};
}

// ── SVG animations ──────────────────────────────────────────────────────────

const EASING_NAMES = ["linear", "ease", "ease-in", "ease-out", "ease-in-out"];
const NUM = String.raw`\s*-?\d{1,2}(?:\.\d{1,4})?\s*`;
const CUBIC_BEZIER = new RegExp(`^cubic-bezier\\(${NUM},${NUM},${NUM},${NUM}\\)$`);

function easing(value: unknown, path: string): string {
	if (typeof value === "string" && (EASING_NAMES.includes(value) || CUBIC_BEZIER.test(value))) return value;
	return refuse(`${path} must be one of ${EASING_NAMES.join(", ")} or cubic-bezier(a, b, c, d).`);
}

function svgAnimation(value: unknown, path: string, owner: string, seen: Set<string>): PackSvgAnimation {
	const raw = object(value, path, ["id", "name", "description", "category", "type", "duration", "easing"]);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		description: optionalText(raw.description, `${path}.description`, 200) ?? "",
		category:
			raw.category === undefined ? "entrance" : oneOf(raw.category, `${path}.category`, ["entrance", "emphasis", "exit"] as const),
		// A pack names one of the animations the renderers draw; it cannot add one.
		type: oneOf(
			raw.type,
			`${path}.type`,
			SVG_ANIMATION_PRESETS.map((p) => p.id),
		),
		duration: number(raw.duration, `${path}.duration`, SVG_ANIMATION_DURATION_RANGE.min, SVG_ANIMATION_DURATION_RANGE.max),
		easing: easing(raw.easing, `${path}.easing`),
	};
}

// ── PiP layouts ─────────────────────────────────────────────────────────────

function pipPreset(value: unknown, path: string, owner: string, seen: Set<string>): PipPreset {
	const raw = object(value, path, ["id", "name", "kind", "position", "scale"]);
	const position = object(raw.position, `${path}.position`, ["x", "y"]);
	const scale = object(raw.scale, `${path}.scale`, ["x", "y"]);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		kind: oneOf(raw.kind, `${path}.kind`, ["corner", "split", "center"] as const),
		// Fractions of the canvas from its centre: ±0.5 is the edge, so ±1 is a
		// clip centred a half-canvas outside it — the furthest that still shows.
		position: {
			x: number(position.x, `${path}.position.x`, -1, 1),
			y: number(position.y, `${path}.position.y`, -1, 1),
		},
		scale: {
			x: number(scale.x, `${path}.scale.x`, 0.05, 2),
			y: number(scale.y, `${path}.scale.y`, 0.05, 2),
		},
	};
}

// ── export presets ──────────────────────────────────────────────────────────

function audioSettings(value: unknown, path: string): AudioExportSettings {
	const raw = object(value, path, ["format", "sampleRate", "bitDepth", "bitrate", "channels", "loudness"]);
	let loudness: AudioExportSettings["loudness"];
	if (raw.loudness !== undefined) {
		const l = object(raw.loudness, `${path}.loudness`, ["targetLufs", "ceilingDb"]);
		loudness = {
			targetLufs: number(l.targetLufs, `${path}.loudness.targetLufs`, -40, -5),
			ceilingDb: number(l.ceilingDb, `${path}.loudness.ceilingDb`, -12, 0),
		};
	}
	return {
		format: oneOf(raw.format, `${path}.format`, ["mp3", "wav", "aac", "flac", "ogg"] as const),
		sampleRate: oneOf(raw.sampleRate, `${path}.sampleRate`, [44100, 48000, 96000] as const),
		bitDepth: oneOf(raw.bitDepth, `${path}.bitDepth`, [16, 24, 32] as const),
		// kbps
		bitrate: integer(raw.bitrate, `${path}.bitrate`, 0, 10000),
		channels: oneOf(raw.channels, `${path}.channels`, [1, 2] as const),
		...(loudness ? { loudness } : {}),
	};
}

/** Width and height are whole and even, which every video codec here needs. */
const evenDimension = (value: unknown, path: string): number => Math.round(number(value, path, 16, 8192) / 2) * 2;

function videoSettings(value: unknown, path: string): VideoExportSettings {
	const raw = object(value, path, [
		"format",
		"codec",
		"proresProfile",
		"width",
		"height",
		"frameRate",
		"bitrate",
		"bitrateMode",
		"quality",
		"keyframeInterval",
		"audioSettings",
		"colorDepth",
		"pixelFormat",
	]);
	return {
		format: oneOf(raw.format, `${path}.format`, ["mp4", "webm", "mov"] as const),
		codec: oneOf(raw.codec, `${path}.codec`, ["h264", "h265", "vp8", "vp9", "av1", "prores"] as const),
		...(raw.proresProfile === undefined
			? {}
			: {
					proresProfile: oneOf(raw.proresProfile, `${path}.proresProfile`, [
						"proxy",
						"lt",
						"standard",
						"hq",
						"4444",
						"4444xq",
					] as const),
				}),
		width: evenDimension(raw.width, `${path}.width`),
		height: evenDimension(raw.height, `${path}.height`),
		frameRate: number(raw.frameRate, `${path}.frameRate`, 1, 120),
		// kbps
		bitrate: integer(raw.bitrate, `${path}.bitrate`, 100, 2_000_000),
		bitrateMode: oneOf(raw.bitrateMode, `${path}.bitrateMode`, ["cbr", "vbr"] as const),
		quality: integer(raw.quality, `${path}.quality`, 1, 100),
		keyframeInterval: integer(raw.keyframeInterval, `${path}.keyframeInterval`, 1, 600),
		audioSettings: audioSettings(raw.audioSettings, `${path}.audioSettings`),
		...(raw.colorDepth === undefined ? {} : { colorDepth: oneOf(raw.colorDepth, `${path}.colorDepth`, [8, 10, 12] as const) }),
		...(raw.pixelFormat === undefined
			? {}
			: { pixelFormat: oneOf(raw.pixelFormat, `${path}.pixelFormat`, ["yuv420", "yuv422", "yuv444", "rgb"] as const) }),
	};
}

function exportPreset(value: unknown, path: string, owner: string, seen: Set<string>): PlatformExportPreset {
	const raw = object(value, path, [
		"id",
		"name",
		"description",
		"platform",
		"category",
		"aspectRatio",
		"maxDuration",
		"maxFileSize",
		"recommended",
		"settings",
	]);
	const settingsPath = `${path}.settings`;
	const rawSettings = raw.settings as Json | null | undefined;
	// Video settings name a codec; audio-only settings do not. Still images and
	// image sequences are not presets a pack can add.
	const settings =
		rawSettings && typeof rawSettings === "object" && "codec" in rawSettings
			? videoSettings(rawSettings, settingsPath)
			: audioSettings(rawSettings, settingsPath);
	const aspectRatio = raw.aspectRatio === undefined ? undefined : text(raw.aspectRatio, `${path}.aspectRatio`, 12);
	if (aspectRatio !== undefined && !/^\d{1,4}(?:\.\d{1,3})?:\d{1,4}(?:\.\d{1,3})?$/.test(aspectRatio)) {
		refuse(`${path}.aspectRatio must look like 16:9.`);
	}
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		description: optionalText(raw.description, `${path}.description`, 200) ?? "",
		platform: text(raw.platform, `${path}.platform`, 40),
		category:
			raw.category === undefined
				? "custom"
				: oneOf(raw.category, `${path}.category`, ["social", "broadcast", "web", "archive", "custom"] as const),
		...(aspectRatio === undefined ? {} : { aspectRatio }),
		// seconds
		...(raw.maxDuration === undefined ? {} : { maxDuration: number(raw.maxDuration, `${path}.maxDuration`, 1, 86400) }),
		// bytes, as the built-in presets write it
		...(raw.maxFileSize === undefined ? {} : { maxFileSize: integer(raw.maxFileSize, `${path}.maxFileSize`, 1024, 1e12) }),
		...(raw.recommended === undefined ? {} : { recommended: boolean(raw.recommended, `${path}.recommended`) }),
		settings,
	};
}

// ── LUTs ────────────────────────────────────────────────────────────────────

function lut(value: unknown, path: string, owner: string, seen: Set<string>): LutPreset {
	const raw = object(value, path, ["id", "name", "format", "text"]);
	const format = oneOf(raw.format, `${path}.format`, ["cube", "3dl"] as const);
	if (typeof raw.text !== "string") return refuse(`${path}.text must be the LUT file's text.`);
	if (raw.text.length > PRESET_PACK_MAX_LUT_BYTES || utf8Bytes(raw.text) > PRESET_PACK_MAX_LUT_BYTES) {
		refuse(`${path}.text is larger than ${PRESET_PACK_MAX_LUT_BYTES / 1024} KB.`);
	}
	try {
		parseLutPreset({ format, text: raw.text });
	} catch (error) {
		refuse(`${path}.text is not a usable .${format} LUT: ${error instanceof Error ? error.message : "it could not be read"}`);
	}
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		format,
		text: raw.text,
	};
}

// ── stickers and sounds ─────────────────────────────────────────────────────

/** Raster only: an SVG can pull in fonts and foreign content, and taints a canvas in some browsers. */
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const AUDIO_DATA_URL = /^data:audio\/(?:mpeg|mp3|wav|x-wav|wave|ogg|mp4|aac|webm|flac);base64,[A-Za-z0-9+/]+={0,2}$/;

function dataUrl(value: unknown, path: string, pattern: RegExp, maxBytes: number, what: string): string {
	if (typeof value !== "string") return refuse(`${path} must be a data: URL.`);
	// Checked before the pattern runs, so a huge value costs nothing.
	if (value.length > maxBytes) refuse(`${path} is larger than ${Math.round(maxBytes / 1024)} KB.`);
	if (!value.startsWith("data:")) {
		refuse(`${path} must be an inline data: URL; a pack does not link to media on the network.`);
	}
	if (!pattern.test(value)) refuse(`${path} must be a base64 data: URL of ${what}.`);
	return value;
}

/** The sticker picker's own categories; a pack files a sticker under one of them. */
const STICKER_CATEGORIES = ["arrows", "badges", "banners", "callouts", "social", "custom"] as const;

function sticker(value: unknown, path: string, owner: string, seen: Set<string>): StickerItem {
	const raw = object(value, path, ["id", "name", "category", "imageUrl", "tags"]);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		category: raw.category === undefined ? "custom" : oneOf(raw.category, `${path}.category`, STICKER_CATEGORIES),
		imageUrl: dataUrl(raw.imageUrl, `${path}.imageUrl`, IMAGE_DATA_URL, PRESET_PACK_MAX_STICKER_BYTES, "a PNG, JPEG, WebP or GIF image"),
		...(raw.tags === undefined ? {} : { tags: tags(raw.tags, `${path}.tags`) }),
	};
}

const SOUND_CATEGORIES: readonly SoundCategory[] = ["music", "sfx", "ambient", "vocals", "foley"];
const SOUND_SUBCATEGORIES: readonly (MusicGenre | SFXCategory)[] = [
	"electronic",
	"cinematic",
	"pop",
	"rock",
	"hip-hop",
	"jazz",
	"classical",
	"ambient",
	"lofi",
	"corporate",
	"upbeat",
	"dramatic",
	"transitions",
	"whoosh",
	"impacts",
	"ui",
	"nature",
	"human",
	"mechanical",
	"musical",
	"cartoon",
	"horror",
	"sci-fi",
];
const MOODS: readonly MoodTag[] = [
	"happy",
	"sad",
	"energetic",
	"calm",
	"tense",
	"romantic",
	"inspiring",
	"mysterious",
	"playful",
	"dark",
	"bright",
	"nostalgic",
];

function sound(value: unknown, path: string, owner: string, seen: Set<string>): PackSound {
	const raw = object(value, path, [
		"id",
		"name",
		"category",
		"subcategory",
		"duration",
		"bpm",
		"key",
		"tags",
		"mood",
		"audioUrl",
		"license",
		"attribution",
	]);
	const key = optionalText(raw.key, `${path}.key`, 20);
	const attribution = optionalText(raw.attribution, `${path}.attribution`, 200);
	return {
		id: presetId(raw.id, `${path}.id`, owner, seen),
		name: text(raw.name, `${path}.name`, 60),
		category: oneOf(raw.category, `${path}.category`, SOUND_CATEGORIES),
		subcategory: oneOf(raw.subcategory, `${path}.subcategory`, SOUND_SUBCATEGORIES),
		duration: number(raw.duration, `${path}.duration`, 0, 600),
		...(raw.bpm === undefined ? {} : { bpm: number(raw.bpm, `${path}.bpm`, 20, 300) }),
		...(key === undefined ? {} : { key }),
		tags: raw.tags === undefined ? [] : tags(raw.tags, `${path}.tags`),
		...(raw.mood === undefined
			? {}
			: { mood: array(raw.mood, `${path}.mood`, MOODS.length).map((m, i) => oneOf(m, `${path}.mood[${i}]`, MOODS)) }),
		audioUrl: dataUrl(raw.audioUrl, `${path}.audioUrl`, AUDIO_DATA_URL, PRESET_PACK_MAX_SOUND_BYTES, "audio (MP3, WAV, OGG, AAC, WebM or FLAC)"),
		license: raw.license === undefined ? "custom" : oneOf(raw.license, `${path}.license`, ["royalty-free", "creative-commons", "custom"] as const),
		...(attribution === undefined ? {} : { attribution }),
	};
}

// ── the pack ────────────────────────────────────────────────────────────────

const TOP_LEVEL = ["packVersion", "id", "name", "author", "version", "description", ...PRESET_PACK_FAMILIES];

/**
 * Check a pack. `json` is the file's text, or the value it parses to. Never
 * throws: a pack that cannot be used comes back as `{ ok: false, error }` with
 * the path of the first thing wrong.
 */
export function parsePresetPack(json: unknown): ParsePresetPackResult {
	try {
		let value = json;
		if (typeof json === "string") {
			// Length is a lower bound on bytes, so the cheap check comes first.
			if (json.length > PRESET_PACK_MAX_BYTES || utf8Bytes(json) > PRESET_PACK_MAX_BYTES) {
				return { ok: false, error: "The pack is larger than 2 MB." };
			}
			try {
				value = JSON.parse(json);
			} catch {
				return { ok: false, error: "The pack is not valid JSON." };
			}
		}
		const raw = object(value, "pack", TOP_LEVEL);
		if (typeof json !== "string") {
			let size: number;
			try {
				size = utf8Bytes(JSON.stringify(raw));
			} catch {
				return { ok: false, error: "The pack is not plain JSON data." };
			}
			if (size > PRESET_PACK_MAX_BYTES) return { ok: false, error: "The pack is larger than 2 MB." };
		}
		if (raw.packVersion !== PRESET_PACK_VERSION) {
			refuse(`pack.packVersion must be ${PRESET_PACK_VERSION}; this editor reads no other version.`);
		}
		if (typeof raw.id !== "string" || raw.id.length > 60 || !PACK_ID.test(raw.id)) {
			refuse("pack.id must look like owner.name (lowercase a-z, 0-9 and -).");
		}
		const id = raw.id as string;
		const owner = id.slice(0, id.indexOf("."));
		const version = text(raw.version, "pack.version", 20);
		if (!VERSION.test(version)) refuse("pack.version must look like 1.0.0.");
		const description = optionalText(raw.description, "pack.description", 500);

		const family = <T>(
			key: PresetPackFamily,
			item: (value: unknown, path: string, owner: string, seen: Set<string>) => T,
		): T[] => {
			if (raw[key] === undefined) return [];
			const seen = new Set<string>();
			return array(raw[key], `pack.${key}`, PRESET_PACK_MAX_COUNT[key]).map((entry, i) =>
				item(entry, `pack.${key}[${i}]`, owner, seen),
			);
		};

		const pack: PresetPack = {
			packVersion: PRESET_PACK_VERSION,
			id,
			name: text(raw.name, "pack.name", 80),
			author: text(raw.author, "pack.author", 80),
			version,
			...(description === undefined ? {} : { description }),
			filterLooks: family("filterLooks", filterLook),
			motionPresets: family("motionPresets", motionPreset),
			particlePresets: family("particlePresets", particlePreset),
			svgAnimations: family("svgAnimations", svgAnimation),
			pipPresets: family("pipPresets", pipPreset),
			exportPresets: family("exportPresets", exportPreset),
			luts: family("luts", lut),
			stickers: family("stickers", sticker),
			sounds: family("sounds", sound),
		};
		if (PRESET_PACK_FAMILIES.every((key) => pack[key].length === 0)) refuse("The pack contains no presets.");
		return { ok: true, pack };
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, error: error.message };
		return { ok: false, error: "The pack could not be read." };
	}
}

// ── installing ──────────────────────────────────────────────────────────────

/** The catalogue entry a pack sound becomes. */
function soundItem(s: PackSound): SoundItem {
	const { audioUrl, ...rest } = s;
	return { ...rest, previewUrl: audioUrl, downloadUrl: audioUrl, isBuiltin: false };
}

function svgPreset(a: PackSvgAnimation): SVGAnimationPreset {
	return {
		id: a.id,
		name: a.name,
		description: a.description,
		category: a.category,
		type: a.type,
		defaultDuration: a.duration,
		defaultEasing: a.easing,
	};
}

interface InstalledPack {
	pack: PresetPack;
	undo: Array<() => void>;
}

const installed = new Map<string, InstalledPack>();
const packListeners = new Set<() => void>();
let installedCache: readonly PresetPack[] | null = [];

function packsChanged(): void {
	installedCache = null;
	for (const fn of [...packListeners]) fn();
}

export type InstallPresetPackResult =
	| { ok: true; pack: PresetPack; counts: Record<PresetPackFamily, number> }
	| { ok: false; error: string };

/**
 * Add a pack's presets to the registries. All or nothing: if one preset is
 * refused (its id is taken by another pack of the same owner, say) the ones
 * already added are taken out again. The pack is checked again here, so a
 * value that did not come from `parsePresetPack` is held to the same rules.
 *
 * This does not remember the pack across reloads; `installed-packs.ts` does.
 */
export function installPresetPack(candidate: PresetPack): InstallPresetPackResult {
	const parsed = parsePresetPack(candidate);
	if (!parsed.ok) return parsed;
	const pack = parsed.pack;
	if (installed.has(pack.id)) {
		return { ok: false, error: `The pack "${pack.id}" is already installed. Uninstall it first to replace it.` };
	}

	const undo: Array<() => void> = [];
	const add = <T extends { id: string }>(registry: PresetRegistry<T>, items: readonly T[]) => {
		for (const item of items) {
			registry.register(item);
			undo.push(() => registry.unregister(item.id));
		}
	};
	try {
		add(filterPresetRegistry, pack.filterLooks);
		add(motionPresetRegistry, pack.motionPresets);
		add(particlePresetRegistry, pack.particlePresets);
		add(svgAnimationPresetRegistry, pack.svgAnimations.map(svgPreset));
		add(pipPresetRegistry, pack.pipPresets);
		add(exportPresetRegistry, pack.exportPresets);
		add(lutPresetRegistry, pack.luts);
		add(stickerCatalogRegistry, pack.stickers);
		add(soundCatalogRegistry, pack.sounds.map(soundItem));
	} catch (error) {
		for (const fn of undo.reverse()) fn();
		return { ok: false, error: error instanceof Error ? error.message : "The pack could not be installed." };
	}
	installed.set(pack.id, { pack, undo });
	packsChanged();
	const counts = Object.fromEntries(PRESET_PACK_FAMILIES.map((key) => [key, pack[key].length])) as Record<PresetPackFamily, number>;
	return { ok: true, pack, counts };
}

/** Take a pack's presets out of the registries. False when it was not installed. */
export function uninstallPresetPack(id: string): boolean {
	const entry = installed.get(id);
	if (!entry) return false;
	for (const fn of [...entry.undo].reverse()) fn();
	installed.delete(id);
	packsChanged();
	return true;
}

/**
 * The owner of a pack: the part of its id before the dot. Every preset the
 * pack adds is `<owner>/<name>`.
 */
export function presetPackOwner(id: string): string {
	const dot = id.indexOf(".");
	return dot === -1 ? id : id.slice(0, dot);
}

/**
 * A plugin's own pack is installed under the owner `plugin-<plugin id, dots as
 * dashes>` (`pluginContributionOwner`, lib/desktop/plugin-manifest.ts). That
 * prefix is the plugins': a pack file a person opens may not use it
 * (installed-packs.ts refuses it), and a plugin's pack is never written to
 * this browser's saved list, because the plugin adds it again each time it is
 * switched on and takes it out when it is switched off.
 */
export const PLUGIN_PRESET_PACK_OWNER_PREFIX = "plugin-";

/** Whether the pack with this id came from a plugin, going by its owner. */
export function isPluginPresetPack(id: string): boolean {
	return presetPackOwner(id).startsWith(PLUGIN_PRESET_PACK_OWNER_PREFIX);
}

/**
 * The packs installed in this page, in install order: the ones a person added
 * and the ones plugins added (`isPluginPresetPack`). The same array until that
 * changes.
 */
export function listInstalledPresetPacks(): readonly PresetPack[] {
	if (!installedCache) installedCache = [...installed.values()].map((entry) => entry.pack);
	return installedCache;
}

export function getInstalledPresetPack(id: string): PresetPack | undefined {
	return installed.get(id)?.pack;
}

/** Called after a pack is installed or uninstalled. Returns the unsubscribe. */
export function onPresetPacksChanged(fn: () => void): () => void {
	packListeners.add(fn);
	return () => {
		packListeners.delete(fn);
	};
}
