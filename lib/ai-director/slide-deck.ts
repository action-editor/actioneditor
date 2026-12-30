/**
 * A slideshow written in three passes, so the model holds one job at a time:
 * an outline sized to the length the user asked for, then each slide on its
 * own, then an editor pass over the whole deck that orders it and decides
 * where pictures, source clips, and short AI videos go.
 * The result is slide_plan's slides; the plan is still shown before it builds.
 */

import {
	AI_VIDEO_SECONDS,
	formatOf,
	type SlideFormat,
	type SlidePlanItem,
	slideSeconds,
} from "@/lib/template/components/slide-plan";
import { directorMediaKind, type DirectorClipFile } from "./clip-sources";
import { heuristicSlidesFromText } from "./deck-length";
import { asksHow } from "./phrasing";
import {
	OUTLINE_SCHEMA,
	reviewSchema,
	SHOT_SCHEMA,
	validateOutline,
	validateReview,
	validateShot,
} from "./storyboard-schema";
import {
	completeStructuredWith,
	parseLooseJson,
	type StructuredCompleteOpts,
	StructuredOutputError,
} from "./structured";

export interface DeckCompleteOpts {
	prompt: string;
	systemPrompt: string;
	maxTokens: number;
	temperature: number;
	/** JSON Schema the decoder holds the reply to. */
	schema?: Record<string, unknown>;
	/** Set when the writer gives up on the deck, so sibling asks stop polling. */
	signal?: AbortSignal;
}

/**
 * Who is writing. The box runs every pass. A 4B on WebGPU runs every pass
 * with a smaller AI-shot budget. A 4B on the CPU skips the review pass (two
 * to five tokens a second) and lets deterministic rules place the media; the
 * user edits the rest in the card.
 */
export type DeckProfile = "box" | "gpu4b" | "cpu4b";

export interface DeckWord {
	text: string;
	start: number;
	end: number;
}

export interface DeckTranscript {
	words: DeckWord[];
	durationSec?: number;
}

export interface DeckLine {
	start: number;
	end: number;
	text: string;
}

export interface DeckSource {
	letter: string;
	file: DirectorClipFile;
	kind: "video" | "image" | "text";
	lines: DeckLine[];
	durationSec: number;
	/** A text source's body: a web page, a feed item, a PDF, pasted notes. */
	text?: string;
}

/** A page, feed item, document, or pasted text the deck is written from. */
export interface DeckTextSource {
	title: string;
	text: string;
	url?: string;
	/** Pictures on the page. Each becomes an image source the review can place. */
	imageUrls?: string[];
}

export interface WrittenSlide {
	id: number;
	point: string;
	title: string;
	lines: string[];
	spoken: string;
	visual: string;
	/** A big number worth a stat slide. */
	stat?: string;
}

/** One slide_plan row. */
export type DeckSlide = Omit<SlidePlanItem, "lines"> & { lines: string[] };

/** How long the deck should run and what that means per slide. */
export interface DeckBudget {
	targetSeconds: number;
	count: number;
	/** Words the voice says on one narrated slide. */
	spokenWords: number;
	/** Seconds of source clips the whole deck may use. */
	clipSeconds: number;
	maxClips: number;
	/** AI video shots the deck may ask for. A Wan hop is minutes of GPU time. */
	maxAiShots: number;
}

/** How a mode bends the clip rules. Slideshows keep the defaults. */
export interface DeckClipRules {
	/** Two source clips may sit next to each other. */
	adjacentClips?: boolean;
	/** Seconds two spans of one file keep between them. 0 lets them touch. */
	gapSeconds?: number;
	maxClipSeconds?: number;
	/** Source files the review may draw from. Default 6. */
	maxSources?: number;
}

export interface SlideDeck {
	title: string;
	slides: DeckSlide[];
	written: WrittenSlide[];
	budget: DeckBudget;
	estimatedSeconds: number;
	profile: DeckProfile;
	/** Whether a model arranged the media or the deterministic rules did. */
	review: "model" | "heuristic";
}

export const DECK_OUTLINE_TOKENS = 700;
export const DECK_SLIDE_TOKENS = 450;
export const DECK_REVIEW_TOKENS = 900;
export const DEFAULT_DECK_SECONDS = 60;
const SECONDS_PER_SLIDE = 9;
const WORDS_PER_SECOND = 2.5;
const SOURCE_TEXT_LIMIT = 2600;
/** Clips from one video keep at least this much of it between them. */
const CLIP_GAP_SECONDS = 3;
const MAX_CLIP_SECONDS = 60;
/** An AI shot is five seconds, so its line has to fit inside it. */
const SHOT_WORDS = 14;

const OUTLINE_SYSTEM =
	"You plan short narrated slideshows for social video. Reply with JSON only. No prose and no code fence.";

const SLIDE_SYSTEM =
	"You write one slide of a narrated slideshow. Reply with JSON only. No prose and no code fence.";

const REVIEW_SYSTEM =
	"You are the editor of a narrated slideshow. You order the slides and decide where pictures, video clips, and short AI videos go. Reply with JSON only. No prose and no code fence.";

/**
 * A slideshow request the deck writer takes. A website or feed goes through its
 * tools first, unless its text is already in hand as a text source.
 */
export function wantsSlideDeck(
	request: string,
	transcript?: string,
	opts?: { textSources?: boolean },
): boolean {
	if (transcript?.trim()) return false;
	if (!opts?.textSources && /https?:\/\//i.test(request)) return false;
	return /\b(slide\s*shows?|slideshows?|slides|slide deck|deck)\b/i.test(request);
}

/**
 * A request for a new slideshow ("make a slideshow from my notes", "turn this
 * into a slide deck"), not an edit to slides already made ("change slide 3",
 * "add a slide") nor a PowerPoint import. The tab Director (agent-loop.ts)
 * sends it straight to editor_make_slideshow.
 */
export function wantsNewSlideshow(request: string): boolean {
	const text = request.trim();
	if (!text || /\.pptx?\b|powerpoint/i.test(text)) return false;
	// "How do I make a slideshow?" is answered, not made.
	if (asksHow(text)) return false;
	if (/\b(?:slide|scene)\s*#?\d+\b|\b(?:this|that|the|current|each|every|all)\s+slides?\b|\b(?:add|remove|delete|edit|change|move|another|next|last|first)\s+(?:a\s+|the\s+)?slides?\b/i.test(text)) return false;
	return /\b(?:make|create|build|turn|generate|write|put together|give me|want|need|draft|design)\b[\s\S]{0,60}\b(?:slide\s*shows?|slideshows?|slide decks?|decks?|slides)\b/i.test(text);
}

const NUMBER_WORDS: Record<string, number> = {
	a: 1,
	an: 1,
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	ten: 10,
	fifteen: 15,
	twenty: 20,
	thirty: 30,
	forty: 40,
	"forty-five": 45,
	fifty: 50,
	sixty: 60,
	ninety: 90,
};

/** "30-second", "1 minute", "2 min", "90s", "1:30", "half a minute". Null when none is said. */
export function deckTargetSeconds(text: string): number | null {
	const t = text.toLowerCase();
	const clamp = (n: number) => Math.round(Math.min(600, Math.max(15, n)));
	if (/\bhalf (?:a )?minute\b/.test(t)) return 30;
	const clockMatch = /\b(\d{1,2}):([0-5]\d)\b/.exec(t);
	if (clockMatch) return clamp(Number(clockMatch[1]) * 60 + Number(clockMatch[2]));
	const num = "(\\d+(?:\\.\\d+)?|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|forty-five|fifty|sixty|ninety)";
	const value = (raw: string) => (raw in NUMBER_WORDS ? NUMBER_WORDS[raw] : Number(raw));
	const minutes = new RegExp(`\\b${num}(?:\\s*(?:and a half|½))?\\s*-?\\s*(?:minutes?|mins?)\\b`).exec(t);
	if (minutes) {
		const tail = t.slice(minutes.index + minutes[0].length);
		const half = /and a half|½/.test(minutes[0]) || /^\s*and a half\b/.test(tail) ? 0.5 : 0;
		return clamp((value(minutes[1]) + half) * 60);
	}
	const secs = new RegExp(`\\b${num}\\s*-?\\s*(?:seconds?|secs?|s)\\b`).exec(t);
	if (secs) return clamp(value(secs[1]));
	return null;
}

/** The user's answer to "how long?". A bare number under 6 is minutes. */
export function deckLengthFromAnswer(answer: string): number {
	const said = deckTargetSeconds(answer);
	if (said) return said;
	const bare = /^\s*(\d{1,3})\s*$/.exec(answer);
	if (bare) {
		const n = Number(bare[1]);
		return Math.min(600, Math.max(15, n < 6 ? n * 60 : n));
	}
	if (/\b(short|quick|brief)\b/i.test(answer)) return 30;
	if (/\b(long|longer|detailed|in-depth)\b/i.test(answer)) return 120;
	return DEFAULT_DECK_SECONDS;
}

/** "5 slides" wins. Otherwise about nine seconds a slide. */
export function deckBudget(
	request: string,
	targetSeconds: number,
	profile: DeckProfile = "box",
): DeckBudget {
	const said = /\b(\d{1,2})\s*(?:-|\s)?\s*slides?\b/i.exec(request);
	const count = Math.min(
		12,
		Math.max(3, said ? Number(said[1]) : Math.round(targetSeconds / SECONDS_PER_SLIDE)),
	);
	const perSlide = targetSeconds / count;
	const aiShotCap = profile === "box" ? 4 : profile === "gpu4b" ? 2 : 0;
	return {
		targetSeconds,
		count,
		spokenWords: Math.min(45, Math.max(8, Math.round((perSlide - 0.4) * WORDS_PER_SECOND))),
		clipSeconds: Math.round(targetSeconds * 0.4),
		maxClips: Math.min(4, Math.max(1, Math.round(targetSeconds / 25))),
		maxAiShots: Math.min(aiShotCap, Math.floor(count / 2)),
	};
}

export const DECK_LENGTH_MARKER = "SLIDESHOW WAITING FOR LENGTH:";

export const DECK_LENGTH_QUESTION =
	"How long should the video be? For example 30 seconds, 60 seconds, or 2 minutes.";

/** Notes for the turn that answers the length question. */
export function deckLengthNotes(request: string): string {
	return `${DECK_LENGTH_MARKER} ${request.replace(/\s+/g, " ").trim()}`;
}

/** The slideshow request waiting on its length, if this turn answers it. */
export function pendingDeckRequest(transcript?: string): string | null {
	if (!transcript) return null;
	const at = transcript.lastIndexOf(DECK_LENGTH_MARKER);
	if (at < 0) return null;
	const rest = transcript.slice(at + DECK_LENGTH_MARKER.length).split("\n")[0].trim();
	return rest || null;
}

/** First JSON object or array in a reply. Fences, prose, and trailing commas are tolerated. */
export const parseDeckJson = parseLooseJson;

function str(value: unknown, max: number): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Words grouped into sentences with their times, so a clip can start and end on one.
 * Unpunctuated speech breaks at a pause instead of mid-thought. */
export function deckLinesFromWords(words: DeckWord[]): DeckLine[] {
	const lines: DeckLine[] = [];
	let current: DeckWord[] = [];
	const flush = () => {
		if (current.length === 0) return;
		const start = current[0].start;
		lines.push({
			start,
			end: Math.max(start, ...current.map((w) => w.end)),
			text: current.map((w) => w.text.trim()).filter(Boolean).join(" "),
		});
		current = [];
	};
	const timed = words.filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end));
	for (let i = 0; i < timed.length; i++) {
		const word = timed[i];
		const prev = current[current.length - 1];
		if (prev && word.start - prev.end > 1.2) flush();
		current.push(word);
		const next = timed[i + 1];
		const pause = next ? next.start - word.end : Number.POSITIVE_INFINITY;
		if (
			/[.!?]["')\]]?$/.test(word.text.trim()) ||
			(current.length >= 14 && pause >= 0.45) ||
			current.length >= 45
		) {
			flush();
		}
	}
	flush();
	return lines;
}

/**
 * Videos with transcript lines, images, and text sources (a page, a feed item,
 * pasted notes). Audio and binary documents are left out.
 */
export async function loadDeckSources(
	files: DirectorClipFile[],
	loadTranscript: (file: DirectorClipFile) => Promise<DeckTranscript | null>,
	texts: DeckTextSource[] = [],
	maxSources = 6,
): Promise<DeckSource[]> {
	const usable = files.filter((file) => file.url);
	const out: DeckSource[] = [];
	const letter = () => String.fromCharCode(65 + out.length);
	for (const block of texts.slice(0, 4)) {
		const body = block.text.replace(/\s+/g, " ").trim();
		if (!body) continue;
		out.push({
			letter: letter(),
			file: { fileId: block.url ?? block.title, provider: "Text", name: block.title, url: block.url },
			kind: "text",
			lines: [],
			durationSec: 0,
			text: body.slice(0, TEXT_SOURCE_LIMIT),
		});
		for (const url of (block.imageUrls ?? []).slice(0, 4)) {
			if (out.length >= maxSources + 4) break;
			out.push({
				letter: letter(),
				file: { fileId: url, provider: "Text", name: url.split("/").pop() ?? "image", url, contentType: "image/*" },
				kind: "image",
				lines: [],
				durationSec: 0,
			});
		}
	}
	for (const file of usable.slice(0, maxSources)) {
		const kind = directorMediaKind(file);
		if (kind !== "video" && kind !== "image") continue;
		let lines: DeckLine[] = [];
		let durationSec = 0;
		if (kind === "video") {
			const transcript = await loadTranscript(file).catch(() => null);
			lines = deckLinesFromWords(transcript?.words ?? []);
			durationSec =
				transcript?.durationSec || (lines.length ? lines[lines.length - 1].end : 0);
		}
		out.push({
			letter: letter(),
			file,
			kind,
			lines,
			durationSec,
		});
	}
	return out;
}

/** Characters of a text source the writer sees. */
const TEXT_SOURCE_LIMIT = 6000;

function sourceText(source: DeckSource, limit = SOURCE_TEXT_LIMIT): string {
	if (source.kind === "image") return `${source.letter}. image "${source.file.name}"`;
	if (source.kind === "text") return `${source.letter}. text "${source.file.name}"`;
	const head = `${source.letter}. video "${source.file.name}" (${clock(source.durationSec)})`;
	if (source.lines.length === 0) return `${head}\n(no transcript)`;
	let body = "";
	for (const line of source.lines) {
		const row = `[${line.start.toFixed(1)}-${line.end.toFixed(1)}] ${line.text}\n`;
		if (body.length + row.length > limit) break;
		body += row;
	}
	return `${head}\n${body.trimEnd()}`;
}

/**
 * Transcript characters the review prompt gives to all its videos together.
 * The question queue refuses a prompt over 12,000 characters; the deck JSON
 * and the rules take about 4,000 of that.
 */
const REVIEW_SOURCES_BUDGET = 6_500;

function sourceGist(sources: DeckSource[], limit: number): string {
	const said = sources
		.filter((s) => (s.kind === "video" && s.lines.length > 0) || (s.kind === "text" && s.text))
		.map((s) =>
			s.kind === "text"
				? `"${s.file.name}": ${(s.text ?? "").slice(0, Math.max(limit, 1500))}`
				: `"${s.file.name}": ${s.lines.map((l) => l.text).join(" ").slice(0, limit)}`,
		);
	return said.length ? said.join("\n") : "";
}

const STAY_ON_SOURCE =
	"Build on what the sources say: their claims, their words, and their examples. Do not add ideas they do not support.";

/**
 * Whether the sources are the subject of the deck or only material in reach.
 * Files the user picked, and text they brought (a page, a paste), are the
 * subject: the writer stays on them. Files that were only selected on the
 * pipeline are material: the REQUEST is the subject, and the outline, the
 * slides, and the review are all written without them, so a pipeline full
 * of unrelated videos never steers the deck or pads the prompt. A request
 * that points at their footage ("from my videos") makes pipeline files the
 * subject. With no files at all the request is the whole brief, and nothing
 * asks for a file.
 */
export type SourceStance = "subject" | "material";

const FOOTAGE_REFERENCE =
	/\b(my|our|this|that|these|those) (videos?|clips?|footage|recordings?|sources?|files?|transcripts?)\b|\bfrom (the |my |our )?(sources?|footage|videos?|clips?|files?)\b/i;

export function sourceStance(
	request: string,
	filesFrom: "picked" | "pipeline" | "none" | undefined,
): SourceStance {
	if (filesFrom !== "pipeline") return "subject";
	return FOOTAGE_REFERENCE.test(request) ? "subject" : "material";
}

/** The sources the writer and the review see. Pipeline videos that are only material stay out. */
export function writerSources(sources: DeckSource[], stance: SourceStance): DeckSource[] {
	return stance === "material" ? sources.filter((s) => s.kind !== "video") : sources;
}

export function buildDeckOutlinePrompt(opts: {
	request: string;
	budget: DeckBudget;
	sources: DeckSource[];
}): string {
	const gist = sourceGist(opts.sources, 900);
	const said = gist ? `\nWHAT THE SOURCES SAY:\n${gist}\n${STAY_ON_SOURCE}\n` : "";
	return `REQUEST: ${opts.request.trim()}
LENGTH: about ${opts.budget.targetSeconds} seconds.
${said}
Plan ${opts.budget.count} slides that tell this in order. Open on a hook, give each slide one idea, and end with one clear next step.
Reply with JSON only:
{"title":"deck title","slides":[{"id":1,"point":"the one idea this slide gets across"}]}`;
}

export function buildDeckSlidePrompt(opts: {
	title: string;
	points: string[];
	index: number;
	spokenWords?: number;
	gist?: string;
}): string {
	const outline = opts.points
		.map((point, i) => `${i + 1}. ${point}${i === opts.index ? "   <- this slide" : ""}`)
		.join("\n");
	const words = opts.spokenWords ?? 30;
	const source = opts.gist ? `\nSOURCES SAY:\n${opts.gist}\n${STAY_ON_SOURCE}\n` : "";
	return `DECK: ${opts.title}
OUTLINE:
${outline}
${source}
Write slide ${opts.index + 1} of ${opts.points.length}: ${opts.points[opts.index]}
Do not repeat what the other slides cover.
Reply with JSON only:
{"title":"up to 6 words","lines":["up to 4 short lines, 8 words or fewer each"],"spoken":"about ${words} words the voice says. Explain more than the lines and do not read them out.","visual":"one picture or short moving shot that would make this point, in one sentence","stat":"the one big number this slide turns on, like 42% or $1.2M, or null"}`;
}

/** The formats a review may hand out for these sources. Clip formats need a transcribed video. */
export function deckReviewFormats(sources: DeckSource[]): SlideFormat[] {
	const videos = sources.some((s) => s.kind === "video" && s.lines.length > 0);
	const base: SlideFormat[] = [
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
		"ai_video",
		"text_and_video",
		"video_and_image",
		"cta",
	];
	return videos ? [...base, "clip", "lower_third"] : base;
}

export function buildDeckReviewPrompt(opts: {
	request: string;
	written: WrittenSlide[];
	sources: DeckSource[];
	budget?: DeckBudget;
	rules?: DeckClipRules;
}): string {
	const budget = opts.budget ?? deckBudget(opts.request, DEFAULT_DECK_SECONDS);
	const deck = opts.written.map((s) => ({
		id: s.id,
		title: s.title,
		lines: s.lines,
		visual: s.visual,
		...(s.stat ? { stat: s.stat } : {}),
	}));
	const videos = opts.sources.filter((s) => s.kind === "video" && s.lines.length > 0);
	const images = opts.sources.filter((s) => s.kind === "image");
	// The whole prompt has to fit the question queue's cap, so the transcripts
	// share one budget instead of each taking SOURCE_TEXT_LIMIT.
	const perVideo = Math.min(
		SOURCE_TEXT_LIMIT,
		Math.floor(REVIEW_SOURCES_BUDGET / Math.max(1, videos.length)),
	);
	const sources = opts.sources.length
		? `\nSOURCES (times are seconds):\n${opts.sources.map((s) => sourceText(s, perVideo)).join("\n\n")}\n`
		: "";
	const perSlide = Math.round(budget.targetSeconds / budget.count);
	const rulesIn = opts.rules ?? {};
	const formats = [
		'"title" (the opener: title and one line)',
		'"section" (a chapter title on its own)',
		'"bullets" (a short list)',
		'"title_body" (a title over one paragraph)',
		'"two_column" (two ideas side by side, lines 1-2 left and 3-4 right)',
		'"quote" (the first line as a quotation, the title as who said it)',
		'"stat" (one big number with its label; the slide needs a "stat" like 42%)',
		'"three_up" (three short items in cards; needs 3 lines)',
		'"text_and_image" (the lines beside a picture)',
		'"full_image" (one striking picture under the title)',
		`"ai_video" (a ${AI_VIDEO_SECONDS}-second AI shot that fills the slide, for a moment that needs motion)`,
		`"text_and_video" (the lines beside ${videos.length ? "a source clip or an" : "an"} AI shot)`,
		`"video_and_image" (${videos.length ? "a source clip or an" : "an"} AI shot next to a picture)`,
		'"cta" (the closing ask; usually the last slide)',
		...(videos.length
			? [
					'"clip" (a moment from a source video that fills the slide, in the speaker\'s own words)',
					'"lower_third" (a source clip with the title and a line as a name card over it)',
				]
			: []),
	].join(", ");
	const clipRule = rulesIn.adjacentClips
		? "- Clips may follow one another. Never use two stretches of the same video that overlap."
		: "- Never put two source clips on slides next to each other. Never use two stretches of the same video that touch or overlap; leave a gap between them.";
	const aiRule =
		budget.maxAiShots <= 0
			? "- Do not ask for an AI shot in this deck; use pictures instead."
			: `- Use at most ${budget.maxAiShots} AI shot${budget.maxAiShots === 1 ? "" : "s"} in the whole deck. For an AI shot, set "video": "ai"; the slide's own visual becomes the shot. Add "say": the line the voice says over the shot, 12 words or fewer, so it fits in ${AI_VIDEO_SECONDS} seconds.`;
	const rules = [
		`- The video should run about ${budget.targetSeconds} seconds. A narrated slide runs about ${perSlide} seconds, a source clip runs as long as its span, and an AI shot runs ${AI_VIDEO_SECONDS} seconds.`,
		"- Order the slides so the deck opens on a hook and ends on the next step. Leave out a slide that repeats another.",
		`- Pick a format for each slide: ${formats}.`,
		...(videos.length
			? [
					`- A source clip (format "clip" or "lower_third", or "video" set to a SOURCES video letter) starts at the start of a SOURCES line and ends at the end of one, so the thought is complete. Use the times shown. Use at most ${budget.maxClips} clips and about ${budget.clipSeconds} seconds of clips in total, only where the speaker says that slide's point.`,
					clipRule,
				]
			: []),
		aiRule,
		`- For a picture, set "image": "ai"; the slide's own visual becomes the picture${images.length ? '. Or set "image" to a SOURCES image letter' : ""}.`,
		"- Give a picture, a clip, or an AI shot to at least half of the slides.",
	].join("\n");
	const example = videos.length
		? `{"slides":[{"id":2,"format":"clip","video":"${videos[0].letter}","fromSec":12.0,"toSec":31.5},{"id":1,"format":"text_and_image","image":"ai"},{"id":3,"format":"ai_video","video":"ai","say":"..."},{"id":4,"format":"text_and_video","video":"ai","say":"..."}]}`
		: `{"slides":[{"id":1,"format":"text_and_image","image":"ai"},{"id":2,"format":"ai_video","video":"ai","say":"..."},{"id":3,"format":"bullets"}]}`;
	return `REQUEST: ${opts.request.trim()}

DECK:
${JSON.stringify(deck)}
${sources}
Organize the deck:
${rules}
List the slides in playing order. Reply with JSON only:
${example}`;
}

/** The outline, read through the schema validator and cut to the budget. */
function readOutline(raw: unknown, count: number): { title: string; points: string[] } {
	const rows = Array.isArray(raw) ? { slides: raw } : raw;
	const outline = validateOutline(rows, 2);
	return {
		title: outline.title,
		points: outline.points.map((p) => p.point).slice(0, Math.max(count, 3) + 2),
	};
}

/** One written slide, read through the schema validator. The point fills what the model left out. */
function readSlide(raw: unknown, id: number, point: string): WrittenSlide {
	const shot = validateShot(raw);
	return {
		id,
		point,
		title: shot.title || point.split(/[.:;]/)[0].slice(0, 60),
		lines: shot.lines.length ? shot.lines : [point.slice(0, 80)],
		spoken: shot.spoken,
		visual: shot.visual,
		...(shot.stat ? { stat: shot.stat } : {}),
	};
}

/** The slide the deck gets when the writer could not produce one: the point, said plainly. */
function slideFromPoint(id: number, point: string): WrittenSlide {
	return {
		id,
		point,
		title: point.split(/[.:;]/)[0].slice(0, 60),
		lines: [point.slice(0, 80)],
		spoken: point,
		visual: "",
	};
}

/**
 * Snaps a requested span to whole transcript lines so the thought is complete.
 * Clips shorter than 4 seconds or longer than `maxDurationSec` are refused.
 */
export function snapClip(
	source: DeckSource,
	fromSec: number,
	toSec: number,
	maxDurationSec = MAX_CLIP_SECONDS,
): { fromSec: number; toSec: number } | null {
	if (!source.lines.length || !(toSec > fromSec)) return null;
	const startLine = source.lines.reduce((best, line) =>
		Math.abs(line.start - fromSec) < Math.abs(best.start - fromSec) ? line : best,
	);
	const endLine = source.lines.reduce((best, line) =>
		Math.abs(line.end - toSec) < Math.abs(best.end - toSec) ? line : best,
	);
	const from = Math.round(startLine.start * 10) / 10;
	const to = Math.round(endLine.end * 10) / 10;
	const length = to - from;
	if (length < 4 || length > maxDurationSec) return null;
	return { fromSec: from, toSec: to };
}

/** The first number-like token in a slide, for a stat slide the writer did not mark. */
function statOf(slide: WrittenSlide): string | undefined {
	if (slide.stat) return slide.stat.slice(0, 24);
	const text = [...slide.lines, slide.title, slide.spoken].join(" ");
	const hit = /(?:[$€£]\s?)?\d[\d,.]*\s?(?:%|x|k|m|b|million|billion|percent)?/i.exec(text);
	return hit?.[0]?.trim().slice(0, 24) || undefined;
}

/** A line short enough to say over one AI shot, or none. */
function shotLine(spoken: string): string | undefined {
	const words = spoken.split(/\s+/).filter(Boolean);
	if (words.length && words.length <= SHOT_WORDS) return spoken;
	const first = spoken.split(/(?<=[.!?])\s+/)[0] ?? "";
	return first && first.split(/\s+/).length <= SHOT_WORDS ? first : undefined;
}

function pictureSlide(slide: WrittenSlide, format: "text_and_image" | "full_image", prompt?: string): DeckSlide {
	return {
		format,
		title: slide.title,
		lines: format === "full_image" ? slide.lines.slice(0, 1) : slide.lines,
		spoken: slide.spoken || undefined,
		imageFrom: "ai",
		imagePrompt: (prompt || slide.visual || slide.title).slice(0, 400),
	};
}

function isSourceClip(slide: DeckSlide | undefined): boolean {
	return Boolean(slide?.videoUrl && slide.videoFrom === "source");
}

/** A text slide in the format the review chose, with the lines that format can show. */
function textSlide(slide: WrittenSlide, format: SlideFormat): DeckSlide {
	const spoken = slide.spoken || undefined;
	switch (format) {
		case "title":
			return { format, title: slide.title, lines: slide.lines.slice(0, 1), spoken };
		case "section":
			return { format, title: slide.title, lines: [], spoken };
		case "stat": {
			const stat = statOf(slide);
			if (!stat) return { format: "bullets", title: slide.title, lines: slide.lines, spoken };
			return { format, title: slide.title, lines: slide.lines.slice(0, 2), spoken, stat };
		}
		case "quote":
			return { format, title: slide.title, lines: slide.lines.slice(0, 1), spoken };
		case "two_column":
			return slide.lines.length >= 2
				? { format, title: slide.title, lines: slide.lines.slice(0, 4), spoken }
				: { format: "bullets", title: slide.title, lines: slide.lines, spoken };
		case "three_up":
			return slide.lines.length >= 3
				? { format, title: slide.title, lines: slide.lines.slice(0, 3), spoken }
				: { format: "bullets", title: slide.title, lines: slide.lines, spoken };
		case "title_body":
		case "cta":
			return { format, title: slide.title, lines: slide.lines, spoken };
		default:
			return { format: "bullets", title: slide.title, lines: slide.lines, spoken };
	}
}

/** The deterministic editor pass: the written order, a picture on every other slide, a stat where the writer found a number, and a closing ask. */
export function heuristicReview(written: WrittenSlide[], budget?: DeckBudget): DeckSlide[] {
	const slides = written.slice(0, 12);
	return slides.map((slide, index) => {
		if (slide.stat) return textSlide(slide, "stat");
		if (index === slides.length - 1 && slides.length >= 4 && budget) return textSlide(slide, "cta");
		return index % 2 === 1 && slide.visual ? pictureSlide(slide, "text_and_image") : textSlide(slide, "bullets");
	});
}

/**
 * Applies the editor pass. A slide it skipped stays out; a clip that breaks a
 * rule becomes a picture; an AI shot past the budget becomes a picture too.
 * `rules` bends the clip rules for clip mode.
 */
export function mergeDeckReview(
	written: WrittenSlide[],
	review: unknown,
	sources: DeckSource[],
	budget: DeckBudget = deckBudget("", DEFAULT_DECK_SECONDS),
	rules: DeckClipRules = {},
): DeckSlide[] {
	const rec = (review && typeof review === "object" ? review : {}) as Record<string, unknown>;
	const rows = Array.isArray(rec.slides) ? rec.slides : Array.isArray(review) ? review : [];
	const byId = new Map(written.map((slide) => [slide.id, slide]));
	const used = new Set<number>();
	const spans: Array<{ url: string; fromSec: number; toSec: number }> = [];
	const out: DeckSlide[] = [];
	const gap = rules.gapSeconds ?? CLIP_GAP_SECONDS;
	const maxClipSeconds = rules.maxClipSeconds ?? MAX_CLIP_SECONDS;
	let aiShots = 0;

	const sourceClip = (item: Record<string, unknown>) => {
		if (spans.length >= budget.maxClips) return null;
		if (!rules.adjacentClips && isSourceClip(out[out.length - 1])) return null;
		const letter = str(item.video ?? item.source, 4).toUpperCase();
		const source = sources.find((s) => s.letter === letter && s.kind === "video");
		if (!source?.file.url) return null;
		const span = snapClip(source, Number(item.fromSec), Number(item.toSec), maxClipSeconds);
		if (!span) return null;
		const url = source.file.url;
		const clash = spans.some(
			(s) => s.url === url && span.fromSec < s.toSec + gap && span.toSec > s.fromSec - gap,
		);
		if (clash) return null;
		spans.push({ url, ...span });
		return { videoFrom: "source" as const, videoUrl: url, ...span };
	};

	const image = (item: Record<string, unknown>, slide: WrittenSlide) => {
		const pick = str(item.image ?? item.imageFrom, 8);
		const source = sources.find((s) => s.kind === "image" && s.letter === pick.toUpperCase());
		if (source?.file.url) return { imageFrom: "source" as const, mediaUrl: source.file.url };
		return {
			imageFrom: "ai" as const,
			imagePrompt: (str(item.imagePrompt, 400) || slide.visual || slide.title).slice(0, 400),
		};
	};

	const aiShot = (item: Record<string, unknown>, slide: WrittenSlide) => {
		if (aiShots >= budget.maxAiShots) return null;
		aiShots++;
		return {
			videoFrom: "ai" as const,
			videoPrompt: (str(item.videoPrompt, 400) || slide.visual || slide.title).slice(0, 400),
		};
	};

	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const item = row as Record<string, unknown>;
		const slide = byId.get(Number(item.id));
		if (!slide || used.has(slide.id)) continue;
		used.add(slide.id);
		const format = formatOf(item.format) ?? "bullets";
		const wantsAi = str(item.video, 4).toLowerCase() === "ai";

		if (format === "clip" || format === "lower_third" || format === "video") {
			const clip = sourceClip(item);
			if (!clip) {
				out.push(pictureSlide(slide, "text_and_image"));
			} else if (format === "lower_third") {
				out.push({ format, title: slide.title, lines: slide.lines.slice(0, 1), ...clip });
			} else {
				out.push({ format: "clip", title: slide.title, lines: [], ...clip });
			}
			continue;
		}
		const said = shotLine(str(item.say, 200)) ?? shotLine(slide.spoken);
		if (format === "ai_video") {
			const shot = aiShot(item, slide);
			if (!shot) {
				out.push(pictureSlide(slide, "full_image", str(item.videoPrompt, 400)));
				continue;
			}
			out.push({ format: "ai_video", title: slide.title, lines: [], spoken: said, ...shot });
			continue;
		}
		if (format === "text_and_video" || format === "video_and_image") {
			const video = wantsAi ? aiShot(item, slide) : sourceClip(item);
			if (!video) {
				out.push(pictureSlide(slide, "text_and_image", str(item.imagePrompt, 400)));
				continue;
			}
			const spoken = video.videoFrom === "ai" ? said : undefined;
			out.push({
				format,
				title: slide.title,
				lines: format === "text_and_video" ? slide.lines : [],
				spoken,
				...video,
				...(format === "video_and_image" ? image(item, slide) : {}),
			});
			continue;
		}
		if (format === "text_and_image" || format === "full_image") {
			out.push({
				format,
				title: slide.title,
				lines: format === "full_image" ? slide.lines.slice(0, 1) : slide.lines,
				spoken: slide.spoken || undefined,
				...image(item, slide),
			});
			continue;
		}
		out.push(textSlide(slide, format));
	}
	if (out.length >= Math.min(3, written.length)) return out.slice(0, 12);
	return heuristicReview(written);
}

const EXPLAIN = { mode: "explain" as const, karaoke: true };

/** Seconds the deck plays before the real voice is measured. */
export function deckSeconds(slides: DeckSlide[]): number {
	return slides.reduce((sum, slide) => sum + slideSeconds(slide, EXPLAIN), 0);
}

function slideWhat(slide: DeckSlide): string {
	const span =
		slide.fromSec != null && slide.toSec != null
			? ` ${clock(slide.fromSec)}-${clock(slide.toSec)}`
			: "";
	const picture = slide.imageFrom === "source" ? "a picture from sources" : `an AI picture: ${(slide.imagePrompt ?? "").slice(0, 80)}`;
	const moving = slide.videoFrom === "ai" ? `a ${AI_VIDEO_SECONDS}s AI shot: ${(slide.videoPrompt ?? "").slice(0, 80)}` : `a source clip${span}`;
	switch (slide.format) {
		case "bullets":
			return "text";
		case "clip":
		case "video":
			return `source clip${span}`;
		case "ai_video":
			return moving;
		case "text_and_video":
			return `text beside ${moving}`;
		case "video_and_image":
			return `${moving}, beside ${picture}`;
		case "full_image":
			return `full ${picture.replace(/^an? /, "")}`;
		default:
			return `text beside ${picture}`;
	}
}

/** One line per slide with its seconds. The model reads this instead of the whole deck. */
export function deckSummary(slides: DeckSlide[]): string {
	const rows = slides.map(
		(slide, index) =>
			`${index + 1}. ${slide.title} — ${slideWhat(slide)} (~${Math.round(slideSeconds(slide, EXPLAIN))}s)`,
	);
	return `${rows.join("\n")}\nLength: about ${clock(deckSeconds(slides))}`;
}

/** Notes the next turn reads. The deck itself stays in the saved draft. */
export function deckDraftNotes(slides: DeckSlide[]): string {
	return `SLIDE DRAFT (not built yet):\n${deckSummary(slides)}\nTo build it after they agree, call slide_plan with commit true, their voiceId, and no slides. The saved draft is used. To change slides, pass only those slides, each with its index (1 is the first slide).`;
}

export const DECK_PRESENT_SYSTEM = `You are the AI Director inside Action Editor. A slideshow plan was just drafted for the user. In plain, friendly words, describe it in 2 to 4 sentences: the arc, how long it runs, which slides use a clip from their own videos, and which use an AI picture or a short AI video. Then ask exactly one question. If they have not chosen a voice, ask whether an AI voice or their cloned voice should explain more than the lines, with karaoke highlighting each spoken word. Otherwise, if BRAND is none, ask about a logo (they can skip). No tool lines. Do not list file names.`;

export function buildDeckPresentPrompt(opts: {
	request: string;
	title: string;
	slides: DeckSlide[];
	brand?: string;
	targetSeconds?: number;
}): string {
	const brand = opts.brand?.trim() ? `\n${opts.brand.trim()}\n` : "";
	const asked = opts.targetSeconds ? `\nThey asked for about ${clock(opts.targetSeconds)}.` : "";
	return `USER: ${opts.request.trim()}${asked}
${brand}
PLAN "${opts.title}":
${deckSummary(opts.slides)}`;
}

/** The brand block TourHub adds to the message, up to the next blank line. */
export function brandNoteFrom(message: string): string {
	const at = message.indexOf("BRAND");
	if (at < 0) return "";
	const rest = message.slice(at);
	const end = rest.search(/\n\s*\n/);
	return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

/** A slide_plan call on top of the saved draft: no slides keeps it, indexed slides patch it. */
export function mergeSlideDraft(
	draft: Record<string, unknown> | null | undefined,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (!draft) return args;
	const base = Array.isArray(draft.slides) ? (draft.slides as Record<string, unknown>[]) : [];
	const given = Array.isArray(args.slides) ? (args.slides as Record<string, unknown>[]) : [];
	let slides: Record<string, unknown>[] = base;
	if (given.length > 0) {
		const indexed = given.every((row) => row && Number.isFinite(Number(row.index)));
		if (indexed) {
			slides = [...base];
			for (const row of given) {
				const { index, ...patch } = row;
				const at = Number(index) - 1;
				if (at >= 0 && at < slides.length) slides[at] = { ...slides[at], ...patch };
				else if (at === slides.length) slides.push(patch);
			}
		} else {
			slides = given;
		}
	}
	return { ...draft, ...args, slides, commit: args.commit === true };
}

export interface WriteSlideDeckOpts {
	request: string;
	targetSeconds?: number;
	files?: DirectorClipFile[];
	/** Whether the user picked `files` or they were only selected on the pipeline. */
	filesFrom?: "picked" | "pipeline" | "none";
	/** Pages, feed items, documents, or pasted notes to write from. */
	texts?: DeckTextSource[];
	complete: (opts: DeckCompleteOpts) => Promise<string>;
	loadTranscript: (file: DirectorClipFile) => Promise<DeckTranscript | null>;
	onStatus?: (text: string) => void;
	/** Who is writing. Default "box". */
	profile?: DeckProfile;
	/** Clip rules for this mode. Slideshows keep the defaults. */
	rules?: DeckClipRules;
	signal?: AbortSignal;
}

/**
 * Outline, then every slide, then the editor pass. Each call is held to a JSON
 * schema by the decoder and validated here; one failed call is retried with the
 * reason. On the CPU profile the slides are written one at a time and the
 * deterministic review stands in for the model's editor pass.
 */
export async function writeSlideDeck(opts: WriteSlideDeckOpts): Promise<SlideDeck> {
	const profile = opts.profile ?? "box";
	const target =
		opts.targetSeconds ?? deckTargetSeconds(opts.request) ?? DEFAULT_DECK_SECONDS;
	const budget = deckBudget(opts.request, target, profile);
	opts.onStatus?.("Reading your sources…");
	const sources = await loadDeckSources(
		opts.files ?? [],
		opts.loadTranscript,
		opts.texts ?? [],
		opts.rules?.maxSources ?? 6,
	);
	const stance = sourceStance(opts.request, opts.filesFrom);
	// What the outline and slides are written from. No sources: the request alone.
	const writerSeen = writerSources(sources, stance);
	const gist = sourceGist(writerSeen, 500);
	// The slides are asked for together. When one ask fails the deck is over,
	// and the others stop polling instead of writing status over the reply.
	const asks = new AbortController();
	const signal = opts.signal;
	if (signal?.aborted) asks.abort();
	else signal?.addEventListener("abort", () => asks.abort(), { once: true });
	const complete = (step: StructuredCompleteOpts) =>
		opts.complete({
			prompt: step.prompt,
			systemPrompt: step.systemPrompt ?? "",
			maxTokens: step.maxTokens ?? DECK_SLIDE_TOKENS,
			temperature: step.temperature ?? 0.5,
			...(step.schema ? { schema: step.schema } : {}),
			signal: asks.signal,
		});

	opts.onStatus?.("Outlining the slides…");
	let outline: { title: string; points: string[] };
	try {
		outline = await completeStructuredWith(complete, {
			prompt: buildDeckOutlinePrompt({ request: opts.request, budget, sources: writerSeen }),
			systemPrompt: OUTLINE_SYSTEM,
			maxTokens: DECK_OUTLINE_TOKENS,
			temperature: 0.6,
			schema: OUTLINE_SCHEMA,
			validate: (raw) => readOutline(raw, budget.count),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) throw err;
		if (err instanceof StructuredOutputError) {
			// No outline came back. The sources still make a deck by rules, so the
			// card appears and the user edits it instead of reading an error.
			const fallbackText = sourceGist(writerSeen, 4000).trim();
			if (fallbackText.length > 60) {
				const slides = heuristicSlidesFromText(fallbackText, budget.count) as DeckSlide[];
				return {
					title: opts.request.trim().slice(0, 80),
					slides,
					written: [],
					budget,
					estimatedSeconds: deckSeconds(slides),
					profile,
					review: "heuristic",
				};
			}
			throw new Error("Built In AI did not return a slide outline. Try again, or list the slides you want.");
		}
		throw err;
	}
	const title = outline.title || opts.request.trim().slice(0, 80);

	let done = 0;
	opts.onStatus?.(`Writing slides (0 of ${outline.points.length})…`);
	const writeOne = async (point: string, index: number): Promise<WrittenSlide> => {
		const id = index + 1;
		let slide: WrittenSlide;
		try {
			slide = await completeStructuredWith(complete, {
				prompt: buildDeckSlidePrompt({
					title,
					points: outline.points,
					index,
					spokenWords: budget.spokenWords,
					gist,
				}),
				systemPrompt: SLIDE_SYSTEM,
				maxTokens: DECK_SLIDE_TOKENS,
				temperature: 0.6,
				schema: SHOT_SCHEMA,
				validate: (raw) => readSlide(raw, id, point),
				signal,
			});
		} catch (err) {
			if (signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
			slide = slideFromPoint(id, point);
		}
		done++;
		opts.onStatus?.(`Writing slides (${done} of ${outline.points.length})…`);
		return slide;
	};
	const written: WrittenSlide[] = [];
	try {
		if (profile === "cpu4b") {
			for (const [index, point] of outline.points.entries()) written.push(await writeOne(point, index));
		} else {
			written.push(...(await Promise.all(outline.points.map((point, index) => writeOne(point, index)))));
		}
	} catch (err) {
		asks.abort();
		throw err;
	}

	if (profile === "cpu4b") {
		opts.onStatus?.("Arranging the slides…");
		const slides = heuristicReview(written, budget);
		return { title, slides, written, budget, estimatedSeconds: deckSeconds(slides), profile, review: "heuristic" };
	}

	opts.onStatus?.("Arranging pictures, clips, and AI shots…");
	let review: unknown = null;
	try {
		review = await completeStructuredWith(complete, {
			prompt: buildDeckReviewPrompt({ request: opts.request, written, sources: writerSeen, budget, rules: opts.rules }),
			systemPrompt: REVIEW_SYSTEM,
			maxTokens: DECK_REVIEW_TOKENS,
			temperature: 0.3,
			schema: reviewSchema(deckReviewFormats(writerSeen)),
			validate: validateReview,
			signal,
		});
	} catch (err) {
		// The slides are written; the editor pass is a refinement. Whatever
		// stopped it (a bad reply, a refused prompt, a box that went away),
		// deterministic rules place the media instead of losing the deck.
		if (signal?.aborted) throw err;
	}
	const slides = mergeDeckReview(written, review, writerSeen, budget, opts.rules);
	return {
		title,
		slides,
		written,
		budget,
		estimatedSeconds: deckSeconds(slides),
		profile,
		review: review ? "model" : "heuristic",
	};
}
