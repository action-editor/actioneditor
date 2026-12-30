/**
 * Video ideas from documents, written by the in-browser model.
 *
 * A guest (and a pipeline saved on this device) has no server to plan from,
 * so Generate Ideas Now asks the loaded model here instead. It follows the
 * server's shape: a document is cut into sections the way the planner cuts
 * it (chapterSlices), each section is one video idea, and Ideas per run caps
 * how many. The section's settings are passed through: claim strength, the
 * call to action (its message is an instruction to the model, never caption
 * text), video length (how many points) and From documents (slideshow lines
 * or a presenter's spoken beats).
 *
 * Small models get a short window (2k tokens for Qwen 3 0.6B), so the text
 * sent is sized to the loaded model. Every answer is checked against the
 * section: figures the section does not contain, list markers, made-up links,
 * "a | b | c" captions and near-duplicates are fixed or rejected, a rejected
 * answer is asked once more, and a section the model cannot do is outlined
 * from its own sentences.
 *
 * Pure: services/local-doc-ideas.ts reads the files and calls the model.
 */

import { withoutEmphasis } from "@/lib/video-template/text-clean";
import { normalizeClaimStrength } from "./claim-strength";
import { ctaLineFromKind } from "./cta";
import { chapterSlices } from "./source-slices";
import type { PipelineAgentSettings } from "./types";

export type DocTreatment = "slideshow" | "storyline";

export interface LocalDocIdea {
	title: string;
	hook: string;
	points: string[];
	caption: string;
	/** Name of the document the idea came from. */
	source: string;
	/** The section of that document. */
	sectionTitle?: string;
	/** Stable id of the section, so a later run can skip it. */
	sectionId?: string;
	/** Target length the points were written for. */
	durationSec?: number;
	treatment?: DocTreatment;
	/** The call to action the idea was written for; the video's closing slide. */
	ctaLine?: string;
	/** The template group made from this idea (Make videos), when there is one. */
	templateGroupId?: string;
	/** "model": written by the loaded model. "outline": the section's own sentences, when the model's answers did not pass. */
	from: "model" | "outline";
}

export interface LocalDocInput {
	name: string;
	text: string;
}

export interface DocSection {
	id: string;
	docName: string;
	title: string;
	text: string;
}

export interface DocIdeaSettings {
	/** Ideas per run: at most this many sections become ideas. */
	count: number;
	/** The claim-strength line (lib/pipeline/agent/claim-strength.ts); empty at the standard level. */
	claimDirective?: string;
	/**
	 * The call to action. Null when the pipeline's is None: captions then carry
	 * none. `instruction` is the "Message for the AI": guidance, never copied.
	 */
	cta?: { line: string; instruction?: string } | null;
	/** Video length (sec) from the Generate tab. */
	lengthSec?: { min: number; max: number };
	treatment?: DocTreatment;
	/** The loaded model's context window in tokens. */
	contextTokens?: number;
	/** Sections an earlier run already used (skipped, as the server's plannedItemIds are). */
	usedSectionIds?: readonly string[];
}

export const MAX_LOCAL_DOC_IDEAS = 8;
const DEFAULT_CONTEXT_TOKENS = 2048;
/** Instructions, system prompt and the JSON grammar, in tokens. */
const PROMPT_OVERHEAD_TOKENS = 380;
/** Conservative characters per token for English prose. */
const CHARS_PER_TOKEN = 3;

/**
 * Claim strength for a document. The footage lines (claim-strength.ts) speak
 * of "the speaker" and give a named example, which Qwen 3 0.6B copied into
 * every line; these keep the same five levels without anything to copy.
 */
const DOC_CLAIM_LINES: Record<number, string> = {
	1: "Tone: most careful. State only what the section says, plainly and calmly. No promised results, no hype words, no emoji.",
	2: "Tone: careful. Keep to the section's facts; a figure is what the section reports, never a promise. No hype words.",
	3: "",
	4: "Tone: bold. Lead with the most surprising true point in the section, with strong verbs. Stay true to the section.",
	5: "Tone: boldest. The most striking true angle in the section, short and punchy, with a curiosity gap. Nothing the section does not say.",
};

export function docClaimLine(raw: unknown): string {
	return DOC_CLAIM_LINES[normalizeClaimStrength(raw)] ?? "";
}

/** The Generate tab's settings, as this generator takes them. */
export function docIdeaSettingsFromPipeline(opts: {
	agent: Pick<PipelineAgentSettings, "cta" | "claimStrength" | "documentTreatment" | "brandIdeasPerRun" | "ideasPerRun">;
	clipLength?: { min: number; max: number };
	contextTokens?: number;
	usedSectionIds?: readonly string[];
}): DocIdeaSettings {
	const a = opts.agent;
	const cta = a.cta;
	let ctaSetting: DocIdeaSettings["cta"] = null;
	if (cta?.kind) {
		// A custom call to action is the text itself; for every other kind the
		// message is guidance for the model ("Message for the AI").
		const line =
			cta.kind === "custom"
				? (cta.message ?? "").trim()
				: ctaLineFromKind({ ...cta, message: undefined });
		const instruction = cta.kind === "custom" ? undefined : cta.message?.trim() || undefined;
		ctaSetting = line ? { line, instruction } : null;
	}
	const count = typeof a.brandIdeasPerRun === "number" && a.brandIdeasPerRun > 0 ? a.brandIdeasPerRun : a.ideasPerRun || 5;
	return {
		count,
		claimDirective: docClaimLine(a.claimStrength),
		cta: ctaSetting,
		lengthSec: opts.clipLength,
		treatment: a.documentTreatment === "storyline" ? "storyline" : "slideshow",
		contextTokens: opts.contextTokens,
		usedSectionIds: opts.usedSectionIds,
	};
}

/* ── Sections ─────────────────────────────────────────────────────────── */

function hashText(value: string): string {
	let h = 0;
	for (let i = 0; i < value.length; i += 1) h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
	return Math.abs(h).toString(36);
}

/** A document's sections, as the planner cuts them: headings, else ~1200-character chunks. */
export function docSections(doc: LocalDocInput): DocSection[] {
	const base = doc.name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim();
	return chapterSlices(doc.text, base).map((s, i) => ({
		id: `${hashText(doc.name)}_${hashText(s.text.slice(0, 400))}_${i}`,
		docName: doc.name,
		title: s.title,
		text: s.text,
	}));
}

/**
 * The sections this run uses: not used before, taken a document at a time in
 * turn so two documents share the budget, at most `count`.
 */
export function pickSections(
	docs: LocalDocInput[],
	count: number,
	used: readonly string[] = [],
): { sections: DocSection[]; skippedUsed: number } {
	const usedSet = new Set(used);
	const cap = Math.max(1, Math.min(MAX_LOCAL_DOC_IDEAS, Math.round(count)));
	const perDoc = docs.map((d) => docSections(d));
	const skippedUsed = perDoc.flat().filter((s) => usedSet.has(s.id)).length;
	const queues = perDoc.map((list) => list.filter((s) => !usedSet.has(s.id)));
	const out: DocSection[] = [];
	while (out.length < cap && queues.some((q) => q.length > 0)) {
		for (const q of queues) {
			const next = q.shift();
			if (next && out.length < cap) out.push(next);
		}
	}
	return { sections: out, skippedUsed };
}

/* ── Prompt ───────────────────────────────────────────────────────────── */

/** Seconds to write for: the middle of the length band, kept to what a short video holds. */
export function targetSeconds(lengthSec?: { min: number; max: number }): number {
	const min = Math.max(5, lengthSec?.min ?? 8);
	const max = Math.max(min, lengthSec?.max ?? 90);
	return Math.round(Math.min(60, Math.max(min, Math.min(max, (min + max) / 2))));
}

/** On-screen points (or spoken beats) that fit the length: about one per 12 seconds, 2–5. */
export function pointsForSeconds(sec: number): number {
	return Math.max(2, Math.min(5, Math.round(sec / 12)));
}

/**
 * Lines the idea needs. A slideshow has a slide line about every 12 seconds;
 * an AI storyline has a generated scene about every 6 (the server's hops are
 * 6 seconds, the last 4), so more of them. 2–5 either way.
 */
export function linesFor(settings: Pick<DocIdeaSettings, "lengthSec" | "treatment">): number {
	const sec = targetSeconds(settings.lengthSec);
	if (settings.treatment === "storyline") return Math.max(2, Math.min(5, Math.round(sec / 6)));
	return pointsForSeconds(sec);
}

export function answerTokens(points: number): number {
	return 140 + 45 * points;
}

/** Characters of section text the prompt may carry for this model. */
export function sectionCharBudget(contextTokens: number | undefined, points: number): number {
	const ctx = contextTokens && contextTokens > 0 ? contextTokens : DEFAULT_CONTEXT_TOKENS;
	const tokens = ctx - answerTokens(points) - PROMPT_OVERHEAD_TOKENS;
	return Math.max(600, tokens * CHARS_PER_TOKEN);
}

/** The section's text cut to the budget at a sentence end. */
export function fitText(text: string, maxChars: number): string {
	const plain = text.replace(/\s+\n/g, "\n").trim();
	if (plain.length <= maxChars) return plain;
	const cut = plain.lastIndexOf(". ", maxChars);
	return plain.slice(0, cut > maxChars * 0.5 ? cut + 1 : maxChars).trim();
}

/**
 * What the model reads: the section's sentences with boilerplate (sentences
 * repeated with small changes) taken out, or the text as it is when that
 * would leave too little.
 */
export function promptText(text: string): string {
	const lines = distinctSentences(text);
	return lines.length >= 2 ? lines.join(" ") : text;
}

export function ideaSchema(points: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			title: { type: "string", minLength: 3, maxLength: 80 },
			hook: { type: "string", minLength: 10, maxLength: 200 },
			points: {
				type: "array",
				items: { type: "string", minLength: 4, maxLength: 110 },
				minItems: Math.min(2, points),
				maxItems: points,
			},
			caption: { type: "string", minLength: 10, maxLength: 300 },
		},
		required: ["title", "hook", "points", "caption"],
	};
}

export const DOC_IDEAS_SYSTEM_PROMPT =
	"You plan one short vertical video from a section of a document. Use only facts in the section: no figures, names, links or promises it does not contain. Plain, natural sentences. Reply with JSON only.";

export function sectionPrompt(
	section: DocSection,
	settings: DocIdeaSettings,
	opts?: { retry?: boolean; avoidTitles?: string[] },
): string {
	const sec = targetSeconds(settings.lengthSec);
	const n = linesFor(settings);
	const storyline = settings.treatment === "storyline";
	const text = fitText(promptText(section.text), sectionCharBudget(settings.contextTokens, n));
	const lines = [
		`Plan a ${sec}-second ${storyline ? "video made of AI-generated scenes" : "slideshow video"} from this section.`,
		"title: the topic, in a few words.",
		"hook: the first thing said, a reason to keep watching, in your own words.",
		storyline
			? `points: ${n} scenes in order. Each is one sentence describing a picture: a subject, an action, a setting (for example: a manager and an engineer talking at a desk). No quotes, no speech.`
			: `points: ${n} short slide lines, under 10 words each, no numbering.`,
		"caption: one or two full sentences for the post. No hashtags, no lists, no | characters.",
	];
	if (settings.cta?.line) lines.push(`End the caption with exactly: ${settings.cta.line}`);
	else lines.push("No call to action in the caption.");
	if (settings.cta?.instruction) {
		lines.push(`Guidance for the call to action (do not copy it word for word): ${settings.cta.instruction}`);
	}
	if (settings.claimDirective) lines.push(settings.claimDirective);
	if (opts?.avoidTitles?.length) lines.push(`Take a different angle from: ${opts.avoidTitles.join("; ")}.`);
	if (opts?.retry) lines.push("Your last answer was not usable. Keep strictly to the section's own facts.");
	lines.push(
		'Reply with JSON only: {"title":"","hook":"","points":[""],"caption":""}',
		"",
		`Section: ${section.title}`,
		"---",
		text,
		"---",
	);
	return lines.join("\n");
}

/* ── Reading and checking an answer ───────────────────────────────────── */

/** The first JSON object in a model's answer, past any thinking or code fence. */
export function firstJsonObject(raw: string): unknown | null {
	const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/gi, "");
	const start = cleaned.indexOf("{");
	if (start < 0) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					return JSON.parse(cleaned.slice(start, i + 1));
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

function cleanLine(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	return withoutEmphasis(value.replace(/\s+/g, " ")).trim().slice(0, max);
}

const URL_RE = /\bhttps?:\/\/[^\s)\]]+/gi;

/** Links the model wrote that are not in the document or the call to action are made up: drop them. */
export function dropInventedLinks(text: string, allowed: string): string {
	return text
		.replace(URL_RE, (url) => (allowed.includes(url.replace(/[.,;:!?]+$/, "")) ? url : ""))
		.replace(/[:\-–—]\s*$/, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

/** "1. Point", "- Point", "• Point" → "Point". */
function stripListMarker(line: string): string {
	return line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, "");
}

const NUMBER_WORDS: Record<string, string> = {
	one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
	eleven: "11", twelve: "12", first: "1", second: "2", third: "3", fourth: "4", fifth: "5", once: "1", twice: "2",
	half: "50", dozen: "12", hundred: "100",
};

const FIGURE_RE = /\d+(?:[.,]\d+)*/g;

function normalizeFigure(raw: string): string {
	return raw.replace(/,/g, "").replace(/\.0+$/, "");
}

/** Every figure a text contains, as digits or number words. */
export function figuresIn(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of text.matchAll(FIGURE_RE)) out.add(normalizeFigure(m[0]));
	for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
		const n = NUMBER_WORDS[w];
		if (n) out.add(n);
	}
	return out;
}

/** Figures in a line ("30", "4.5", "2025", "40%") that the source does not contain. */
export function unsupportedFigures(line: string, source: string): string[] {
	const known = figuresIn(source);
	const out: string[] = [];
	for (const m of line.matchAll(FIGURE_RE)) if (!known.has(normalizeFigure(m[0]))) out.push(m[0]);
	return out;
}

const STOP = new Set("a an and the of to in on for with your you is are be it that this by as at or from how why what".split(" "));
function wordSet(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.replace(/[^a-z0-9\s]/g, " ")
			.split(/\s+/)
			.filter((w) => w.length > 2 && !STOP.has(w)),
	);
}

/** Jaccard overlap of two lines' words, 0–1. */
export function overlap(a: string, b: string): number {
	const A = wordSet(a);
	const B = wordSet(b);
	if (A.size === 0 || B.size === 0) return 0;
	let both = 0;
	for (const w of A) if (B.has(w)) both++;
	return both / (A.size + B.size - both);
}

/** A full stop when the line has no closing punctuation; a question keeps its "?". */
export function endSentence(line: string): string {
	const t = line.trim();
	return !t || /[.!?…]["'”’)]?$/.test(t) ? t : `${t}.`;
}

/** Words from the instructions that a small model copies into its answer. */
const INSTRUCTION_ECHOES = [
	/\bat most \d+ words\b/i,
	/\bin a few words\b/i,
	/\b(?:under|exactly) \d+ words\b/i,
	/\bslide lines?\b/i,
	/\bon-screen\b/i,
	/\breason to keep watching\b/i,
	/\bfirst thing said\b/i,
	/\bdescribing a picture\b/i,
	/\bcall to action\b/i,
	/\breply with json\b/i,
	/^(?:title|hook|points?|caption)\s*:/i,
];

export function echoesInstructions(line: string): boolean {
	return INSTRUCTION_ECHOES.some((re) => re.test(line));
}

/** People a line attributes words to ("Igor says") who are not in the section. */
export function unknownPeople(line: string, source: string): string[] {
	const out: string[] = [];
	const src = source.toLowerCase();
	for (const m of line.matchAll(/\b([A-Z][a-z]+)\s+(?:says|said|explains|tells|notes|claims|shares)\b/g)) {
		if (!src.includes(m[1].toLowerCase())) out.push(m[1]);
	}
	return out;
}

/** A line that is someone talking, not a picture. */
export function isSpeech(line: string): boolean {
	return /["“”]|'[^']{8,}'|\b(?:says|said|tells)\b/.test(line);
}

export interface IdeaCheck {
	idea: LocalDocIdea | null;
	problems: string[];
}

/**
 * Read one answer for one section and make it safe to show, or say why not.
 * Fixable things are fixed (list markers, made-up links, a bad point, a
 * caption built from fragments, a call to action the settings do not ask
 * for); a title or hook with a figure the section lacks, too few points, or
 * an idea that repeats an earlier one is rejected.
 */
export function checkIdea(
	raw: string,
	section: DocSection,
	settings: DocIdeaSettings,
	earlier: readonly LocalDocIdea[] = [],
): IdeaCheck {
	const problems: string[] = [];
	const obj = firstJsonObject(raw) as Record<string, unknown> | null;
	const r = obj && !Array.isArray(obj) && typeof obj === "object"
		? (Array.isArray(obj.ideas) && obj.ideas[0] && typeof obj.ideas[0] === "object" ? (obj.ideas[0] as Record<string, unknown>) : obj)
		: null;
	if (!r) return { idea: null, problems: ["no JSON"] };

	const ctaLine = settings.cta?.line ?? "";
	// What the model was shown: a figure only in the boilerplate it never saw is not support.
	const allowed = `${section.title}\n${promptText(section.text)}\n${ctaLine}`;
	const tidy = (v: unknown, max: number) => dropInventedLinks(cleanLine(v, max), allowed);

	const title = plainSectionTitle(tidy(r.title, 90));
	const hook = tidy(r.hook, 220);
	if (!title) problems.push("no title");
	if (!hook) problems.push("no hook");
	for (const [name, line] of [["title", title], ["hook", hook]] as const) {
		const bad = unsupportedFigures(line, allowed);
		if (bad.length) problems.push(`${name} has figures not in the section (${bad.join(", ")})`);
		if (echoesInstructions(line)) problems.push(`${name} repeats the instructions`);
		const who = unknownPeople(line, allowed);
		if (who.length) problems.push(`${name} names people the section does not (${who.join(", ")})`);
	}

	const want = linesFor(settings);
	const points: string[] = [];
	for (const p of Array.isArray(r.points) ? r.points : []) {
		const line = stripListMarker(tidy(p, 140));
		if (!line || line.includes("|")) continue;
		if (unsupportedFigures(line, allowed).length) continue;
		if (echoesInstructions(line) || unknownPeople(line, allowed).length) continue;
		if (settings.treatment === "storyline" && isSpeech(line)) continue;
		if (points.some((q) => overlap(q, line) > 0.7)) continue;
		if (hook && overlap(hook, line) > 0.7) continue;
		points.push(line);
	}
	if (points.length < Math.min(2, want)) problems.push("too few usable points");

	let caption = tidy(r.caption, 400);
	if (
		caption.includes("|") ||
		unsupportedFigures(caption, allowed).length ||
		echoesInstructions(caption) ||
		unknownPeople(caption, allowed).length ||
		wordSet(caption.replace(ctaLine, "")).size < 4
	) {
		caption = hook;
	}
	const instruction = settings.cta?.instruction?.trim();
	if (instruction && caption.toLowerCase().includes(instruction.toLowerCase())) {
		caption = caption.replace(new RegExp(instruction.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "").trim();
	}
	if (!ctaLine) caption = caption.replace(/\s*[-–—:|]?\s*follow for more\.?/gi, "").trim();
	caption = caption.replace(/\s*[-–—:]\s*$/, "").trim();
	if (ctaLine && !caption.toLowerCase().includes(ctaLine.toLowerCase())) {
		caption = `${endSentence(caption)} ${ctaLine}`.trim();
	}

	for (const prev of earlier) {
		if (overlap(`${prev.title} ${prev.hook}`, `${title} ${hook}`) > 0.6) {
			problems.push(`repeats "${prev.title}"`);
			break;
		}
	}

	if (problems.length) return { idea: null, problems };
	const sec = targetSeconds(settings.lengthSec);
	return {
		idea: {
			title,
			hook,
			points: points.slice(0, want),
			caption,
			source: section.docName,
			sectionTitle: section.title,
			sectionId: section.id,
			durationSec: sec,
			treatment: settings.treatment ?? "slideshow",
			...(ctaLine ? { ctaLine } : {}),
			from: "model",
		},
		problems,
	};
}

/* ── Outline fallback ─────────────────────────────────────────────────── */

function sentences(text: string): string[] {
	return text
		.replace(/^#+\s*/gm, "")
		.split(/\n+|(?<=[.!?])\s+/)
		.map((s) => s.replace(/^[-*•]\s+/, "").trim())
		.filter((s) => s.length > 12);
}

/** Sentences with boilerplate removed: a sentence that nearly repeats another is dropped with all its copies. */
export function distinctSentences(text: string): string[] {
	const list = sentences(text);
	const repeated = new Set<number>();
	for (let i = 0; i < list.length; i++) {
		for (let j = i + 1; j < list.length; j++) {
			if (overlap(list[i], list[j]) > 0.6) {
				repeated.add(i);
				repeated.add(j);
			}
		}
	}
	return list.filter((_, i) => !repeated.has(i));
}

/** "Section B: Giving feedback" → "Giving feedback". */
export function plainSectionTitle(title: string): string {
	return title.replace(/^(?:section|chapter|part|step)\s+[\w\d]{1,3}\s*[:.\-–—]\s*/i, "").trim() || title;
}

/** An idea from the section's own sentences, so nothing is invented. Null when it has too little text. */
export function outlineSectionIdea(section: DocSection, settings: DocIdeaSettings): LocalDocIdea | null {
	const lines = distinctSentences(section.text);
	if (lines.length === 0) return null;
	const sec = targetSeconds(settings.lengthSec);
	const want = linesFor(settings);
	const hook = lines[0].slice(0, 220);
	const points = lines.slice(1, 1 + want).map((s) => s.slice(0, 140));
	const ctaLine = settings.cta?.line ?? "";
	const caption = ctaLine ? `${endSentence(hook)} ${ctaLine}` : hook;
	return {
		title: plainSectionTitle(section.title).slice(0, 90),
		hook,
		points,
		caption,
		source: section.docName,
		sectionTitle: section.title,
		sectionId: section.id,
		durationSec: sec,
		treatment: settings.treatment ?? "slideshow",
		...(ctaLine ? { ctaLine } : {}),
		from: "outline",
	};
}

/* ── Run ──────────────────────────────────────────────────────────────── */

export type DocIdeasComplete = (
	prompt: string,
	opts: { systemPrompt: string; schema: Record<string, unknown>; maxTokens: number; temperature: number },
) => Promise<string>;

export interface DocIdeasResult {
	ideas: LocalDocIdea[];
	/** Section ids this run used; add them to the pipeline's used list. */
	usedSectionIds: string[];
	/** Sections skipped because an earlier run used them. */
	skippedUsed: number;
	/** Why model answers were turned down, for the console. */
	rejected: string[];
}

export async function generateDocIdeas(opts: {
	docs: LocalDocInput[];
	settings: DocIdeaSettings;
	complete: DocIdeasComplete;
	onProgress?: (done: number, total: number, title: string) => void;
}): Promise<DocIdeasResult> {
	const docs = opts.docs.filter((d) => d.text.trim().length > 0);
	const { sections, skippedUsed } = pickSections(docs, opts.settings.count, opts.settings.usedSectionIds);
	const points = linesFor(opts.settings);
	const ideas: LocalDocIdea[] = [];
	const rejected: string[] = [];
	for (let i = 0; i < sections.length; i++) {
		const section = sections[i];
		opts.onProgress?.(i, sections.length, section.title);
		let idea: LocalDocIdea | null = null;
		for (const retry of [false, true]) {
			try {
				const raw = await opts.complete(
					sectionPrompt(section, opts.settings, {
						retry,
						avoidTitles: ideas.map((x) => x.title).slice(-3),
					}),
					{
						systemPrompt: DOC_IDEAS_SYSTEM_PROMPT,
						schema: ideaSchema(points),
						maxTokens: answerTokens(points),
						temperature: retry ? 0.3 : 0.6,
					},
				);
				const check = checkIdea(raw, section, opts.settings, ideas);
				if (check.idea) {
					idea = check.idea;
					break;
				}
				rejected.push(`${section.title}: ${check.problems.join("; ")} — answer: ${raw.replace(/\s+/g, " ").slice(0, 400)}`);
			} catch (err) {
				rejected.push(`${section.title}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		idea ??= outlineSectionIdea(section, opts.settings);
		if (idea) ideas.push(idea);
	}
	opts.onProgress?.(sections.length, sections.length, "");
	return { ideas, usedSectionIds: sections.map((s) => s.id), skippedUsed, rejected };
}

/** One idea as plain text, for the clipboard. */
export function docIdeaText(idea: LocalDocIdea): string {
	return [idea.title, "", `Hook: ${idea.hook}`, ...idea.points.map((p) => `• ${p}`), "", idea.caption]
		.filter((line, i, all) => !(line === "" && all[i - 1] === ""))
		.join("\n")
		.trim();
}
