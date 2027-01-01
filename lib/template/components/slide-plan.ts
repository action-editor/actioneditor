/**
 * A slideshow Qwen can propose, reorder, and revise before it is built.
 * Each slide is one existing template kind.
 */

import { isGraphicKind } from "./graphics-catalog";
import { MOTION_KNOBS, type MotionSpec } from "./motion";
import { assetKey, singleAssetName } from "./named-assets";
import { estimateSpeechSeconds } from "./speech-timing";
import { type ComposeScene, MAX_SLIDE_OVERLAYS, type SceneOverlay, type SceneTransition } from "./types";

export const SLIDE_FORMATS = [
	"title",
	"section",
	"bullets",
	"title_body",
	"two_column",
	"quote",
	"stat",
	"three_up",
	"text_and_image",
	"full_image",
	"clip",
	"video",
	"lower_third",
	"text_and_video",
	"video_and_image",
	"ai_video",
	"cta",
] as const;

export type SlideFormat = (typeof SLIDE_FORMATS)[number];

export type SlideImageFrom = "ai" | "source";
export type SlideVideoFrom = "ai" | "source";
/** Which half of a split slide the picture takes. */
export type SlideMediaSide = "start" | "end";
/** Crop a clip to fill the slide, or letterbox it whole. */
export type SlideMediaFit = "cover" | "contain";

/** As many slides as a plan holds. */
export const MAX_SLIDES = 12;

/** One AI video segment. Wan renders short shots; a slide uses one. */
export const AI_VIDEO_SECONDS = 5;

/** A motion graphic over a slide (lib/template/components/graphics-catalog.ts), up to three a slide. */
export interface SlideGraphic {
	kind: string;
	values: Record<string, string | string[]>;
	/** Seconds into the slide the graphic is up; 0 when omitted. */
	atSec?: number;
	motion?: Partial<MotionSpec>;
}

export interface SlidePlanItem {
	format: SlideFormat;
	title: string;
	/** Up to four lines. Bullets, or the text half of a split slide. */
	lines: string[];
	imageFrom?: SlideImageFrom;
	imagePrompt?: string;
	mediaUrl?: string;
	/** Where the moving picture comes from: a moment of a source video, or an AI video. */
	videoFrom?: SlideVideoFrom;
	videoPrompt?: string;
	videoUrl?: string;
	fromSec?: number;
	toSec?: number;
	/** Longer script when the voice explains more than the on-slide lines. */
	spoken?: string;
	/** Seconds the spoken line took when it was synthesized on the card (Hear it). Replaces the word-count estimate. */
	spokenSec?: number;
	/** text_and_image: the picture on the first or second half. Default end. */
	mediaSide?: SlideMediaSide;
	/** clip and video: fill the slide (default) or show the whole frame. */
	fit?: SlideMediaFit;
	/** stat: the big number, up to 24 characters. */
	stat?: string;
	/** cta: the closing line. Defaults to the pipeline's call to action. */
	cta?: string;
	/** Beat clips: the beat this shot fills ("hook", "show the home"). Shown on the card, never burned. */
	beat?: string;
	/** Where a source clip came from, for provenance and `source_spans`. */
	sourceRef?: { provider: string; fileId: string; name?: string };
	/** lower_third and text_and_video: when the words are on screen, relative to the shot. Whole shot when omitted. */
	overlayAt?: { startSec: number; endSec: number };
	/** Graphics over the slide: a keyword pop at 2 s, a sticker, a number counter. At most three. */
	graphics?: SlideGraphic[];
}

export type SlideNarrationMode = "off" | "read" | "explain";

export interface SlideNarration {
	mode: SlideNarrationMode;
	/** Kokoro id, or a clone id (`clone:<uuid>`). */
	voiceId?: string;
	/** Highlight each spoken word. On whenever a voice is on, unless set false. */
	karaoke: boolean;
}

export interface SlidePlanPending {
	index: number;
	reason: string;
}

export const FORMAT_LABEL: Record<SlideFormat, string> = {
	title: "Title card",
	section: "Section break",
	bullets: "Four lines of text",
	title_body: "Title and paragraph",
	two_column: "Two columns",
	quote: "Quote",
	stat: "Big number",
	three_up: "Three cards",
	text_and_image: "Four lines and an image",
	full_image: "Full-slide image",
	clip: "Video clip",
	video: "Real video",
	lower_third: "Video with a name card",
	text_and_video: "Four lines and a video",
	video_and_image: "Video beside an image",
	ai_video: "AI video",
	cta: "Call to action",
};

const VIDEO_FORMATS = new Set<SlideFormat>([
	"clip",
	"video",
	"lower_third",
	"text_and_video",
	"video_and_image",
	"ai_video",
]);
const IMAGE_FORMATS = new Set<SlideFormat>(["text_and_image", "full_image", "video_and_image"]);
/** Formats that keep up to four lines. The rest keep one. */
const TEXT_FORMATS = new Set<SlideFormat>([
	"bullets",
	"title_body",
	"two_column",
	"three_up",
	"cta",
	"text_and_image",
	"text_and_video",
]);
/** Formats a plan can hold even when the voice has nothing extra to say. */
const WORDLESS_FORMATS = new Set<SlideFormat>(["title", "section"]);
/** Formats that are whole without a word on them: the picture is the slide. */
const NEED_NO_WORDS = new Set<SlideFormat>(["full_image", "clip", "video", "video_and_image", "ai_video"]);

export function slideHasVideo(format: SlideFormat): boolean {
	return VIDEO_FORMATS.has(format);
}

export function slideHasImage(format: SlideFormat): boolean {
	return IMAGE_FORMATS.has(format);
}

function text(value: unknown, max: number): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function linesOf(value: unknown): string[] {
	const raw = Array.isArray(value)
		? value
		: typeof value === "string"
			? value.split(/\n+/)
			: [];
	return raw
		.map((line) => text(line, 160))
		.filter(Boolean)
		.slice(0, 4);
}

/** A format name, or a close synonym, to one of SLIDE_FORMATS. Null when it is neither. */
export function formatOf(value: unknown): SlideFormat | null {
	const name = text(value, 40).toLowerCase().replace(/[\s-]+/g, "_");
	if ((SLIDE_FORMATS as readonly string[]).includes(name)) return name as SlideFormat;
	if (name === "text" || name === "four_lines" || name === "title_bullets") return "bullets";
	if (name === "split" || name === "text_image" || name === "half_image") return "text_and_image";
	if (name === "image" || name === "full_bleed") return "full_image";
	if (name === "footage" || name === "real_video") return "video";
	if (name === "text_video" || name === "text_and_clip" || name === "split_video") {
		return "text_and_video";
	}
	if (name === "clip_and_image" || name === "video_image" || name === "video_beside_image") {
		return "video_and_image";
	}
	if (name === "ai_clip" || name === "animated" || name === "ai_scene") return "ai_video";
	if (name === "opener" || name === "cover" || name === "title_card") return "title";
	if (name === "chapter" || name === "divider" || name === "break") return "section";
	if (name === "paragraph" || name === "text_body") return "title_body";
	if (name === "columns" || name === "two_columns" || name === "compare") return "two_column";
	if (name === "quotation" || name === "testimonial") return "quote";
	if (name === "number" || name === "big_number" || name === "statistic") return "stat";
	if (name === "cards" || name === "three_cards") return "three_up";
	if (name === "outro" || name === "call_to_action" || name === "next_step" || name === "closing") {
		return "cta";
	}
	if (name === "footage_lower_third" || name === "name_card" || name === "lower_third_video") {
		return "lower_third";
	}
	return null;
}

/** What the voice says. A model sometimes names the narration mode here instead; who types may begin with any word. */
function spokenOf(value: unknown, typed: boolean): string | undefined {
	const spoken = text(value, 600);
	if (!spoken || (!typed && (spoken === "read" || spoken === "explain" || spoken === "off"))) return undefined;
	return spoken;
}

function voiceIdOf(value: unknown): string | undefined {
	const id = text(value, 80);
	if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return undefined;
	return id;
}

export function parseSlideNarration(raw: unknown): SlideNarration {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const modeName = text(rec.narration ?? rec.mode, 20).toLowerCase();
	const mode: SlideNarrationMode =
		modeName === "read" || modeName === "explain" ? modeName : "off";
	const karaoke = mode !== "off" && rec.karaoke !== false;
	return { mode, voiceId: voiceIdOf(rec.voiceId ?? rec.voice), karaoke };
}

function readAloud(slide: SlidePlanItem): string {
	const lead = slide.format === "stat" && slide.stat ? [slide.stat] : [];
	const tail = slide.format === "cta" && slide.cta ? [slide.cta] : [];
	const parts = [...lead, slide.title, ...slide.lines, ...tail]
		.map((part) => part.trim())
		.filter(Boolean);
	const unique: string[] = [];
	for (const part of parts) {
		if (unique.some((have) => have.toLowerCase() === part.toLowerCase())) continue;
		unique.push(part);
	}
	return unique.join(". ");
}

function seconds(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n) || n < 0) return undefined;
	return Math.round(n * 10) / 10;
}

function videoFromOf(rec: Record<string, unknown>, format: SlideFormat): SlideVideoFrom | undefined {
	if (!VIDEO_FORMATS.has(format)) return undefined;
	if (rec.videoFrom === "ai" || rec.videoFrom === "source") return rec.videoFrom;
	if (format === "ai_video") return "ai";
	if (format === "clip" || format === "video") return "source";
	return text(rec.videoPrompt, 10) && !text(rec.videoUrl ?? rec.clipUrl, 10) ? "ai" : "source";
}

/**
 * The slides of a plan, from a model, an AI app or the card. On the card
 * somebody is still at it (`unfinished`): a big number that has no number yet
 * keeps its place there, and says what it needs (`slideNeeds`).
 */
export function parseSlidePlan(raw: unknown, { unfinished = false } = {}): {
	slides: SlidePlanItem[];
	errors: string[];
} {
	const rows = Array.isArray(raw) ? raw : [];
	const slides: SlidePlanItem[] = [];
	const errors: string[] = [];
	for (let i = 0; i < rows.length && slides.length < MAX_SLIDES; i++) {
		const row = rows[i];
		if (!row || typeof row !== "object") {
			errors.push(`Slide ${i + 1} is empty.`);
			continue;
		}
		const rec = row as Record<string, unknown>;
		const format = formatOf(rec.format ?? rec.kind);
		if (!format) {
			errors.push(`Slide ${i + 1} needs a format.`);
			continue;
		}
		const lines = linesOf(rec.lines ?? rec.body ?? rec.text);
		const title = text(rec.title ?? rec.heading ?? lines[0], 80);
		const imageFrom =
			rec.imageFrom === "ai" || rec.imageFrom === "source" ? rec.imageFrom : undefined;
		const stat = text(rec.stat ?? rec.number, 24) || undefined;
		const cta = text(rec.cta ?? rec.callToAction, 80) || undefined;
		if (format === "stat" && !stat && !unfinished) {
			errors.push(`Slide ${i + 1} is a big number without the number.`);
			continue;
		}
		slides.push({
			format,
			title,
			lines: lines.slice(0, linesOn(format)),
			imageFrom,
			imagePrompt: text(rec.imagePrompt, 400) || undefined,
			mediaUrl: text(rec.mediaUrl ?? rec.imageUrl, 500) || undefined,
			videoFrom: videoFromOf(rec, format),
			videoPrompt: text(rec.videoPrompt, 400) || undefined,
			videoUrl: text(rec.videoUrl ?? rec.clipUrl, 500) || undefined,
			fromSec: seconds(rec.fromSec),
			toSec: seconds(rec.toSec),
			spoken: spokenOf(rec.spoken ?? rec.script, unfinished),
			mediaSide:
				rec.mediaSide === "start" || rec.mediaSide === "end" ? rec.mediaSide : undefined,
			fit: rec.fit === "contain" || rec.fit === "cover" ? rec.fit : undefined,
			stat,
			cta,
			...(text(rec.beat, 60) ? { beat: text(rec.beat, 60) } : {}),
			...(typeof rec.spokenSec === "number" && rec.spokenSec > 0 ? { spokenSec: Math.round(rec.spokenSec * 10) / 10 } : {}),
			...(sourceRefOf(rec.sourceRef) ? { sourceRef: sourceRefOf(rec.sourceRef) } : {}),
			...(overlayAtOf(rec.overlayAt) ? { overlayAt: overlayAtOf(rec.overlayAt) } : {}),
			...(normalizeSlideGraphics(rec.graphics).length > 0 ? { graphics: normalizeSlideGraphics(rec.graphics) } : {}),
		});
	}
	if (rows.length > MAX_SLIDES) errors.push(`A plan keeps the first ${MAX_SLIDES} slides.`);
	return { slides, errors };
}

/** How many lines a slide of this format keeps under its title. */
export const linesOn = (format: SlideFormat): number => (TEXT_FORMATS.has(format) ? 4 : 1);

/** What a slide on the card still needs before it can be built: its words, or the number it is for. */
export function slideNeeds(slide: SlidePlanItem): "words" | "number" | null {
	if (slide.format === "stat") return slide.stat ? null : "number";
	return slide.title || slide.lines.length || slide.cta || NEED_NO_WORDS.has(slide.format) ? null : "words";
}

function slotValueOf(raw: unknown): string | string[] | undefined {
	if (Array.isArray(raw)) {
		const list = raw.map((v) => text(v, 400)).filter(Boolean).slice(0, 9);
		return list.length ? list : undefined;
	}
	if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
	if (typeof raw === "string") return raw.trim().slice(0, 20000) || undefined;
	return undefined;
}

function motionOf(raw: unknown): Partial<MotionSpec> | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [knob, list] of Object.entries(MOTION_KNOBS)) {
		const v = r[knob];
		if (typeof v === "string" && (list as readonly string[]).includes(v)) out[knob] = v;
	}
	for (const flag of ["shadow", "avoidFace", "sound", "snapToBeat"] as const) {
		if (typeof r[flag] === "boolean") out[flag] = r[flag];
	}
	return Object.keys(out).length ? (out as Partial<MotionSpec>) : undefined;
}

/**
 * The graphics a slide may carry: known kinds only, string slot values, a
 * non-negative anchor second, validated knobs, and never more than
 * `MAX_SLIDE_OVERLAYS` (the first three win).
 */
export function normalizeSlideGraphics(raw: unknown): SlideGraphic[] {
	const rows = Array.isArray(raw) ? raw : [];
	const out: SlideGraphic[] = [];
	for (const row of rows) {
		if (out.length >= MAX_SLIDE_OVERLAYS) break;
		if (!row || typeof row !== "object") continue;
		const r = row as Record<string, unknown>;
		const kind = text(r.kind ?? r.graphic, 40).toLowerCase().replace(/[\s-]+/g, "_");
		if (!isGraphicKind(kind)) continue;
		const values: Record<string, string | string[]> = {};
		const rawValues = r.values && typeof r.values === "object" ? (r.values as Record<string, unknown>) : {};
		for (const [key, v] of Object.entries(rawValues)) {
			if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) continue;
			const value = slotValueOf(v);
			if (value != null) values[key] = value;
		}
		const atSec = typeof r.atSec === "number" && Number.isFinite(r.atSec) && r.atSec > 0 ? Math.round(r.atSec * 10) / 10 : undefined;
		const motion = motionOf(r.motion);
		out.push({ kind, values, ...(atSec != null ? { atSec } : {}), ...(motion ? { motion } : {}) });
	}
	return out;
}

/** A slide's graphics as scene overlays, for `compileScene`. Undefined when it has none. */
export function slideGraphicsToOverlays(slide: Pick<SlidePlanItem, "graphics">): SceneOverlay[] | undefined {
	const list = normalizeSlideGraphics(slide.graphics);
	if (list.length === 0) return undefined;
	return list.map((g) => ({
		kind: g.kind,
		values: g.values,
		...(g.atSec != null ? { atSec: g.atSec } : {}),
		...(g.motion ? { motion: g.motion } : {}),
	}));
}

function sourceRefOf(raw: unknown): SlidePlanItem["sourceRef"] | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const provider = typeof r.provider === "string" ? r.provider.trim() : "";
	const fileId = typeof r.fileId === "string" ? r.fileId.trim() : "";
	if (!provider || !fileId) return undefined;
	const name = typeof r.name === "string" ? r.name.trim().slice(0, 120) : "";
	return { provider, fileId, ...(name ? { name } : {}) };
}

function overlayAtOf(raw: unknown): SlidePlanItem["overlayAt"] | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const startSec = typeof r.startSec === "number" && Number.isFinite(r.startSec) ? Math.max(0, r.startSec) : null;
	const endSec = typeof r.endSec === "number" && Number.isFinite(r.endSec) ? r.endSec : null;
	if (startSec == null || endSec == null || endSec <= startSec) return undefined;
	return { startSec: Math.round(startSec * 10) / 10, endSec: Math.round(endSec * 10) / 10 };
}

function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function hasSpan(slide: SlidePlanItem): boolean {
	return slide.fromSec != null && slide.toSec != null && slide.toSec > slide.fromSec;
}

/** The source clip speaks for itself. An AI video and every other slide take the voice. */
function speaksForItself(slide: SlidePlanItem): boolean {
	return VIDEO_FORMATS.has(slide.format) && slide.videoFrom !== "ai";
}

/** Whether a voice that explains has nothing to say on a slide that is not silent by itself. */
export function waitsForScript(slide: SlidePlanItem): boolean {
	return !VIDEO_FORMATS.has(slide.format) && !WORDLESS_FORMATS.has(slide.format) && !(slide.spoken ?? "").trim();
}

/**
 * The same slides, where the voice reads what is on a slide that waits for a
 * script. For the card: who adds a slide there need not write it twice. A model
 * or an AI app is asked for the longer words instead (`slidePlanScenes`).
 */
export function withScripts(slides: SlidePlanItem[], narration: SlideNarration): SlidePlanItem[] {
	if (narration.mode !== "explain") return slides;
	return slides.map((slide) => (waitsForScript(slide) ? { ...slide, spoken: readAloud(slide) || undefined } : slide));
}

/** How long a slide plays before the voice is measured. */
export function slideSeconds(slide: SlidePlanItem, narration?: SlideNarration): number {
	let base = 5;
	if (VIDEO_FORMATS.has(slide.format)) {
		if (slide.videoFrom === "ai") base = AI_VIDEO_SECONDS;
		else if (hasSpan(slide)) base = (slide.toSec ?? 0) - (slide.fromSec ?? 0);
		else base = 8;
	}
	if (!narration || narration.mode === "off") return base;
	if (speaksForItself(slide) && !slide.spoken?.trim()) return base;
	const spoken = narration.mode === "read" ? readAloud(slide) : (slide.spoken ?? "").trim();
	if (!spoken) return base;
	if (narration.mode === "explain" && slide.spokenSec && slide.spokenSec > 0) return Math.max(base, slide.spokenSec + 0.4);
	return Math.max(base, estimateSpeechSeconds(spoken) + 0.4);
}

export function describeSlidePlan(
	slides: SlidePlanItem[],
	narration?: SlideNarration,
): string {
	let total = 0;
	const body = slides
		.map((slide, index) => {
			const secs = slideSeconds(slide, narration);
			total += secs;
			const lines =
				slide.lines.length > 0
					? `\n${slide.lines.map((line) => `   - ${line}`).join("\n")}`
					: "";
			let extra = "";
			if (IMAGE_FORMATS.has(slide.format)) {
				extra +=
					slide.imageFrom === "ai"
						? `\n   Image: AI — ${slide.imagePrompt || "describe the picture"}`
						: `\n   Image: from sources${slide.mediaUrl ? "" : " — pick a file"}`;
			}
			if (VIDEO_FORMATS.has(slide.format)) {
				if (slide.videoFrom === "ai") {
					extra += `\n   Video: AI, ${AI_VIDEO_SECONDS}s — ${slide.videoPrompt || "describe the shot"}`;
				} else {
					const span = hasSpan(slide)
						? ` ${clock(slide.fromSec ?? 0)}–${clock(slide.toSec ?? 0)}`
						: "";
					extra += `\n   Video:${span}${slide.videoUrl ? "" : " — pick a file"}`;
				}
			}
			if (narration?.mode === "explain") {
				extra += slide.spoken
					? `\n   Says: ${slide.spoken}`
					: speaksForItself(slide)
						? "\n   Says: the clip's own audio"
						: slide.videoFrom === "ai"
							? "\n   Says: nothing; the shot plays silent"
							: WORDLESS_FORMATS.has(slide.format)
								? "\n   Says: nothing; a short card"
								: "\n   Says: a longer explanation than the lines";
			}
			if (slide.format === "stat" && slide.stat) extra += `\n   Number: ${slide.stat}`;
			if (slide.format === "cta" && slide.cta) extra += `\n   Ask: ${slide.cta}`;
			const title = slide.title ? ` — ${slide.title}` : "";
			return `${index + 1}. ${FORMAT_LABEL[slide.format]}${title} (~${Math.round(secs)}s)${lines}${extra}`;
		})
		.join("\n");
	const length = `\nLength: about ${clock(total)}.`;
	if (!narration || narration.mode === "off") return `${body}${length}`;
	const who = narration.voiceId ?? "an AI voice";
	const how = narration.mode === "read" ? "reads the slides" : "explains more than the slides";
	const highlight = narration.karaoke
		? "Karaoke highlights each spoken word."
		: "No word highlighting.";
	return `${body}${length}\nVoice: ${who} ${how}. ${highlight}`;
}

function withVoice(
	scene: ComposeScene,
	slide: SlidePlanItem,
	narration: SlideNarration,
): ComposeScene {
	if (narration.mode === "off") return scene;
	if (speaksForItself(slide) && !slide.spoken?.trim()) return scene;
	const spoken = narration.mode === "read" ? readAloud(slide) : (slide.spoken ?? "").trim();
	if (!spoken) return scene;
	const values: ComposeScene["values"] = { ...scene.values, AI_VOICEOVER: spoken };
	if (narration.voiceId) values.AI_VOICE = narration.voiceId;
	const speech = Math.round((estimateSpeechSeconds(spoken) + 0.4) * 10) / 10;
	const next: ComposeScene = {
		...scene,
		values,
		duration: Math.max(scene.duration ?? 0, speech),
		expand: narration.karaoke
			? { ...scene.expand, narrationEnabled: true, karaoke: true }
			: scene.expand,
	};
	if (
		narration.mode === "read" &&
		scene.values.BODY &&
		(slide.format === "bullets" || slide.format === "text_and_image")
	) {
		next.motion = { ...scene.motion, BODY: { recipe: "with_speech" } };
	}
	return next;
}

/** Length and trim for the moving picture on a video slide. */
function videoTiming(slide: SlidePlanItem): Pick<ComposeScene, "duration" | "sourceIn"> {
	if (slide.videoFrom === "ai") return { duration: AI_VIDEO_SECONDS };
	if (slide.format === "title" || slide.format === "section") return { duration: 3 };
	if (slide.format !== "video" && hasSpan(slide)) {
		return {
			duration: Math.round(((slide.toSec ?? 0) - (slide.fromSec ?? 0)) * 10) / 10,
			sourceIn: slide.fromSec,
		};
	}
	return {};
}

export function slidePlanScenes(
	slides: SlidePlanItem[],
	narration: SlideNarration = { mode: "off", karaoke: false },
	opts?: {
		/** Namespaces the asset merge keys (`DECK_7_ASSET_COIN_1`) when several decks share a table. */
		deckId?: string | null;
	},
): {
	scenes: ComposeScene[];
	pending: SlidePlanPending[];
} {
	const scenes: ComposeScene[] = [];
	const sceneSlide: number[] = [];
	const pending: SlidePlanPending[] = [];
	slides.forEach((slide, index) => {
		const n = index + 1;
		const scriptMissing = narration.mode === "explain" && waitsForScript(slide);
		if (scriptMissing) {
			pending.push({
				index,
				reason: `Slide ${n} needs the longer words the voice should say.`,
			});
		}
		let ready = !scriptMissing;
		const needImage = () => {
			if (slide.mediaUrl) return slide.mediaUrl;
			ready = false;
			pending.push({
				index,
				reason:
					slide.imageFrom === "ai"
						? `Generate ${slide.format === "full_image" ? "an image" : "a square image (shape square)"} for slide ${n}: ${slide.imagePrompt || slide.title || "the slide"}`
						: `Slide ${n} needs an image from the sources.`,
			});
			return "";
		};
		const needVideo = () => {
			if (slide.videoUrl) return slide.videoUrl;
			ready = false;
			pending.push({
				index,
				reason:
					slide.videoFrom === "ai"
						? `Generate a ${AI_VIDEO_SECONDS}-second AI video for slide ${n}: ${slide.videoPrompt || slide.title || "the slide"}`
						: `Slide ${n} needs a source video.`,
			});
			return "";
		};
		/**
		 * A picture of one named asset ("[Coin 1] spinning") binds the slide's
		 * MEDIA slot to the asset's merge key, so every slide that shows the
		 * asset shares one merge field instead of each carrying its own copy.
		 */
		const assetBinding = (): Pick<ComposeScene, "slotMergeKeys"> => {
			const name = singleAssetName(slide.imagePrompt);
			return name ? { slotMergeKeys: { MEDIA: assetKey(opts?.deckId, name) } } : {};
		};
		const push = (scene: ComposeScene) => {
			if (!ready) return;
			const overlays = slideGraphicsToOverlays(slide);
			scenes.push(withVoice(overlays ? { ...scene, overlays } : scene, slide, narration));
			sceneSlide.push(index);
		};
		const bullets = () => {
			// A title with nothing under it stands alone, and is not its own bullet.
			if (slide.title && slide.lines.length === 0) {
				push({ kind: "section", values: { TITLE: slide.title } });
				return;
			}
			const body = slide.lines.slice(0, 4);
			push({
				kind: "title_bullets",
				values: {
					TITLE: slide.title || body[0] || `Slide ${n}`,
					BODY: body.join("\n"),
				},
			});
		};
		if (slide.format === "bullets") {
			bullets();
			return;
		}
		if (slide.format === "title") {
			const values: Record<string, string> = { TITLE: slide.title || slide.lines[0] || `Slide ${n}` };
			if (slide.lines[0] && slide.lines[0] !== values.TITLE) values.SUBTITLE = slide.lines[0];
			push({ kind: "title", values, duration: 3 });
			return;
		}
		if (slide.format === "section") {
			push({
				kind: "section",
				values: { TITLE: slide.title || slide.lines[0] || `Slide ${n}` },
				duration: 3,
			});
			return;
		}
		if (slide.format === "title_body") {
			push({
				kind: "title_body",
				values: {
					TITLE: slide.title || `Slide ${n}`,
					BODY: slide.lines.join(" ") || slide.title,
				},
			});
			return;
		}
		if (slide.format === "two_column") {
			// Two lines a side. One or two lines are a list, not a comparison.
			if (slide.lines.length < 2) {
				bullets();
				return;
			}
			const half = Math.ceil(slide.lines.length / 2);
			push({
				kind: "two_column",
				values: {
					TITLE: slide.title || `Slide ${n}`,
					BODY_LEFT: slide.lines.slice(0, half).join("\n"),
					BODY_RIGHT: slide.lines.slice(half).join("\n"),
				},
			});
			return;
		}
		if (slide.format === "quote") {
			const values: Record<string, string> = { QUOTE: slide.lines[0] || slide.title };
			if (slide.title && slide.title !== values.QUOTE) values.ATTRIBUTION = slide.title;
			push({ kind: "quote", values });
			return;
		}
		if (slide.format === "stat") {
			const values: Record<string, string> = { STAT: slide.stat || slide.title };
			if (slide.title && slide.title !== values.STAT) values.LABEL = slide.title;
			if (slide.lines[0]) values.CONTEXT = slide.lines[0];
			push({ kind: "stat", values });
			return;
		}
		if (slide.format === "three_up") {
			if (slide.lines.length < 3) {
				bullets();
				return;
			}
			push({
				kind: "three_up",
				values: {
					TITLE: slide.title || `Slide ${n}`,
					ITEM_1: slide.lines[0],
					ITEM_2: slide.lines[1],
					ITEM_3: slide.lines[2],
				},
			});
			return;
		}
		if (slide.format === "cta") {
			const values: Record<string, string> = {
				TITLE: slide.title || slide.lines[0] || "Thanks for watching",
				CTA: slide.cta || slide.lines[slide.lines.length - 1] || "Follow for more",
			};
			const body = slide.lines.filter((line) => line !== values.CTA)[0];
			if (body) values.BODY = body;
			push({ kind: "cta", values });
			return;
		}
		if (slide.format === "text_and_image" || slide.format === "full_image") {
			const url = needImage();
			if (slide.format === "full_image") {
				push({
					kind: "full_bleed",
					values: { MEDIA: url, TITLE: slide.title || slide.lines[0] || "" },
					...assetBinding(),
				});
				return;
			}
			const body = slide.lines.slice(0, 4);
			push({
				kind: slide.mediaSide === "start" ? "split_media_start" : "split_media_end",
				values: {
					TITLE: slide.title || body[0] || `Slide ${n}`,
					BODY: body.join("\n"),
					MEDIA: url,
				},
				...assetBinding(),
			});
			return;
		}
		if (slide.format === "lower_third") {
			const url = needVideo();
			const values: Record<string, string> = {
				CLIP_SRC: url,
				TITLE: slide.title || slide.lines[0] || `Slide ${n}`,
			};
			if (slide.lines[0] && slide.lines[0] !== values.TITLE) values.BODY = slide.lines[0];
			push({
				kind: "footage_lower_third",
				values,
				...videoTiming(slide),
				...(slide.overlayAt ? { overlayAt: slide.overlayAt } : {}),
			});
			return;
		}
		if (slide.format === "text_and_video") {
			const url = needVideo();
			const body = slide.lines.slice(0, 4);
			push({
				kind: "split_video_end",
				values: {
					TITLE: slide.title || body[0] || `Slide ${n}`,
					BODY: body.join("\n"),
					CLIP_SRC: url,
				},
				...videoTiming(slide),
				...(slide.overlayAt ? { overlayAt: slide.overlayAt } : {}),
			});
			return;
		}
		if (slide.format === "video_and_image") {
			const video = needVideo();
			const image = needImage();
			const values: Record<string, string> = { CLIP_SRC: video, MEDIA: image };
			if (slide.title) values.TITLE = slide.title;
			push({ kind: "video_and_image", values, ...videoTiming(slide), ...assetBinding() });
			return;
		}
		const url = needVideo();
		const values: Record<string, string> = { CLIP_SRC: url };
		if (slide.title) values.TITLE = slide.title;
		// `fit: contain` shows the whole frame (a phone clip on a wide slide).
		const fitted = slide.fit === "contain";
		push({
			kind: fitted
				? slide.title
					? "fitted_media_title"
					: "fitted_media"
				: slide.title
					? "footage_title"
					: "footage",
			values,
			...videoTiming(slide),
		});
	});
	backdropTextScenes(scenes, sceneSlide, slides);
	return { scenes, pending };
}

/** Formats whose picture is a still the deck can reuse behind its text slides. */
const PICTURE_FORMATS = new Set<SlideFormat>(["text_and_image", "full_image", "video_and_image"]);

/** True when the scene shows a picture or footage of its own. */
export function sceneHasVisual(scene: ComposeScene): boolean {
	return Object.entries(scene.values).some(
		([key, value]) =>
			key !== "AI_VOICEOVER" &&
			key !== "AI_VOICE" &&
			(Array.isArray(value) ? value : [value]).some((v) => /^(https?:|data:|blob:)/.test(String(v).trim())),
	);
}

/**
 * Every slide gets a visual: a text-only scene takes the nearest picture in
 * the deck as a dimmed, slowly pushed backdrop. A deck with no pictures is
 * left on its plates.
 */
export function backdropTextScenes(
	scenes: ComposeScene[],
	sceneSlide: number[],
	slides: SlidePlanItem[],
): void {
	const pictures = slides
		.map((slide, index) => ({ index, src: slide.mediaUrl ?? "" }))
		.filter((p) => p.src && PICTURE_FORMATS.has(slides[p.index].format));
	if (pictures.length === 0) return;
	scenes.forEach((scene, i) => {
		if (scene.backdrop || sceneHasVisual(scene)) return;
		const at = sceneSlide[i] ?? i;
		let best = pictures[0];
		for (const p of pictures) {
			if (Math.abs(p.index - at) < Math.abs(best.index - at)) best = p;
		}
		scene.backdrop = { src: best.src, dim: 0.65 };
	});
}

/** The transition a slideshow builds with: the one asked for, else a crossfade. */
export function slidePlanTransition(value: unknown): SceneTransition {
	return value === "cut" || value === "dipToBlack" || value === "crossfade" ? value : "crossfade";
}
