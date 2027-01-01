/**
 * The one storyboard the AI Director works with, and the JSON Schemas for
 * every model call that touches it.
 *
 * A storyboard is `SlidePlanItem[]`: the rows `slide_plan` validates and
 * `composeTemplateComponents` turns into real templates. The model never
 * chooses tools or writes geometry. It fills one of these shapes, the decoder
 * holds it to the schema, and the validator here turns it into typed data or
 * says in one sentence what was wrong so the retry can fix it.
 *
 * Schemas stay small on purpose: enums, required keys, item bounds, integer
 * ranges. String lengths are clamped in the validators, not the grammar, so
 * llama.cpp (wllama, llama-server) and WebLLM's grammar engine both take them.
 */

import {
	formatOf,
	MAX_SLIDES,
	SLIDE_FORMATS,
	type SlideFormat,
	type SlidePlanItem,
} from "@/lib/template/components/slide-plan";

// ─── Intent ──────────────────────────────────────────────────────────────────

/**
 * What the user wants this turn. The five teaching forms match
 * `TeachingForm` in lib/pipeline/agent/types.ts; the rest are the Director's
 * own: clip the best moments, edit the open video (motion
 * graphics included), publish what is built, ask a question, or
 * ask how to do it.
 */
export const INTENTS = [
	"slideshow",
	"talking_avatar",
	"broll_vo",
	"clip_wrap",
	"screen_steps",
	"clip",
	"edit",
	"publish",
	"find",
	"question",
	"help",
] as const;

export type Intent = (typeof INTENTS)[number];

export interface DetectedIntent {
	intent: Intent;
	/** Seconds the user asked for, when they said. */
	lengthSeconds?: number;
	/** They asked for a voice, or said no voice. */
	wantsVoice?: boolean;
	/** A file, URL, or topic they pointed at, in their words. */
	sourceHint?: string;
}

export const INTENT_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		intent: { type: "string", enum: [...INTENTS] },
		lengthSeconds: { type: ["integer", "null"], minimum: 10, maximum: 600 },
		wantsVoice: { type: ["boolean", "null"] },
		sourceHint: { type: ["string", "null"] },
	},
	required: ["intent"],
	additionalProperties: false,
});

// ─── Outline and shots (the writer) ──────────────────────────────────────────

export interface OutlinePoint {
	id: number;
	point: string;
}

export interface Outline {
	title: string;
	points: OutlinePoint[];
}

export const OUTLINE_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		title: { type: "string" },
		slides: {
			type: "array",
			minItems: 2,
			maxItems: 14,
			items: {
				type: "object",
				properties: {
					id: { type: "integer", minimum: 1, maximum: 14 },
					point: { type: "string" },
				},
				required: ["id", "point"],
				additionalProperties: false,
			},
		},
	},
	required: ["title", "slides"],
	additionalProperties: false,
});

/** One written shot before the review pass gives it a format and media. */
export interface Shot {
	title: string;
	lines: string[];
	spoken: string;
	visual: string;
	/** A big number worth a stat slide, when the point has one. */
	stat?: string;
}

export const SHOT_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		title: { type: "string" },
		lines: { type: "array", minItems: 1, maxItems: 4, items: { type: "string" } },
		spoken: { type: "string" },
		visual: { type: "string" },
		stat: { type: ["string", "null"] },
	},
	required: ["title", "lines", "spoken", "visual"],
	additionalProperties: false,
});

// ─── Review (format and media per shot) ──────────────────────────────────────

export interface ReviewRow {
	id: number;
	format: SlideFormat;
	image?: string;
	imagePrompt?: string;
	video?: string;
	videoPrompt?: string;
	fromSec?: number;
	toSec?: number;
	say?: string;
}

export interface Review {
	slides: ReviewRow[];
}

/** Built once per call site: the formats this deck may use. */
export function reviewSchema(formats: readonly SlideFormat[] = SLIDE_FORMATS): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			slides: {
				type: "array",
				minItems: 1,
				maxItems: 14,
				items: {
					type: "object",
					properties: {
						id: { type: "integer", minimum: 1, maximum: 14 },
						format: { type: "string", enum: [...formats] },
						// "ai" or a SOURCES letter. The slide's own visual is the prompt:
						// a free prompt field here looped a 27B box until its tokens ran out.
						image: { type: ["string", "null"] },
						video: { type: ["string", "null"] },
						fromSec: { type: ["number", "null"] },
						toSec: { type: ["number", "null"] },
						say: { type: ["string", "null"] },
					},
					required: ["id", "format"],
					additionalProperties: false,
				},
			},
		},
		required: ["slides"],
		additionalProperties: false,
	};
}

export const REVIEW_SCHEMA: Record<string, unknown> = Object.freeze(reviewSchema());

// ─── Patch (a typed change the user asked for) ───────────────────────────────

export const PATCH_OPS = [
	"reorder",
	"rewrite",
	"set_format",
	"remove",
	"add",
	"set_media",
	"set_length",
] as const;

export type PatchOp = (typeof PATCH_OPS)[number];

export interface PatchStep {
	op: PatchOp;
	/** 1-based slide number the step applies to. `add` inserts before it (or appends when omitted). */
	index?: number;
	/** reorder: the new 1-based position. */
	to?: number;
	title?: string;
	lines?: string[];
	spoken?: string;
	format?: SlideFormat;
	stat?: string;
	cta?: string;
	imageFrom?: "ai" | "source" | "none";
	imagePrompt?: string;
	mediaUrl?: string;
	videoFrom?: "ai" | "source" | "none";
	videoPrompt?: string;
	videoUrl?: string;
	fromSec?: number;
	toSec?: number;
	/** set_length: the whole video's target, in seconds. */
	seconds?: number;
}

export interface Patch {
	ops: PatchStep[];
}

export const PATCH_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		ops: {
			type: "array",
			minItems: 1,
			maxItems: 8,
			items: {
				type: "object",
				properties: {
					op: { type: "string", enum: [...PATCH_OPS] },
					index: { type: ["integer", "null"], minimum: 1, maximum: 14 },
					to: { type: ["integer", "null"], minimum: 1, maximum: 14 },
					title: { type: ["string", "null"] },
					lines: { type: ["array", "null"], maxItems: 4, items: { type: "string" } },
					spoken: { type: ["string", "null"] },
					format: { type: ["string", "null"], enum: [...SLIDE_FORMATS, null] },
					stat: { type: ["string", "null"] },
					cta: { type: ["string", "null"] },
					imageFrom: { type: ["string", "null"], enum: ["ai", "source", "none", null] },
					imagePrompt: { type: ["string", "null"] },
					mediaUrl: { type: ["string", "null"] },
					videoFrom: { type: ["string", "null"], enum: ["ai", "source", "none", null] },
					videoPrompt: { type: ["string", "null"] },
					videoUrl: { type: ["string", "null"] },
					fromSec: { type: ["number", "null"] },
					toSec: { type: ["number", "null"] },
					seconds: { type: ["integer", "null"], minimum: 10, maximum: 600 },
				},
				required: ["op"],
				additionalProperties: false,
			},
		},
	},
	required: ["ops"],
	additionalProperties: false,
});

// ─── Validators ──────────────────────────────────────────────────────────────

function str(value: unknown, max: number): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function rec(value: unknown, what: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${what} must be a JSON object`);
	}
	return value as Record<string, unknown>;
}

function int(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? Math.round(n) : undefined;
}

function num(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : undefined;
}

function lines(value: unknown, max = 4): string[] {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\n+/) : [];
	return raw
		.map((line) => str(line, 120))
		.filter(Boolean)
		.slice(0, max);
}

export function validateIntent(raw: unknown): DetectedIntent {
	const r = rec(raw, "the intent");
	const intent = str(r.intent, 30) as Intent;
	if (!(INTENTS as readonly string[]).includes(intent)) {
		throw new Error(`intent must be one of ${INTENTS.join(", ")}`);
	}
	const seconds = int(r.lengthSeconds);
	const out: DetectedIntent = { intent };
	if (seconds != null && seconds >= 10 && seconds <= 600) out.lengthSeconds = seconds;
	if (typeof r.wantsVoice === "boolean") out.wantsVoice = r.wantsVoice;
	const hint = str(r.sourceHint, 200);
	if (hint) out.sourceHint = hint;
	return out;
}

export function validateOutline(raw: unknown, minPoints = 2): Outline {
	const r = rec(raw, "the outline");
	const rows = Array.isArray(r.slides) ? r.slides : [];
	const points: OutlinePoint[] = [];
	for (const row of rows) {
		const item = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
		const point = str(item.point ?? item.title ?? (typeof row === "string" ? row : ""), 240);
		if (!point) continue;
		points.push({ id: points.length + 1, point });
		if (points.length >= 14) break;
	}
	if (points.length < minPoints) {
		throw new Error(`slides needs at least ${minPoints} entries, each with a point`);
	}
	return { title: str(r.title, 100), points };
}

export function validateShot(raw: unknown): Shot {
	const r = rec(raw, "the slide");
	const title = str(r.title, 80);
	const body = lines(r.lines ?? r.body);
	if (!title && body.length === 0) throw new Error("the slide needs a title and lines");
	const stat = str(r.stat, 24);
	return {
		title: title || body[0],
		lines: body.length ? body : [title],
		spoken: str(r.spoken ?? r.script, 600),
		visual: str(r.visual ?? r.image, 240),
		...(stat ? { stat } : {}),
	};
}

export function validateReview(raw: unknown): Review {
	const r = rec(raw, "the review");
	const rows = Array.isArray(r.slides) ? r.slides : Array.isArray(raw) ? (raw as unknown[]) : [];
	const slides: ReviewRow[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const item = row as Record<string, unknown>;
		const id = int(item.id);
		const format = formatOf(item.format);
		if (id == null || id < 1) throw new Error("every slide needs its id");
		if (!format) throw new Error(`slide ${id} has an unknown format "${str(item.format, 30)}"`);
		const out: ReviewRow = { id, format };
		const image = str(item.image ?? item.imageFrom, 8);
		if (image) out.image = image;
		const imagePrompt = str(item.imagePrompt, 400);
		if (imagePrompt) out.imagePrompt = imagePrompt;
		const video = str(item.video ?? item.source, 8);
		if (video) out.video = video;
		const videoPrompt = str(item.videoPrompt, 400);
		if (videoPrompt) out.videoPrompt = videoPrompt;
		const fromSec = num(item.fromSec);
		const toSec = num(item.toSec);
		if (fromSec != null) out.fromSec = fromSec;
		if (toSec != null) out.toSec = toSec;
		const say = str(item.say, 200);
		if (say) out.say = say;
		slides.push(out);
	}
	if (slides.length === 0) throw new Error("slides is empty");
	return { slides };
}

export function validatePatch(raw: unknown): Patch {
	const r = rec(raw, "the change");
	const rows = Array.isArray(r.ops) ? r.ops : Array.isArray(raw) ? (raw as unknown[]) : [];
	const ops: PatchStep[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const item = row as Record<string, unknown>;
		const op = str(item.op, 20) as PatchOp;
		if (!(PATCH_OPS as readonly string[]).includes(op)) {
			throw new Error(`op must be one of ${PATCH_OPS.join(", ")}`);
		}
		const step: PatchStep = { op };
		const index = int(item.index);
		if (index != null && index >= 1) step.index = index;
		const to = int(item.to);
		if (to != null && to >= 1) step.to = to;
		const title = str(item.title, 80);
		if (title) step.title = title;
		if (item.lines != null) step.lines = lines(item.lines);
		const spoken = str(item.spoken, 600);
		if (spoken) step.spoken = spoken;
		const format = item.format == null ? null : formatOf(item.format);
		if (item.format != null && !format) {
			throw new Error(`format "${str(item.format, 30)}" is not a slide format`);
		}
		if (format) step.format = format;
		const stat = str(item.stat, 24);
		if (stat) step.stat = stat;
		const cta = str(item.cta, 80);
		if (cta) step.cta = cta;
		if (item.imageFrom === "ai" || item.imageFrom === "source" || item.imageFrom === "none") {
			step.imageFrom = item.imageFrom;
		}
		if (item.videoFrom === "ai" || item.videoFrom === "source" || item.videoFrom === "none") {
			step.videoFrom = item.videoFrom;
		}
		const imagePrompt = str(item.imagePrompt, 400);
		if (imagePrompt) step.imagePrompt = imagePrompt;
		const videoPrompt = str(item.videoPrompt, 400);
		if (videoPrompt) step.videoPrompt = videoPrompt;
		const mediaUrl = str(item.mediaUrl, 500);
		if (mediaUrl) step.mediaUrl = mediaUrl;
		const videoUrl = str(item.videoUrl, 500);
		if (videoUrl) step.videoUrl = videoUrl;
		const fromSec = num(item.fromSec);
		const toSec = num(item.toSec);
		if (fromSec != null) step.fromSec = fromSec;
		if (toSec != null) step.toSec = toSec;
		const seconds = int(item.seconds);
		if (seconds != null && seconds >= 10 && seconds <= 600) step.seconds = seconds;
		if ((op === "reorder" || op === "rewrite" || op === "set_format" || op === "remove" || op === "set_media") && !step.index) {
			throw new Error(`${op} needs the slide's index (1 is the first slide)`);
		}
		if (op === "reorder" && !step.to) throw new Error("reorder needs to, the new position");
		if (op === "set_format" && !step.format) throw new Error("set_format needs a format");
		if (op === "set_length" && !step.seconds) throw new Error("set_length needs seconds");
		ops.push(step);
		if (ops.length >= 8) break;
	}
	if (ops.length === 0) throw new Error("ops is empty");
	return { ops };
}

// ─── Applying a patch ────────────────────────────────────────────────────────

export interface PatchResult {
	slides: SlidePlanItem[];
	/** A new whole-video length, when a step set one. */
	targetSeconds?: number;
	/** The steps that were made. */
	done: PatchStep[];
	/** The others, each with its reason: there is no such slide, or no room for one more. */
	skipped: string[];
}

const VIDEO_FORMATS = new Set<SlideFormat>([
	"clip",
	"video",
	"lower_third",
	"text_and_video",
	"video_and_image",
	"ai_video",
]);

/**
 * The order of `count` slides once every moved one is at the place asked for it.
 * They are all taken out before any is put back, so that one move cannot push
 * another off its place. Numbers start at 0.
 */
export function slideOrder(count: number, moves: ReadonlyArray<{ slide: number; to: number }>): number[] {
	const places = new Map(moves.map((move) => [move.slide, move.to]));
	const order = Array.from({ length: count }, (_, i) => i).filter((i) => !places.has(i));
	for (const [slide, to] of [...places].sort((a, b) => a[1] - b[1])) order.splice(to, 0, slide);
	return order;
}

/**
 * The storyboard after the user's change. Pure: the card and the chat both call it.
 *
 * In every step a number is the one the slide was shown with, which is what the
 * prompt tells the model. Counting again after each step put the next one on
 * the wrong slide: "drop the quote and move the stat slide to the front" moved
 * the slide behind it.
 */
export function applyPatch(slides: SlidePlanItem[], patch: Patch): PatchResult {
	/** By the number shown. A slide added at the end takes the next number. */
	const shown = slides.map((slide) => ({ ...slide, lines: [...slide.lines] }));
	const inserted: Array<{ before: number; slide: SlidePlanItem }> = [];
	const moves: Array<{ slide: number; to: number }> = [];
	const removed = new Set<number>();
	const done: PatchStep[] = [];
	const skipped: string[] = [];
	let targetSeconds: number | undefined;
	// One slide too many is not added: none of the others goes for it.
	const leaving = new Set(patch.ops.flatMap((step) => (step.op === "remove" && step.index && step.index <= slides.length ? [step.index] : [])));
	let room = MAX_SLIDES - slides.length + leaving.size;
	const at = (step: PatchStep): number | null => {
		const i = (step.index ?? 0) - 1;
		if (i < 0 || i >= shown.length) {
			skipped.push(`${step.op}: there is no slide ${step.index}`);
			return null;
		}
		if (removed.has(i)) {
			skipped.push(`${step.op}: slide ${step.index} was removed`);
			return null;
		}
		return i;
	};
	const fill = (slide: SlidePlanItem, step: PatchStep): SlidePlanItem => {
		const next: SlidePlanItem = { ...slide };
		if (step.title) next.title = step.title;
		if (step.lines) next.lines = step.lines;
		if (step.spoken) next.spoken = step.spoken;
		if (step.stat) next.stat = step.stat;
		if (step.cta) next.cta = step.cta;
		if (step.imageFrom === "none") {
			delete next.imageFrom;
			delete next.imagePrompt;
			delete next.mediaUrl;
		} else if (step.imageFrom) {
			next.imageFrom = step.imageFrom;
			if (step.imageFrom === "ai") delete next.mediaUrl;
		}
		if (step.imagePrompt) {
			next.imagePrompt = step.imagePrompt;
			next.imageFrom = next.imageFrom ?? "ai";
			delete next.mediaUrl;
		}
		if (step.mediaUrl) {
			next.mediaUrl = step.mediaUrl;
			next.imageFrom = "source";
		}
		if (step.videoFrom === "none") {
			delete next.videoFrom;
			delete next.videoPrompt;
			delete next.videoUrl;
			delete next.fromSec;
			delete next.toSec;
		} else if (step.videoFrom) {
			next.videoFrom = step.videoFrom;
			if (step.videoFrom === "ai") {
				delete next.videoUrl;
				delete next.fromSec;
				delete next.toSec;
			}
		}
		if (step.videoPrompt) {
			next.videoPrompt = step.videoPrompt;
			next.videoFrom = "ai";
			delete next.videoUrl;
		}
		if (step.videoUrl) {
			next.videoUrl = step.videoUrl;
			next.videoFrom = "source";
		}
		if (step.fromSec != null) next.fromSec = step.fromSec;
		if (step.toSec != null) next.toSec = step.toSec;
		if (next.fromSec != null && next.toSec != null && next.toSec <= next.fromSec) {
			delete next.toSec;
		}
		return next;
	};
	for (const step of patch.ops) {
		const before = skipped.length;
		switch (step.op) {
			case "set_length": {
				targetSeconds = step.seconds;
				break;
			}
			case "add": {
				if (room <= 0) {
					skipped.push(`add: a plan has at most ${MAX_SLIDES} slides`);
					break;
				}
				room--;
				const format = step.format ?? (step.videoPrompt || step.videoUrl ? "clip" : step.imagePrompt ? "text_and_image" : "bullets");
				const fresh = fill(
					{ format, title: step.title ?? "", lines: step.lines ?? [] },
					{ ...step, format: undefined },
				);
				if (!fresh.title && fresh.lines[0]) fresh.title = fresh.lines[0];
				if (fresh.lines.length === 0 && fresh.title) fresh.lines = [fresh.title];
				if (step.index && step.index <= slides.length) inserted.push({ before: step.index - 1, slide: fresh });
				else shown.push(fresh);
				break;
			}
			case "remove": {
				const i = at(step);
				if (i != null) removed.add(i);
				break;
			}
			case "reorder": {
				const i = at(step);
				if (i != null) moves.push({ slide: i, to: Math.max((step.to ?? 1) - 1, 0) });
				break;
			}
			case "set_format": {
				const i = at(step);
				if (i == null || !step.format) break;
				const next = fill({ ...shown[i], format: step.format }, { ...step, format: undefined });
				// A text format drops the moving picture; a video format without one asks for it.
				if (!VIDEO_FORMATS.has(step.format)) {
					delete next.videoFrom;
					delete next.videoUrl;
					delete next.fromSec;
					delete next.toSec;
				} else if (!next.videoFrom) {
					next.videoFrom = step.format === "ai_video" ? "ai" : "source";
				}
				shown[i] = next;
				break;
			}
			case "rewrite":
			case "set_media": {
				const i = at(step);
				if (i == null) break;
				shown[i] = fill(shown[i], step);
				break;
			}
		}
		if (skipped.length === before) done.push(step);
	}
	const out = slideOrder(shown.length, moves).flatMap((i) => [
		...inserted.filter((row) => row.before === i).map((row) => row.slide),
		...(removed.has(i) ? [] : [shown[i]]),
	]);
	return { slides: out.slice(0, MAX_SLIDES), targetSeconds, done, skipped };
}
