/**
 * Compile a filled graphic kind into ordinary clips. Layout, sequencing and
 * sounds happen here; the per-clip keyframes come from `compileMotion` when
 * the clips land in the editor (each clip carries its `motion` spec and the
 * zone it was laid out in). Pure.
 */

import { SFX_LIBRARY, type SfxName } from "@/lib/ai-director/sfx";
import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { CAPTION_BAND_TOP, isPortraitRatio } from "./catalog";
import { fitFontSize, stackLineZone } from "./fit-text";
import { getGraphicKind, type GraphicKindDef, PARTICLE_PRESET } from "./graphics-catalog";
import {
	DEFAULT_LOOK,
	type FaceBox,
	freeSide,
	LEAD_IN_SEC,
	type Look,
	LOOK_VALUES,
	type LookPaints,
	lookStyle,
	type LookStyle,
	type LookValue,
	type MotionSpec,
	motionForLook,
	motionTiming,
	normalizeMotion,
	resolveRest,
	restZone,
} from "./motion";
import { soundsForMotion } from "./motion-sound";
import { asString, parseBulletLines, parseMediaUrls } from "./parse-slots";
import type { CompiledClip, CompiledScene, ComponentRatio, ZoneRect } from "./types";

export interface GraphicScene {
	kind: string;
	values: Record<string, string | string[]>;
	/** Seconds on screen; the kind's default when omitted. */
	durationSec?: number;
	/** Knob overrides on top of the Look and the kind's defaults. */
	motion?: Partial<MotionSpec>;
}

export interface GraphicCompileOpts {
	canvasWidth?: number;
	canvasHeight?: number;
	face?: FaceBox | null;
	/** Captions will be drawn: keep rests above the band. Default true. */
	captionBand?: boolean;
	look?: Look;
	brand?: BrandGuide | null;
	mergePrefix?: string;
	/** Project-level "Graphics sounds" toggle. */
	soundsEnabled?: boolean;
}

// A slide's graphics compile into the slide's own scene, and recipes.ts counts
// its clip ids with the same prefixes from its own counter: `tx_4` came out of
// both in one deck, so one edit held two clips with one id, laid on one track
// (compiledToEdit keys a text clip's track by its id). The `g` keeps them apart.
let seq = 0;
function nextId(prefix: string): string {
	seq += 1;
	return `g${prefix}_${seq.toString(36)}`;
}

function round(n: number, places = 3): number {
	const f = 10 ** places;
	return Math.round(n * f) / f;
}

interface Ctx {
	kind: GraphicKindDef;
	ratio: ComponentRatio;
	W: number;
	H: number;
	face: FaceBox | null;
	captionBand: boolean;
	look: Look;
	style: LookStyle;
	prefix: string;
	duration: number;
	values: Record<string, string | string[]>;
	spec: MotionSpec;
	soundsEnabled: boolean;
	clips: CompiledClip[];
}

function mergeKey(ctx: Ctx, slotKey: string): string {
	return `${ctx.prefix}${slotKey}`;
}

function option(ctx: Ctx, key: string): string {
	const def = ctx.kind.options?.find((o) => o.key === key);
	const raw = asString(ctx.values[key]).trim();
	if (def && (def.values as readonly string[]).includes(raw)) return raw;
	return def?.default ?? raw;
}

function rest(ctx: Ctx, spec: MotionSpec): ZoneRect {
	return resolveRest(spec.rest, ctx.ratio, ctx.face, { captionBand: ctx.captionBand, avoidFace: spec.avoidFace }).zone;
}

function sideZone(ctx: Ctx, w: number, h: number, y: number): ZoneRect {
	const side = ctx.face ? freeSide(ctx.face) : "left";
	const inset = isPortraitRatio(ctx.ratio) ? 0.1 : 0.05;
	return { x: side === "left" ? inset : 1 - inset - w, y, w, h, align: side === "left" ? "left" : "right" };
}

function bottomLimit(ctx: Ctx): number {
	return ctx.captionBand ? CAPTION_BAND_TOP : 0.94;
}

function fit(ctx: Ctx, text: string, zone: ZoneRect, maxLines = 2, maxPx?: number): number {
	return fitFontSize(text, zone, ctx.H, { maxLines, canvasWidth: ctx.W, ...(maxPx ? { maxPx } : {}) }).fontSize;
}

function base(ctx: Ctx, slotKey: string, kind: CompiledClip["kind"], zone: ZoneRect, start: number, duration: number, spec?: MotionSpec): CompiledClip {
	const trackHint: CompiledClip["trackHint"] =
		kind === "text" ? "text" : kind === "media" ? "image" : kind === "video" ? "video" : kind === "sound" ? "sfx" : "graphics";
	return {
		id: nextId(kind === "text" ? "tx" : kind === "media" || kind === "video" ? "md" : "gr"),
		trackHint,
		slotKey,
		mergeKey: mergeKey(ctx, slotKey),
		start: round(start),
		duration: round(Math.max(0.2, duration)),
		zone,
		kind,
		graphicKind: ctx.kind.slug,
		// A frame goes round a picture. Round a graphic's own words and plate it was a white box over them.
		...(spec ? { motion: kind === "media" || kind === "video" ? spec : { ...spec, frame: "none" } } : {}),
	};
}

function textClip(ctx: Ctx, slotKey: string, text: string, zone: ZoneRect, start: number, duration: number, spec: MotionSpec, opts?: { maxLines?: number; align?: ZoneRect["align"]; weight?: number; maxPx?: number; plate?: boolean }): CompiledClip {
	return {
		...base(ctx, slotKey, "text", zone, start, duration, spec),
		text,
		fontSize: fit(ctx, text, zone, opts?.maxLines ?? 2, opts?.maxPx),
		fontFamily: ctx.style.fontFamily,
		fontWeight: opts?.weight ?? ctx.style.fontWeight,
		textColor: ctx.style.textColor,
		textAlign: opts?.align ?? zone.align ?? "center",
		textShadow: ctx.spec.shadow,
		...(opts?.plate ? { plateColor: ctx.style.plateColor } : {}),
	};
}

function mediaClip(ctx: Ctx, slotKey: string, src: string, zone: ZoneRect, start: number, duration: number, spec: MotionSpec, extra?: Partial<CompiledClip>): CompiledClip {
	const video = /\.(mp4|webm|mov|m4v)(\?|$)/i.test(src);
	return {
		...base(ctx, slotKey, video ? "video" : "media", zone, start, duration, spec),
		src,
		mediaFit: "cover",
		...extra,
	};
}

function shapeClip(ctx: Ctx, slotKey: string, zone: ZoneRect, start: number, duration: number, spec: MotionSpec, shape: NonNullable<CompiledClip["shape"]>, extra?: Partial<CompiledClip>): CompiledClip {
	return { ...base(ctx, slotKey, "shape", zone, start, duration, spec), mergeKey: "", shape, ...extra };
}

function svgClip(ctx: Ctx, slotKey: string, svg: string, zone: ZoneRect, start: number, duration: number, spec: MotionSpec, extra?: Partial<CompiledClip>): CompiledClip {
	return { ...base(ctx, slotKey, "svg", zone, start, duration, spec), mergeKey: "", svg, ...extra };
}

/** One set of sounds for a motion clip, on the SFX track. */
function sounds(ctx: Ctx, spec: MotionSpec, start: number, duration: number): CompiledClip[] {
	if (!ctx.soundsEnabled || !spec.sound) return [];
	const timing = motionTiming(spec, duration, ctx.look);
	return soundsForMotion(spec, { kind: ctx.kind.slug, enterSec: timing.enter, exitAt: timing.holdTo, lookGainDb: ctx.style.sfxGainDb }).map((s) => ({
		id: nextId("sfx"),
		trackHint: "sfx" as const,
		slotKey: "SFX",
		mergeKey: "",
		start: round(start + s.at),
		duration: SFX_LIBRARY[s.sfx as SfxName]?.durationSec ?? 0.4,
		zone: { x: 0, y: 0, w: 0, h: 0 },
		kind: "sound" as const,
		graphicKind: ctx.kind.slug,
		sfx: s.sfx,
		gainDb: s.gainDb,
	}));
}

function spec(ctx: Ctx, over?: Partial<MotionSpec>): MotionSpec {
	return normalizeMotion(over, ctx.spec);
}

function mediaList(ctx: Ctx, key = "MEDIA"): string[] {
	const slot = ctx.kind.slots.find((s) => s.key === key);
	const urls = parseMediaUrls(ctx.values[key]);
	const min = slot?.minItems ?? 1;
	const max = slot?.maxItems ?? 1;
	const items = urls.slice(0, max);
	while (items.length < min) items.push("");
	return items;
}

function parseTarget(ctx: Ctx, key = "TARGET"): { follow?: "face" | "hand" | "custom"; zone: ZoneRect } {
	const raw = asString(ctx.values[key]).trim().toLowerCase();
	if (raw === "face" || raw === "hand") {
		const z = ctx.face ?? { x: 0.38, y: 0.2, w: 0.24, h: 0.36 };
		return { follow: raw, zone: { x: z.x, y: z.y, w: z.w, h: z.h } };
	}
	const nums = raw.split(/[,\s]+/).map(Number);
	if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
		const [x, y, w, h] = nums;
		return { follow: "custom", zone: { x: Math.max(0, x), y: Math.max(0, y), w: Math.min(1, w), h: Math.min(1, h) } };
	}
	return { zone: ctx.face ? { ...ctx.face } : { x: 0.35, y: 0.3, w: 0.3, h: 0.3 } };
}

/** A frame-sized half-black plate with the target cut out of it. */
function dimWithHoleSvg(W: number, H: number, zone: ZoneRect, shape: "rect" | "circle"): string {
	const x = round(zone.x * W);
	const y = round(zone.y * H);
	const w = round(zone.w * W);
	const h = round(zone.h * H);
	const rx = round(w / 2);
	const ry = round(h / 2);
	const hole =
		shape === "circle"
			? `M${x} ${round(y + ry)}a${rx} ${ry} 0 1 0 ${w} 0a${rx} ${ry} 0 1 0 ${-w} 0Z`
			: `M${x} ${y}h${w}v${h}h${-w}Z`;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path fill="#000" fill-opacity="0.5" fill-rule="evenodd" d="M0 0H${W}V${H}H0Z${hole}"/></svg>`;
}

/** What a drawing's own size is multiplied by to fill its zone on the canvas, and the size it has then. */
export function svgInZone(svg: string, zone: ZoneRect, W: number, H: number): { scale: number; width: number; height: number } {
	const box = svg.match(/viewBox\s*=\s*["']([^"']+)/i)?.[1].trim().split(/[\s,]+/).map(Number) ?? [];
	const attribute = (name: string) => Number(svg.match(new RegExp(`\\s${name}\\s*=\\s*["']([\\d.]+)`, "i"))?.[1]);
	const [w, h] = box.length === 4 && box[2] > 0 && box[3] > 0 ? [box[2], box[3]] : [attribute("width") || 100, attribute("height") || 100];
	const scale = Math.min((zone.w * W) / w, (zone.h * H) / h);
	return { scale, width: w * scale, height: h * scale };
}

function arrowSvg(color: string, direction: "right" | "down" | "left" | "up" = "right"): string {
	// One that points down or up has an upright box: turned in the wide one, both its ends were cut off.
	const upright = direction === "down" || direction === "up";
	const turn = { right: "rotate(0)", left: "rotate(180 50 20)", down: "translate(40 0) rotate(90)", up: "translate(0 100) rotate(-90)" }[direction];
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${upright ? "40 100" : "100 40"}"><g transform="${turn}"><path d="M4 20 H74" stroke="${color}" stroke-width="7" stroke-linecap="round" fill="none"/><path d="M62 6 L92 20 L62 34 Z" fill="${color}"/></g></svg>`;
}

/** An arrow bent as a clock's hand goes round, from its tail towards `dx`, `dy` in pixels. */
function curvedArrowSvg(color: string, dx: number, dy: number): string {
	// As drawn it goes from 10,80 to 94,26. Turned, all of it stays inside the box when it is a little smaller.
	const turn = round(((Math.atan2(dy, dx) - Math.atan2(26 - 80, 94 - 10)) * 180) / Math.PI);
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(50 50) rotate(${turn}) scale(0.92) translate(-52 -53)"><path d="M10 80 Q 20 20 80 24" stroke="${color}" stroke-width="7" stroke-linecap="round" fill="none"/><path d="M68 10 L94 26 L66 38 Z" fill="${color}"/></g></svg>`;
}

// ---------------------------------------------------------------------------
// Per-kind recipes
// ---------------------------------------------------------------------------

function single(ctx: Ctx, extra?: Partial<CompiledClip>): void {
	const src = mediaList(ctx)[0] ?? "";
	const s = spec(ctx);
	const zone = s.rest === "full" ? { x: 0, y: 0, w: 1, h: 1 } : rest(ctx, s);
	ctx.clips.push(mediaClip(ctx, "MEDIA", src, zone, 0, ctx.duration, s, extra));
	ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
}

const RECIPES: Record<string, (ctx: Ctx) => void> = {
	floating_clip: (ctx) => single(ctx),
	orbit_clip: (ctx) => single(ctx),
	phone_frame: (ctx) => single(ctx),
	laptop_frame: (ctx) => single(ctx),
	circle_bubble: (ctx) => single(ctx),
	broll_push: (ctx) => single(ctx, { kenBurns: true, muted: true }),
	tracked_clip: (ctx) => {
		const target = parseTarget(ctx);
		const s = spec(ctx, { follow: target.follow ?? "face" });
		const src = mediaList(ctx)[0] ?? "";
		const zone = rest(ctx, s);
		ctx.clips.push(mediaClip(ctx, "MEDIA", src, zone, 0, ctx.duration, s));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	zoom_still: (ctx) => {
		const focus = option(ctx, "FOCUS");
		const fx = focus === "tl" || focus === "bl" ? 0.3 : focus === "tr" || focus === "br" ? 0.7 : 0.5;
		const fy = focus === "tl" || focus === "tr" ? 0.3 : focus === "bl" || focus === "br" ? 0.7 : 0.5;
		single(ctx, { zoomTo: { x: fx, y: fy, scale: 1.25 } });
	},
	media_swap: (ctx) => {
		const items = mediaList(ctx);
		const mode = option(ctx, "mode");
		const per = round(ctx.duration / items.length);
		const zone = rest(ctx, ctx.spec);
		items.forEach((src, i) => {
			const last = i === items.length - 1;
			const s =
				mode === "stack"
					? spec(ctx, { enter: "drop", exit: last ? "fade" : "none", idle: "none" })
					: mode === "carousel"
						? spec(ctx, { enter: "fly-right", exit: "fly-back", idle: "none" })
						: spec(ctx, { enter: "fly-left", exit: "fly-back", idle: "none" });
			const start = i * per;
			const duration = mode === "stack" ? ctx.duration - start : per;
			const z = mode === "stack" ? { ...zone, x: zone.x + i * 0.015, y: zone.y + i * 0.015 } : zone;
			ctx.clips.push({
				...mediaClip(ctx, `MEDIA_${i + 1}`, src, z, start, duration, s),
				...(mode === "stack" ? {} : { shareTrack: `${ctx.prefix}MEDIA` }),
			});
			ctx.clips.push(...sounds(ctx, s, start, duration));
		});
	},
	split_vs: (ctx) => {
		const left = parseMediaUrls(ctx.values.MEDIA_LEFT)[0] ?? "";
		const right = parseMediaUrls(ctx.values.MEDIA_RIGHT)[0] ?? "";
		const label = asString(ctx.values.LABEL).trim() || "VS";
		const bottom = bottomLimit(ctx);
		const portrait = isPortraitRatio(ctx.ratio);
		const lz: ZoneRect = portrait ? { x: 0, y: 0, w: 1, h: bottom / 2 } : { x: 0, y: 0, w: 0.5, h: bottom };
		const rz: ZoneRect = portrait ? { x: 0, y: bottom / 2, w: 1, h: bottom / 2 } : { x: 0.5, y: 0, w: 0.5, h: bottom };
		const ls = spec(ctx, { enter: portrait ? "fly-top" : "fly-left", rest: "full", frame: "none", idle: "none", exit: "fade" });
		const rs = spec(ctx, { enter: portrait ? "fly-bottom" : "fly-right", rest: "full", frame: "none", idle: "none", exit: "fade", sound: false });
		ctx.clips.push(mediaClip(ctx, "MEDIA_LEFT", left, lz, 0, ctx.duration, ls));
		ctx.clips.push(mediaClip(ctx, "MEDIA_RIGHT", right, rz, 0, ctx.duration, rs));
		const badge: ZoneRect = { x: 0.5 - 0.07, y: bottom / 2 - 0.07 * (ctx.W / ctx.H), w: 0.14, h: 0.14 * (ctx.W / ctx.H), align: "center" };
		const bs = spec(ctx, { enter: "pop", rest: "center", idle: "none", exit: "shrink", sound: false });
		ctx.clips.push(shapeClip(ctx, "LABEL_PLATE", badge, 0.4, ctx.duration - 0.4, bs, { type: "circle", fill: ctx.style.accentColor }));
		ctx.clips.push(textClip(ctx, "LABEL", label, badge, 0.4, ctx.duration - 0.4, bs, { maxLines: 1, weight: 900 }));
		ctx.clips.push(...sounds(ctx, ls, 0, ctx.duration));
	},
	stack_3d: (ctx) => {
		const items = mediaList(ctx);
		const zone = rest(ctx, ctx.spec);
		const perBeat = round(ctx.duration / items.length);
		items.forEach((src, i) => {
			const start = i * 0.15;
			const s = spec(ctx, { enter: "fly-bottom", idle: "none", exit: "fade", emphasis: "flip3d", sound: i === 0 });
			const z = { ...zone, x: zone.x - i * 0.02, y: zone.y + i * 0.02, w: zone.w * 0.85, h: zone.h * 0.85 };
			ctx.clips.push(mediaClip(ctx, `MEDIA_${i + 1}`, src, z, start, ctx.duration - start, s, { rotate3d: { x: 0, y: -18, z: 0 } }));
			ctx.clips.push(...sounds(ctx, s, start + i * perBeat, perBeat));
		});
	},
	grid_wall: (ctx) => {
		const items = mediaList(ctx);
		const cols = Math.ceil(Math.sqrt(items.length));
		const rows = Math.ceil(items.length / cols);
		const bottom = bottomLimit(ctx);
		const gap = 0.02;
		const w = (1 - gap * (cols + 1)) / cols;
		const h = (bottom - gap * (rows + 1)) / rows;
		items.forEach((src, i) => {
			const c = i % cols;
			const r = Math.floor(i / cols);
			const z: ZoneRect = { x: gap + c * (w + gap), y: gap + r * (h + gap), w, h };
			const start = i * 0.2;
			const s = spec(ctx, { enter: "drop", idle: "none", exit: "fade", sound: i === 0 });
			ctx.clips.push(mediaClip(ctx, `MEDIA_${i + 1}`, src, z, start, ctx.duration - start, s));
			ctx.clips.push(...sounds(ctx, s, start, ctx.duration - start));
		});
	},
	before_after: (ctx) => {
		const left = parseMediaUrls(ctx.values.MEDIA_LEFT)[0] ?? "";
		const right = parseMediaUrls(ctx.values.MEDIA_RIGHT)[0] ?? "";
		const full: ZoneRect = { x: 0, y: 0, w: 1, h: 1 };
		const s = spec(ctx, { enter: "none", exit: "none", idle: "none", frame: "none", shadow: false });
		ctx.clips.push(mediaClip(ctx, "MEDIA_LEFT", left, full, 0, ctx.duration, s));
		ctx.clips.push(mediaClip(ctx, "MEDIA_RIGHT", right, full, 0, ctx.duration, spec(ctx, { ...s, sound: false }), { wipeReveal: "lr" }));
		ctx.clips.push(...sounds(ctx, spec(ctx, { enter: "fly-right", exit: "none" }), 0, ctx.duration));
	},

	// ---- Diagrams ----
	converge: (ctx) => {
		const items = mediaList(ctx);
		const labels = parseBulletLines(ctx.values.LABELS);
		const target = asString(ctx.values.TARGET).trim();
		const portrait = isPortraitRatio(ctx.ratio);
		const bottom = bottomLimit(ctx);
		const size = portrait ? 0.26 : 0.22;
		const boxH = size * (ctx.W / ctx.H);
		const cy = bottom * 0.45;
		const merge = round(ctx.duration * 0.55);
		const slots: Array<{ zone: ZoneRect; enter: MotionSpec["enter"] }> = [
			{ zone: { x: 0.12, y: cy - boxH / 2, w: size, h: boxH }, enter: "fly-left" },
			{ zone: { x: 0.88 - size, y: cy - boxH / 2, w: size, h: boxH }, enter: "fly-right" },
			{ zone: { x: 0.5 - size / 2, y: 0.06, w: size, h: boxH }, enter: "fly-top" },
		];
		items.forEach((src, i) => {
			const slot = slots[i] ?? slots[0];
			const s = spec(ctx, { enter: slot.enter, exit: "shrink", idle: "none", frame: "circle", sound: i === 0 });
			const c = mediaClip(ctx, `MEDIA_${i + 1}`, src, slot.zone, 0, merge + 0.3, s, {
				pathPoints: [
					{ x: slot.zone.x + slot.zone.w / 2, y: slot.zone.y + slot.zone.h / 2, t: merge - 0.6 },
					{ x: 0.5, y: cy, t: merge },
				],
			});
			ctx.clips.push(c);
			if (labels[i]) {
				const lz: ZoneRect = { x: slot.zone.x - 0.04, y: slot.zone.y + slot.zone.h + 0.01, w: slot.zone.w + 0.08, h: 0.07, align: "center" };
				ctx.clips.push(textClip(ctx, `LABEL_${i + 1}`, labels[i], lz, 0.2, merge - 0.4, spec(ctx, { enter: "pop", exit: "fade", idle: "none", frame: "none", sound: false }), { maxLines: 1 }));
			}
			ctx.clips.push(...sounds(ctx, s, 0, merge + 0.3));
		});
		const tz: ZoneRect = { x: 0.5 - size * 0.7, y: cy - boxH * 0.7, w: size * 1.4, h: boxH * 1.4, align: "center" };
		const ts = spec(ctx, { enter: "pop", exit: "fade", idle: "breathe", frame: /^https?:|^data:|\//.test(target) ? "circle" : "none" });
		if (/^https?:|^data:|\//.test(target)) {
			ctx.clips.push(mediaClip(ctx, "TARGET", target, tz, merge, ctx.duration - merge, ts));
		} else {
			ctx.clips.push(textClip(ctx, "TARGET", target || "=", tz, merge, ctx.duration - merge, ts, { maxLines: 2, plate: true }));
		}
		ctx.clips.push(...sounds(ctx, ts, merge, ctx.duration - merge));
	},
	cycle: (ctx) => {
		const items = parseBulletLines(ctx.values.ITEMS);
		const media = parseMediaUrls(ctx.values.MEDIA);
		const n = Math.max(2, Math.min(5, Math.max(items.length, media.length)));
		const portrait = isPortraitRatio(ctx.ratio);
		const bottom = bottomLimit(ctx);
		const cx = 0.5;
		const cy = bottom / 2;
		const size = portrait ? 0.2 : 0.16;
		const boxH = size * (ctx.W / ctx.H);
		// An ellipse that keeps every node (and the arrows beside them) on the
		// canvas and above the caption band in every ratio.
		const rx = Math.min(portrait ? 0.3 : 0.3, 0.5 - size / 2 - 0.04);
		const ry = Math.min(rx * (ctx.W / ctx.H) * (portrait ? 0.75 : 1), bottom / 2 - boxH / 2 - 0.06);
		const positions = Array.from({ length: n }, (_, i) => {
			const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
			return { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry };
		});
		positions.forEach((p, i) => {
			const z: ZoneRect = { x: p.x - size / 2, y: p.y - boxH / 2, w: size, h: boxH, align: "center" };
			const s = spec(ctx, { enter: "pop", exit: "fade", idle: "none", frame: "circle", sound: i === 0 });
			const start = i * 0.2;
			if (media[i]) ctx.clips.push(mediaClip(ctx, `MEDIA_${i + 1}`, media[i], z, start, ctx.duration - start, s));
			else ctx.clips.push(shapeClip(ctx, `NODE_${i + 1}`, z, start, ctx.duration - start, s, { type: "circle", fill: ctx.style.plateColor, stroke: ctx.style.accentColor, strokeWidth: 6 }));
			const label = items[i] ?? "";
			if (label) {
				const lz: ZoneRect = media[i] ? { x: z.x - 0.05, y: z.y + z.h + 0.005, w: z.w + 0.1, h: 0.06, align: "center" } : { ...z, align: "center" };
				ctx.clips.push(textClip(ctx, `ITEMS_${i + 1}`, label, lz, start + 0.1, ctx.duration - start - 0.1, spec(ctx, { enter: "pop", exit: "fade", idle: "none", frame: "none", sound: false }), { maxLines: 2 }));
			}
			ctx.clips.push(...sounds(ctx, s, start, ctx.duration - start));
			// Arrow to the next node, at the midpoint, turned toward it.
			const q = positions[(i + 1) % n];
			const mx = (p.x + q.x) / 2;
			const my = (p.y + q.y) / 2;
			const [dx, dy] = [(q.x - p.x) * ctx.W, (q.y - p.y) * ctx.H];
			// No larger than the room between the two, or its head is under the next one.
			const aw = Math.max(0.04, Math.min(0.1, Math.hypot(dx, dy) / ctx.W - size));
			const ah = aw * (ctx.W / ctx.H);
			const az: ZoneRect = { x: mx - aw / 2, y: my - ah / 2, w: aw, h: ah };
			ctx.clips.push(svgClip(ctx, `ARROW_${i + 1}`, curvedArrowSvg(ctx.style.accentColor, dx, dy), az, start + 0.3, ctx.duration - start - 0.3, spec(ctx, { enter: "none", exit: "fade", idle: "none", frame: "none", shadow: false, sound: false })));
		});
		// One item travels the loop once over the graphic.
		const lap = positions.map((p, i) => ({ x: p.x, y: p.y, t: round((i / n) * (ctx.duration - 1)) }));
		lap.push({ x: positions[0].x, y: positions[0].y, t: round(ctx.duration - 1) });
		const tz: ZoneRect = { x: positions[0].x - size * 0.25, y: positions[0].y - boxH * 0.25, w: size * 0.5, h: boxH * 0.5 };
		const ts = spec(ctx, { enter: "none", exit: "fade", idle: "none", frame: "circle", sound: false });
		if (media[0]) ctx.clips.push(mediaClip(ctx, "TRAVELER", media[0], tz, 0.6, ctx.duration - 0.6, ts, { pathPoints: lap }));
		else ctx.clips.push(shapeClip(ctx, "TRAVELER", tz, 0.6, ctx.duration - 0.6, ts, { type: "circle", fill: ctx.style.accentColor }, { pathPoints: lap }));
	},
	flow: (ctx) => {
		const items = parseBulletLines(ctx.values.ITEMS);
		const media = parseMediaUrls(ctx.values.MEDIA);
		const n = Math.max(2, Math.min(5, Math.max(items.length, media.length)));
		const dir = option(ctx, "direction") === "tb" || isPortraitRatio(ctx.ratio) ? "tb" : "lr";
		const bottom = bottomLimit(ctx);
		// Downwards on a wide or square video the height is what is short: it is shared out first, a
		// picture's words go beside it, and words alone get a wide plate.
		const low = dir === "tb" && !isPortraitRatio(ctx.ratio);
		const share = Math.min(0.2, (bottom - 0.12 - (n - 1) * 0.08) / n);
		const size = dir === "lr" ? Math.min(0.16, 0.8 / n - 0.03) : low ? share * (ctx.H / ctx.W) : Math.min(0.24, (bottom - 0.1) / n - 0.04);
		const boxH = size * (ctx.W / ctx.H);
		const step = round(((ctx.duration - 1) / n) * 0.9);
		for (let i = 0; i < n; i++) {
			const u = n === 1 ? 0.5 : i / (n - 1);
			const p = dir === "lr" ? { x: 0.1 + size / 2 + u * (0.8 - size), y: bottom * 0.45 } : { x: 0.5, y: 0.06 + boxH / 2 + u * (bottom - 0.12 - boxH) };
			const w = low && !media[i] ? 0.3 : size;
			const z: ZoneRect = { x: p.x - w / 2, y: p.y - boxH / 2, w, h: boxH, align: "center" };
			const start = i * step;
			const s = spec(ctx, { enter: dir === "lr" ? "fly-left" : "fly-top", exit: "fade", idle: "none", frame: "rounded", sound: true });
			if (media[i]) ctx.clips.push(mediaClip(ctx, `MEDIA_${i + 1}`, media[i], z, start, ctx.duration - start, s));
			else ctx.clips.push(shapeClip(ctx, `NODE_${i + 1}`, z, start, ctx.duration - start, s, { type: "rectangle", fill: ctx.style.plateColor, stroke: ctx.style.accentColor, strokeWidth: 6, cornerRadius: 24 }));
			const label = items[i] ?? "";
			if (label) {
				const under: ZoneRect = { x: z.x - 0.04, y: z.y + z.h + 0.005, w: z.w + 0.08, h: 0.06, align: "center" };
				const beside: ZoneRect = { x: z.x + z.w + 0.015, y: z.y, w: 0.3, h: z.h, align: "left" };
				const lz: ZoneRect = !media[i] ? { ...z } : low ? beside : under;
				ctx.clips.push(textClip(ctx, `ITEMS_${i + 1}`, label, lz, start + 0.15, ctx.duration - start - 0.15, spec(ctx, { enter: "fade", exit: "fade", idle: "none", frame: "none", sound: false }), { maxLines: 2 }));
			}
			ctx.clips.push(...sounds(ctx, s, start, ctx.duration - start));
			if (i < n - 1) {
				const q = dir === "lr" ? { x: p.x + (0.8 - size) / (n - 1), y: p.y } : { x: p.x, y: p.y + (bottom - 0.12 - boxH) / (n - 1) };
				const mx = (p.x + q.x) / 2;
				const my = (p.y + q.y) / 2;
				const aw = 0.07;
				let az: ZoneRect = { x: mx - aw / 2, y: my - (aw * (ctx.W / ctx.H)) / 2, w: aw, h: aw * (ctx.W / ctx.H) };
				if (dir === "tb") {
					// In the room between the two, below the words under a picture.
					const top = p.y + boxH / 2 + (media[i] && label && !low ? 0.065 : 0);
					const next = q.y - boxH / 2;
					const ah = Math.max(0.03, Math.min(0.09, (next - top) * 0.75));
					const w = ah * 0.4 * (ctx.H / ctx.W);
					az = { x: mx - w / 2, y: Math.min((top + next - ah) / 2, next - ah), w, h: ah };
				}
				ctx.clips.push(svgClip(ctx, `ARROW_${i + 1}`, arrowSvg(ctx.style.accentColor, dir === "lr" ? "right" : "down"), az, start + step * 0.5, ctx.duration - start - step * 0.5, spec(ctx, { enter: "fade", exit: "fade", idle: "none", frame: "none", shadow: false, sound: false })));
			}
		}
	},

	// ---- Text and shapes ----
	keyword_pop: (ctx) => {
		const word = asString(ctx.values.TEXT).trim() || "Keyword";
		const s = spec(ctx);
		const zone = rest(ctx, s);
		ctx.clips.push(textClip(ctx, "TEXT", word, zone, 0, ctx.duration, s, { maxLines: 1, weight: 900, plate: true }));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	callout_box: (ctx) => {
		const body = asString(ctx.values.TEXT).trim() || "Note";
		const label = asString(ctx.values.LABEL).trim();
		const s = spec(ctx, { rest: ctx.face && freeSide(ctx.face) === "right" ? "right" : "left", enter: ctx.face && freeSide(ctx.face) === "right" ? "fly-right" : "fly-left" });
		const portrait = isPortraitRatio(ctx.ratio);
		const zone = portrait ? { ...rest(ctx, spec(ctx, { rest: "top" })), h: 0.16 } : { ...rest(ctx, s), h: 0.26 };
		const plate = shapeClip(ctx, "PLATE", zone, 0, ctx.duration, s, { type: "rectangle", fill: ctx.style.plateColor, stroke: ctx.style.accentColor, strokeWidth: 4, cornerRadius: 28 });
		ctx.clips.push(plate);
		const inner: ZoneRect = { x: zone.x + 0.02, y: zone.y + (label ? 0.06 : 0.02), w: zone.w - 0.04, h: zone.h - (label ? 0.08 : 0.04), align: "left" };
		ctx.clips.push(textClip(ctx, "TEXT", body, inner, 0.05, ctx.duration - 0.05, spec(ctx, { ...s, sound: false }), { maxLines: 3, align: "left" }));
		if (label) {
			const lz: ZoneRect = { x: zone.x + 0.02, y: zone.y + 0.015, w: zone.w - 0.04, h: 0.04, align: "left" };
			ctx.clips.push(textClip(ctx, "LABEL", label.toUpperCase(), lz, 0.05, ctx.duration - 0.05, spec(ctx, { ...s, sound: false }), { maxLines: 1, align: "left", weight: 600 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	lower_third: (ctx) => {
		const name = asString(ctx.values.NAME).trim() || "Name";
		const role = asString(ctx.values.ROLE).trim();
		const bottom = bottomLimit(ctx);
		const portrait = isPortraitRatio(ctx.ratio);
		const zone: ZoneRect = portrait ? { x: 0.1, y: bottom - 0.14, w: 0.8, h: 0.12, align: "left" } : { x: 0.05, y: bottom - 0.16, w: 0.46, h: 0.14, align: "left" };
		const s = spec(ctx);
		ctx.clips.push(shapeClip(ctx, "PLATE", zone, 0, ctx.duration, s, { type: "rectangle", fill: ctx.style.plateColor, cornerRadius: 12 }));
		const bar: ZoneRect = { x: zone.x, y: zone.y, w: 0.01, h: zone.h };
		ctx.clips.push(shapeClip(ctx, "BAR", bar, 0, ctx.duration, spec(ctx, { ...s, sound: false }), { type: "rectangle", fill: ctx.style.accentColor }));
		const nz: ZoneRect = { x: zone.x + 0.025, y: zone.y + 0.01, w: zone.w - 0.04, h: role ? zone.h * 0.55 : zone.h - 0.02, align: "left" };
		ctx.clips.push(textClip(ctx, "NAME", name, nz, 0.1, ctx.duration - 0.1, spec(ctx, { ...s, sound: false }), { maxLines: 1, align: "left", weight: 800 }));
		if (role) {
			const rz: ZoneRect = { x: zone.x + 0.025, y: zone.y + zone.h * 0.58, w: zone.w - 0.04, h: zone.h * 0.38, align: "left" };
			ctx.clips.push(textClip(ctx, "ROLE", role, rz, 0.2, ctx.duration - 0.2, spec(ctx, { ...s, sound: false }), { maxLines: 1, align: "left", weight: 500 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	number_counter: (ctx) => {
		const stat = asString(ctx.values.STAT).trim() || "100";
		const label = asString(ctx.values.LABEL).trim();
		const s = spec(ctx);
		const zone = rest(ctx, s);
		const statZone: ZoneRect = { ...zone, h: label ? zone.h * 0.62 : zone.h, align: "center" };
		const m = stat.match(/-?\d[\d,]*(\.\d+)?/);
		const steps = 8;
		const countSec = 0.8;
		if (m) {
			const raw = m[0];
			const n = Number(raw.replace(/,/g, ""));
			const decimals = (raw.split(".")[1] ?? "").length;
			const useCommas = raw.includes(",");
			const fmt = (v: number) => {
				const fixed = v.toFixed(decimals);
				if (!useCommas) return fixed;
				const [i, d] = fixed.split(".");
				return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d ? `.${d}` : "");
			};
			const fontSize = fit(ctx, stat, statZone, 1);
			for (let i = 0; i <= steps; i++) {
				const u = i / steps;
				const eased = 1 - (1 - u) ** 3;
				const value = i === steps ? stat : stat.replace(raw, fmt(n * eased));
				const start = round(countSec * (i / steps));
				const duration = i === steps ? ctx.duration - start : round(countSec / steps);
				const clipSpec = i === 0 ? spec(ctx, { ...s, exit: "none" }) : i === steps ? spec(ctx, { ...s, enter: "none", sound: false }) : spec(ctx, { ...s, enter: "none", exit: "none", sound: false });
				ctx.clips.push({ ...textClip(ctx, "STAT", value, statZone, start, duration, clipSpec, { maxLines: 1, weight: 900 }), fontSize, shareTrack: `${ctx.prefix}STAT`, mergeKey: i === steps ? mergeKey(ctx, "STAT") : "" });
			}
		} else {
			ctx.clips.push(textClip(ctx, "STAT", stat, statZone, 0, ctx.duration, s, { maxLines: 1, weight: 900 }));
		}
		if (label) {
			const lz: ZoneRect = { x: zone.x, y: zone.y + zone.h * 0.66, w: zone.w, h: zone.h * 0.3, align: "center" };
			ctx.clips.push(textClip(ctx, "LABEL", label, lz, 0.2, ctx.duration - 0.2, spec(ctx, { ...s, enter: "fade", sound: false }), { maxLines: 2, weight: 600 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	step_list: (ctx) => {
		const items = parseBulletLines(ctx.values.ITEMS).slice(0, 5);
		const lines = items.length >= 2 ? items : [...items, ...["Step one", "Step two"].slice(items.length)];
		const portrait = isPortraitRatio(ctx.ratio);
		const zone = portrait ? { x: 0.1, y: 0.1, w: 0.8, h: Math.min(0.36, 0.08 * lines.length), align: "left" as const } : sideZone(ctx, 0.42, Math.min(0.6, 0.11 * lines.length), 0.16);
		const step = round(Math.max(0.6, ((ctx.duration - 1) / lines.length) * 0.8));
		const enter: MotionSpec["enter"] = zone.align === "right" ? "fly-right" : "fly-left";
		lines.forEach((line, i) => {
			const lz = stackLineZone(zone, i, lines.length);
			const start = round(i * step);
			const s = spec(ctx, { enter, exit: "fade", idle: "none", frame: "none" });
			ctx.clips.push(textClip(ctx, `ITEMS_LINE_${i + 1}`, line, lz, start, ctx.duration - start, s, { maxLines: 2, align: zone.align, plate: true }));
			ctx.clips.push(...sounds(ctx, s, start, ctx.duration - start));
		});
	},
	chapter_card: (ctx) => {
		const title = asString(ctx.values.TITLE).trim() || "Chapter";
		const number = asString(ctx.values.NUMBER).trim();
		const full: ZoneRect = { x: 0, y: 0, w: 1, h: 1 };
		const plateSpec = spec(ctx, { enter: "none", exit: "fade", idle: "none", frame: "none", shadow: false, sound: false });
		ctx.clips.push(shapeClip(ctx, "PLATE", full, 0, ctx.duration, plateSpec, { type: "rectangle", fill: "#000000" }, { opacity: 0.88 }));
		const s = spec(ctx, { enter: "pop", exit: "fade", idle: "none", frame: "none" });
		const tz: ZoneRect = { x: 0.1, y: 0.38, w: 0.8, h: 0.2, align: "center" };
		ctx.clips.push(textClip(ctx, "TITLE", title, tz, 0.1, ctx.duration - 0.1, spec(ctx, { ...s, sound: false }), { maxLines: 2, weight: 900 }));
		if (number) {
			ctx.clips.push(textClip(ctx, "NUMBER", number, { x: 0.3, y: 0.28, w: 0.4, h: 0.08, align: "center" }, 0, ctx.duration, spec(ctx, { ...s, sound: false }), { maxLines: 1, weight: 500 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	quote_card: (ctx) => {
		const quote = asString(ctx.values.QUOTE).trim() || "Quote";
		const who = asString(ctx.values.ATTRIBUTION).trim();
		const bottom = bottomLimit(ctx);
		const zone: ZoneRect = { x: 0.08, y: 0.34, w: 0.84, h: bottom - 0.36, align: "center" };
		const s = spec(ctx, { enter: "fly-bottom", exit: "fade", idle: "none" });
		ctx.clips.push(shapeClip(ctx, "PLATE", zone, 0, ctx.duration, s, { type: "rectangle", fill: ctx.style.plateColor, cornerRadius: 32 }, { opacity: 0.92 }));
		const qz: ZoneRect = { x: zone.x + 0.04, y: zone.y + 0.04, w: zone.w - 0.08, h: zone.h * (who ? 0.62 : 0.85), align: "center" };
		ctx.clips.push(textClip(ctx, "QUOTE", `“${quote}”`, qz, 0.1, ctx.duration - 0.1, spec(ctx, { ...s, sound: false }), { maxLines: 4, weight: 600 }));
		if (who) {
			const az: ZoneRect = { x: zone.x + 0.04, y: zone.y + zone.h * 0.7, w: zone.w - 0.08, h: zone.h * 0.22, align: "center" };
			ctx.clips.push(textClip(ctx, "ATTRIBUTION", `— ${who}`, az, 0.8, ctx.duration - 0.8, spec(ctx, { ...s, enter: "fade", sound: false }), { maxLines: 1, weight: 500 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	arrow_pointer: (ctx) => {
		const target = parseTarget(ctx);
		const tcx = target.zone.x + target.zone.w / 2;
		const fromLeft = tcx >= 0.5;
		const aw = 0.12;
		const ah = aw * (ctx.W / ctx.H) * 0.4;
		const ax = fromLeft ? target.zone.x - aw - 0.01 : target.zone.x + target.zone.w + 0.01;
		const ay = target.zone.y + target.zone.h / 2 - ah / 2;
		const zone: ZoneRect = { x: ax, y: ay, w: aw, h: ah };
		const s = spec(ctx, { enter: fromLeft ? "fly-left" : "fly-right", idle: "bob", exit: "fade", frame: "none", shadow: false });
		ctx.clips.push(svgClip(ctx, "TARGET", arrowSvg(ctx.style.accentColor, fromLeft ? "right" : "left"), zone, 0, ctx.duration, s));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	highlight_box: (ctx) => {
		const target = parseTarget(ctx);
		const shape = option(ctx, "shape") === "circle" ? "circle" : "rect";
		const full: ZoneRect = { x: 0, y: 0, w: 1, h: 1 };
		const dim = spec(ctx, { enter: "none", exit: "fade", idle: "none", frame: "none", shadow: false, sound: false });
		// The dim is drawn with its hole in it, rather than a plate plus an inverted
		// mask: only media clips render masks on the canvas, so that plate had no cut-out.
		ctx.clips.push(svgClip(ctx, "DIM", dimWithHoleSvg(ctx.W, ctx.H, target.zone, shape), full, 0, ctx.duration, dim));
		const pad = 0.015;
		const box: ZoneRect = { x: target.zone.x - pad, y: target.zone.y - pad * (ctx.W / ctx.H), w: target.zone.w + pad * 2, h: target.zone.h + pad * 2 * (ctx.W / ctx.H) };
		const s = spec(ctx, { enter: "pop", exit: "fade", idle: "none", frame: "none", shadow: false });
		ctx.clips.push(shapeClip(ctx, "TARGET", box, 0, ctx.duration, s, { type: shape === "circle" ? "circle" : "rectangle", fill: "#00000000", stroke: ctx.style.accentColor, strokeWidth: 8, cornerRadius: 18 }));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	url_bar: (ctx) => {
		const url = asString(ctx.values.URL).trim() || "example.com";
		const bottom = bottomLimit(ctx);
		const w = Math.min(0.8, Math.max(0.3, url.length * 0.016));
		const zone: ZoneRect = { x: 0.5 - w / 2, y: bottom - 0.1, w, h: 0.07, align: "center" };
		const s = spec(ctx);
		ctx.clips.push(shapeClip(ctx, "PLATE", zone, 0, ctx.duration, s, { type: "rectangle", fill: ctx.style.plateColor, stroke: ctx.style.frameColor, strokeWidth: 3, cornerRadius: 999 }));
		ctx.clips.push(textClip(ctx, "URL", url, { ...zone, x: zone.x + 0.02, w: zone.w - 0.04 }, 0.05, ctx.duration - 0.05, spec(ctx, { ...s, sound: false }), { maxLines: 1, weight: 600 }));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	sticker: (ctx) => {
		const emoji = asString(ctx.values.EMOJI).trim();
		const svg = asString(ctx.values.SVG).trim();
		const s = spec(ctx);
		const r = rest(ctx, s);
		const size = Math.min(r.w, 0.18);
		const zone: ZoneRect = { x: r.x, y: r.y, w: size, h: size * (ctx.W / ctx.H), align: "center" };
		if (svg.startsWith("<svg")) ctx.clips.push(svgClip(ctx, "SVG", svg, zone, 0, ctx.duration, s));
		else ctx.clips.push({ ...textClip(ctx, "EMOJI", emoji || "⭐", zone, 0, ctx.duration, s, { maxLines: 1 }), fontSize: Math.round(zone.h * ctx.H * 0.8) });
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	progress_bar: (ctx) => {
		const bottom = bottomLimit(ctx);
		const zone: ZoneRect = { x: 0.06, y: bottom - 0.03, w: 0.88, h: 0.012 };
		const s = spec(ctx, { enter: "none", exit: "fade", idle: "none", frame: "none", shadow: false });
		ctx.clips.push(shapeClip(ctx, "TRACK", zone, 0, ctx.duration, spec(ctx, { ...s, sound: false }), { type: "rectangle", fill: "#ffffff", cornerRadius: 999 }, { opacity: 0.25 }));
		ctx.clips.push(shapeClip(ctx, "FILL", zone, 0, ctx.duration, s, { type: "rectangle", fill: ctx.style.accentColor, cornerRadius: 999 }, { fillLength: true }));
		ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
	},
	confetti: (ctx) => particle(ctx),
	sparkle: (ctx) => particle(ctx),
	smoke: (ctx) => particle(ctx),
	custom_lottie: (ctx) => {
		const raw = asString(ctx.values.LOTTIE).trim();
		const text = asString(ctx.values.TEXT).trim();
		const s = spec(ctx);
		const zone = rest(ctx, s);
		let lottie: CompiledClip["lottie"];
		if (raw.startsWith("{")) {
			try {
				lottie = { json: JSON.parse(raw) as Record<string, unknown> };
			} catch {
				lottie = { url: raw };
			}
		} else if (/^(https?:|data:|\/)/.test(raw)) lottie = { url: raw };
		else if (raw) lottie = { mediaId: raw };
		const seconds = lottieSeconds(lottie?.json) ?? ctx.duration;
		const duration = ctx.values.__durationGiven ? ctx.duration : Math.max(1, seconds);
		ctx.clips.push({ ...base(ctx, "LOTTIE", "lottie", zone, 0, duration, s), lottie });
		if (text) {
			const tz: ZoneRect = { x: zone.x, y: zone.y + zone.h + 0.01, w: zone.w, h: 0.06, align: "center" };
			ctx.clips.push(textClip(ctx, "TEXT", text, tz, 0.2, duration - 0.2, spec(ctx, { ...s, enter: "fade", sound: false }), { maxLines: 1 }));
		}
		ctx.clips.push(...sounds(ctx, s, 0, duration));
	},
};

function particle(ctx: Ctx): void {
	const s = spec(ctx);
	const full: ZoneRect = { x: 0, y: 0, w: 1, h: 1 };
	ctx.clips.push({ ...base(ctx, "PARTICLE", "particle", full, 0, ctx.duration, s), mergeKey: "", particle: PARTICLE_PRESET[ctx.kind.slug] ?? "sparkle-magic" });
	ctx.clips.push(...sounds(ctx, s, 0, ctx.duration));
}

/** A Lottie file's own length in seconds, from its frame range and rate. */
export function lottieSeconds(json: Record<string, unknown> | undefined): number | null {
	if (!json) return null;
	const ip = Number(json.ip);
	const op = Number(json.op);
	const fr = Number(json.fr);
	if (!Number.isFinite(op) || !Number.isFinite(fr) || fr <= 0) return null;
	const frames = op - (Number.isFinite(ip) ? ip : 0);
	return frames > 0 ? Math.round((frames / fr) * 100) / 100 : null;
}

/** Each of the Look's values by its name: a piece compiled with these shows which of its paints are the Look's. */
const LOOK_VALUE_NAMES = Object.fromEntries(LOOK_VALUES.map((v) => [v, `look:${v}`])) as unknown as Pick<LookStyle, LookValue>;

function lookPaintsOf(named: CompiledClip): LookPaints | undefined {
	const paints = {
		fill: named.shape?.fill,
		stroke: named.shape?.stroke,
		ink: named.svg,
		color: named.textColor,
		fontFamily: named.fontFamily,
		fontWeight: named.fontWeight,
	};
	const found = Object.entries(paints).flatMap(([paint, value]) => {
		const from = LOOK_VALUES.find((v) => String(value).includes(`look:${v}`));
		return from ? [[paint, from]] : [];
	});
	return found.length ? (Object.fromEntries(found) as LookPaints) : undefined;
}

/**
 * Compile a graphic scene. Clip starts are relative to the scene; the scene
 * is meant to be placed `LEAD_IN_SEC` before its anchor so it is up by then.
 */
export function compileGraphic(scene: GraphicScene, ratio: ComponentRatio, opts: GraphicCompileOpts = {}): CompiledScene {
	const kind = getGraphicKind(scene.kind);
	if (!kind) throw new Error(`Unknown graphic kind: ${scene.kind}`);
	const dims = dimensionsForRatio(ratio, "1080p");
	const W = opts.canvasWidth ?? dims.width;
	const H = opts.canvasHeight ?? dims.height;
	const look = opts.look ?? DEFAULT_LOOK;
	const style = lookStyle(look, opts.brand);
	const durationGiven = scene.durationSec != null && scene.durationSec > 0;
	const duration = round(Math.max(0.5, durationGiven ? (scene.durationSec as number) : kind.defaultSeconds) + LEAD_IN_SEC);
	const baseSpec = normalizeMotion(kind.defaultMotion, motionForLook(look, kind.slug, opts.brand));
	const ctx: Ctx = {
		kind,
		ratio,
		W,
		H,
		face: opts.face ?? null,
		captionBand: opts.captionBand ?? true,
		look,
		style,
		prefix: opts.mergePrefix ?? "",
		duration,
		values: { ...scene.values, ...(durationGiven ? { __durationGiven: "1" } : {}) },
		spec: normalizeMotion(scene.motion, baseSpec),
		soundsEnabled: opts.soundsEnabled ?? true,
		clips: [],
	};
	const recipe = RECIPES[kind.slug];
	if (!recipe) throw new Error(`No recipe for graphic kind: ${kind.slug}`);
	recipe(ctx);
	// Once more with names for the Look's values, so no recipe has to say which paints it took from the Look.
	const named: Ctx = { ...ctx, style: { ...style, ...LOOK_VALUE_NAMES }, clips: [] };
	recipe(named);
	ctx.clips.forEach((clip, i) => {
		const lookPaints = lookPaintsOf(named.clips[i]);
		if (lookPaints) clip.lookPaints = lookPaints;
	});
	const total = ctx.clips.reduce((m, c) => Math.max(m, c.start + c.duration), duration);
	const mergeKeys = [...new Set(ctx.clips.map((c) => c.mergeKey).filter(Boolean))];
	return { kind: kind.slug, duration: round(total), background: "#00000000", clips: ctx.clips, mergeKeys };
}

/** Rest zone a kind lands in for a ratio with no face: the Graphics panel preview. */
export function previewZone(kindSlug: string, ratio: ComponentRatio): ZoneRect {
	const kind = getGraphicKind(kindSlug);
	const s = normalizeMotion(kind?.defaultMotion, motionForLook(DEFAULT_LOOK, kindSlug));
	return kind?.exclusive ? { x: 0, y: 0, w: 1, h: 1 } : restZone(s.rest, ratio);
}
