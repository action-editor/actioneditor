/**
 * Evidence-driven beat planning for a clip (lib/ai-director/brand-clip-board.ts).
 *
 * A beat clip is a storyboard whose shots are source spans constrained by
 * timed beats. Code builds numbered candidate spans per beat from what is
 * already indexed about each source (transcript words, on-screen text, vision
 * hits, named entities); the model's only job is to pick one candidate per
 * beat and write the hook line, under a schema whose choices are integers.
 * Provenance is checked before anything renders. Pure: no I/O.
 */

import type { SlidePlanItem } from "../template/components/slide-plan";
import type { ClipBeat, ClipSpec } from "../clip/clip-spec";
import { clock as beatClock } from "../clip/clip-spec";
import { clipLinesFromWords, type ClipLine } from "./clip-board";
import type { DirectorClipFile } from "./clip-sources";
import { checkTitleFigures, stripFigures } from "../clip/title-figures";

export interface EvidenceWord {
	text: string;
	start: number;
	end: number;
}

export interface EvidenceText {
	text: string;
	t0: number;
	t1: number;
}

export interface EvidenceHit {
	query: string;
	t0: number;
	t1: number;
	score: number;
}

export interface EvidenceEntity {
	kind: "person" | "logo" | "product";
	label: string;
	tSec: number;
	score?: number;
}

/** Everything known about one source file, gathered by the flow. */
export interface EvidenceSource {
	file: DirectorClipFile;
	durationSec?: number;
	words: EvidenceWord[];
	textLines: EvidenceText[];
	visionHits: EvidenceHit[];
	entities: EvidenceEntity[];
}

export interface BeatCandidate {
	/** 1-based, as the model sees it. */
	id: number;
	/** Index into the sources list. */
	source: number;
	fromSec: number;
	toSec: number;
	why: string;
	score: number;
	/** Words spoken inside the span, for the prompt and the ban check. */
	excerpt: string;
}

const MIN_SPAN = 1.5;
const MAX_TIMED_SPAN = 8;
const MAX_OPEN_SPAN = 15;
const DEFAULT_OPEN_SPAN = 8;

function norm(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9@#\s]/g, " ").replace(/\s+/g, " ").trim();
}

/** How long a beat's shot should run, from its window. */
export function beatTargetSeconds(beat: ClipBeat, targetSeconds?: number): number {
	if (beat.endSec != null) return Math.max(MIN_SPAN, Math.min(MAX_TIMED_SPAN, beat.endSec - beat.startSec));
	const rest = targetSeconds != null ? targetSeconds - beat.startSec : DEFAULT_OPEN_SPAN;
	return Math.max(MIN_SPAN, Math.min(MAX_OPEN_SPAN, rest));
}

function wordsIn(words: EvidenceWord[], from: number, to: number): string {
	return words
		.filter((w) => w.end > from && w.start < to)
		.map((w) => w.text)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

function snapToWords(words: EvidenceWord[], from: number, to: number): { from: number; to: number } {
	if (words.length === 0) return { from, to };
	// Start on a word start, end on a word end, never mid-word.
	let f = from;
	let t = to;
	const startWord = words.find((w) => w.start >= from - 0.3);
	if (startWord && Math.abs(startWord.start - from) < 1) f = startWord.start;
	const endWords = words.filter((w) => w.end <= to + 0.3);
	const endWord = endWords[endWords.length - 1];
	if (endWord && Math.abs(endWord.end - to) < 1 && endWord.end > f + MIN_SPAN) t = endWord.end;
	return { from: Math.max(0, Math.round(f * 10) / 10), to: Math.round(t * 10) / 10 };
}

function clampSpan(center: number, length: number, duration?: number): { from: number; to: number } {
	let from = Math.max(0, center - length / 2);
	let to = from + length;
	if (duration != null && to > duration) {
		to = duration;
		from = Math.max(0, to - length);
	}
	return { from, to };
}

function phraseTimes(words: EvidenceWord[], phrase: string): Array<{ start: number; end: number }> {
	const target = norm(phrase).split(" ").filter(Boolean);
	if (target.length === 0) return [];
	const out: Array<{ start: number; end: number }> = [];
	const tokens = words.map((w) => norm(w.text));
	for (let i = 0; i + target.length <= tokens.length; i++) {
		let ok = true;
		for (let j = 0; j < target.length; j++) {
			if (!tokens[i + j].includes(target[j])) {
				ok = false;
				break;
			}
		}
		if (ok) out.push({ start: words[i].start, end: words[i + target.length - 1].end });
	}
	return out;
}

function matchesAny(text: string, terms: string[]): string | null {
	const hay = norm(text);
	for (const term of terms) {
		const t = norm(term);
		if (t && hay.includes(t)) return term;
	}
	return null;
}

interface RawCandidate {
	source: number;
	from: number;
	to: number;
	why: string;
	score: number;
}

/** Candidate spans for one beat across every source, strongest first and numbered. */
export function candidatesForBeat(
	beat: ClipBeat,
	spec: ClipSpec,
	sources: EvidenceSource[],
	opts: { maxPerBeat?: number; targetSeconds?: number } = {},
): BeatCandidate[] {
	const length = beatTargetSeconds(beat, opts.targetSeconds);
	const max = opts.maxPerBeat ?? 6;
	const isHook = /\bhook\b/i.test(beat.label) || (spec.beats[0]?.id === beat.id && beat.startSec === 0);
	const raws: RawCandidate[] = [];
	const req = beat.requires;
	const subjects = [...(req.subjectsAny ?? []), ...(isHook ? spec.hookSubjects : [])];

	sources.forEach((source, sourceIndex) => {
		const push = (center: number, why: string, score: number, exact?: { from: number; to: number }) => {
			const span = exact ?? clampSpan(center, length, source.durationSec);
			if (span.to - span.from < MIN_SPAN) return;
			raws.push({ source: sourceIndex, from: span.from, to: span.to, why, score });
		};
		for (const phrase of req.spokenAny ?? []) {
			for (const hit of phraseTimes(source.words, phrase)) {
				// Start a touch before the phrase so the brand is said inside the beat.
				const from = Math.max(0, hit.start - Math.min(1, length * 0.2));
				push(from + length / 2, `says "${phrase}" at ${beatClock(Math.round(hit.start * 10) / 10)}`, 0.9, { from, to: from + length });
			}
		}
		for (const term of req.onScreenAny ?? []) {
			for (const line of source.textLines) {
				if (matchesAny(line.text, [term])) {
					push((line.t0 + line.t1) / 2, `shows "${line.text.slice(0, 40)}" on screen at ${beatClock(Math.round(line.t0 * 10) / 10)}`, 0.85);
				}
			}
		}
		for (const want of req.visualAny ?? []) {
			for (const hit of source.visionHits) {
				if (norm(hit.query) === norm(want) || matchesAny(hit.query, [want])) {
					push((hit.t0 + hit.t1) / 2, `looks like "${want}" (${Math.round(hit.score * 100)}%)`, 0.5 + Math.min(0.4, hit.score * 0.4));
				}
			}
		}
		for (const who of subjects) {
			for (const entity of source.entities) {
				if (matchesAny(entity.label, [who])) {
					push(entity.tSec, `${entity.kind}: ${entity.label} at ${beatClock(Math.round(entity.tSec * 10) / 10)}`, 0.8 + Math.min(0.15, entity.score ?? 0));
				}
			}
			for (const hit of phraseTimes(source.words, who)) {
				push(hit.start + length / 2, `mentions ${who}`, 0.6);
			}
		}
		const hasRequirement =
			(req.spokenAny?.length ?? 0) + (req.onScreenAny?.length ?? 0) + (req.visualAny?.length ?? 0) + subjects.length > 0;
		if (!hasRequirement || raws.filter((r) => r.source === sourceIndex).length === 0) {
			// Nothing indexed names this beat: offer whole spoken lines in order, longest first.
			const lines: ClipLine[] = clipLinesFromWords(
				source.words.map((w) => ({ text: w.text, start: w.start, end: w.end })),
			);
			const ranked = [...lines]
				.filter((line) => line.end - line.start >= MIN_SPAN)
				.sort((a, b) => b.endWordIdx - b.startWordIdx - (a.endWordIdx - a.startWordIdx))
				.slice(0, isHook ? 4 : 3);
			for (const line of ranked) {
				const from = line.start;
				const to = Math.min(line.end, from + Math.max(length, MIN_SPAN));
				push((from + to) / 2, `line: "${line.text.slice(0, 50)}"`, hasRequirement ? 0.2 : 0.4, { from, to });
			}
		}
	});

	// Bans drop a candidate; overlaps collapse to the stronger one.
	const bannedTerms = [...spec.banned.phrases, ...spec.banned.topics, ...(beat.avoid ?? [])];
	const kept: BeatCandidate[] = [];
	for (const raw of raws.sort((a, b) => b.score - a.score)) {
		const source = sources[raw.source];
		const snapped = snapToWords(source.words, raw.from, raw.to);
		const excerpt = wordsIn(source.words, snapped.from, snapped.to);
		if (bannedTerms.length && matchesAny(excerpt, bannedTerms)) continue;
		const overlaps = kept.some(
			(c) => c.source === raw.source && c.fromSec < snapped.to && snapped.from < c.toSec,
		);
		if (overlaps) continue;
		kept.push({
			id: kept.length + 1,
			source: raw.source,
			fromSec: snapped.from,
			toSec: snapped.to,
			why: raw.why,
			score: Math.round(raw.score * 100) / 100,
			excerpt,
		});
		if (kept.length >= max) break;
	}
	return kept;
}

export type CandidatesByBeat = Record<string, BeatCandidate[]>;

export function candidatesForSpec(
	spec: ClipSpec,
	sources: EvidenceSource[],
	opts: { maxPerBeat?: number; targetSeconds?: number } = {},
): CandidatesByBeat {
	const out: CandidatesByBeat = {};
	for (const beat of spec.beats) out[beat.id] = candidatesForBeat(beat, spec, sources, opts);
	return out;
}

// ─── The one model call ──────────────────────────────────────────────────────

export interface BeatPick {
	picks: Array<{ beat: string; candidate: number | null }>;
	hook: string;
	caption: string;
}

/** One pick per beat, each an integer among that beat's candidates, plus the hook line and a caption. */
export function beatPickSchema(spec: ClipSpec, candidates: CandidatesByBeat): Record<string, unknown> {
	const maxCount = Math.max(1, ...spec.beats.map((b) => candidates[b.id]?.length ?? 0));
	return {
		type: "object",
		properties: {
			picks: {
				type: "array",
				minItems: spec.beats.length,
				maxItems: spec.beats.length,
				items: {
					type: "object",
					properties: {
						beat: { type: "string", enum: spec.beats.map((b) => b.id) },
						candidate: { type: ["integer", "null"], minimum: 1, maximum: maxCount },
					},
					required: ["beat", "candidate"],
					additionalProperties: false,
				},
			},
			hook: { type: "string" },
			caption: { type: "string" },
		},
		required: ["picks", "hook", "caption"],
		additionalProperties: false,
	};
}

export const BEAT_PICK_SYSTEM =
	"You assemble a short clip from numbered candidate moments. Pick one candidate per beat by number, write the on-screen hook line (under 8 words) and a one-sentence caption. Follow the brand spelling exactly. Reply with JSON only.";

export function buildBeatPickPrompt(
	spec: ClipSpec,
	candidates: CandidatesByBeat,
	sources: EvidenceSource[],
	/** The pipeline's claim strength line (claim-strength.ts); empty = none. */
	claimTone = "",
): string {
	const letter = (i: number) => String.fromCharCode(65 + i);
	const srcLines = sources.map((s, i) => `${letter(i)}: ${s.file.name}`).join("\n");
	const beatBlocks = spec.beats.map((beat) => {
		const rows = (candidates[beat.id] ?? []).map(
			(c) =>
				`  ${c.id}. ${letter(c.source)} ${beatClock(c.fromSec)}–${beatClock(c.toSec)} — ${c.why}${c.excerpt ? ` | "${c.excerpt.slice(0, 90)}"` : ""}`,
		);
		const when = beat.endSec == null ? `from ${beatClock(beat.startSec)}` : `${beatClock(beat.startSec)}–${beatClock(beat.endSec)}`;
		return `BEAT ${beat.id} (${when}): ${beat.label}\n${rows.length ? rows.join("\n") : "  (no candidates; answer null)"}`;
	});
	const rules = [
		spec.brandTerms.length ? `Brand spelling: ${spec.brandTerms.join(", ")}.` : "",
		spec.banned.topics.length || spec.banned.phrases.length
			? `Never: ${[...spec.banned.topics, ...spec.banned.phrases].join(", ")}.`
			: "",
		spec.hookSubjects.length ? `Strong hooks: ${spec.hookSubjects.join(", ")}.` : "",
		claimTone.trim() ? `${claimTone.trim()} This applies to the hook line and the caption.` : "",
	].filter(Boolean);
	return `SOURCES:\n${srcLines}\n\n${beatBlocks.join("\n\n")}\n\n${rules.join(" ")}\nPick the strongest candidate for each beat (prefer different moments, in time order when it reads well). Reply with JSON only: {"picks":[{"beat":"${spec.beats[0]?.id ?? "hook"}","candidate":1}],"hook":"...","caption":"..."}`;
}

export function validateBeatPick(raw: unknown, spec: ClipSpec, candidates: CandidatesByBeat): BeatPick {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const r = raw as Record<string, unknown>;
	if (!Array.isArray(r.picks)) throw new Error("picks must be a list");
	const seen = new Set<string>();
	const picks: BeatPick["picks"] = [];
	for (const item of r.picks) {
		if (!item || typeof item !== "object") continue;
		const p = item as Record<string, unknown>;
		const beat = typeof p.beat === "string" ? p.beat : "";
		if (!spec.beats.some((b) => b.id === beat)) throw new Error(`unknown beat "${beat}"`);
		if (seen.has(beat)) continue;
		seen.add(beat);
		const n = candidates[beat]?.length ?? 0;
		let candidate: number | null = null;
		if (typeof p.candidate === "number" && Number.isInteger(p.candidate)) {
			if (p.candidate < 1 || p.candidate > n) throw new Error(`beat ${beat} has candidates 1–${n}, not ${p.candidate}`);
			candidate = p.candidate;
		}
		picks.push({ beat, candidate });
	}
	for (const beat of spec.beats) {
		if (!seen.has(beat.id)) throw new Error(`no pick for beat ${beat.id}`);
	}
	return {
		picks,
		hook: typeof r.hook === "string" ? r.hook.trim().slice(0, 80) : "",
		caption: typeof r.caption === "string" ? r.caption.trim().slice(0, 300) : "",
	};
}

/** No model: the strongest candidate per beat, the first beat's excerpt as the hook. */
export function heuristicBeatPick(spec: ClipSpec, candidates: CandidatesByBeat): BeatPick {
	const picks = spec.beats.map((beat) => ({ beat: beat.id, candidate: candidates[beat.id]?.length ? 1 : null }));
	const first = candidates[spec.beats[0]?.id ?? ""]?.[0];
	const hook = first?.excerpt ? first.excerpt.split(" ").slice(0, 7).join(" ") : spec.hookSubjects[0] ?? "";
	return { picks, hook, caption: "" };
}

/**
 * The hook line and caption with only figures the picked moments state
 * (title-figures.ts): a figure they do not say, or say for another period, is
 * taken out. A hook left under two words becomes the first moment's opening
 * words, as with no model. No model call.
 */
export function groundBeatPick(pick: BeatPick, spec: ClipSpec, candidates: CandidatesByBeat): BeatPick {
	const picked = pick.picks
		.map((p) => (p.candidate == null ? undefined : candidates[p.beat]?.find((c) => c.id === p.candidate)))
		.filter((c): c is BeatCandidate => !!c);
	const ground = picked.map((c) => c.excerpt).join("\n");
	if (!ground.trim()) return pick;
	const fix = (text: string): string => {
		const check = checkTitleFigures(text, ground);
		return check.ok ? text : stripFigures(text, check.problems);
	};
	let hook = fix(pick.hook);
	if (hook !== pick.hook && hook.split(/\s+/).filter(Boolean).length < 2) {
		hook = heuristicBeatPick(spec, candidates).hook;
	}
	return { ...pick, hook, caption: pick.caption ? fix(pick.caption) : pick.caption };
}

// ─── The storyboard ──────────────────────────────────────────────────────────

export interface BeatStoryboard {
	slides: SlidePlanItem[];
	/** Beats that had no candidate, so the card can say what footage is missing. */
	missing: ClipBeat[];
	caption: string;
}

/** Clip shots in beat order. The brand beat carries a timed name card with the brand term. */
export function storyboardFromBeatPicks(
	spec: ClipSpec,
	candidates: CandidatesByBeat,
	pick: BeatPick,
	sources: EvidenceSource[],
): BeatStoryboard {
	const slides: SlidePlanItem[] = [];
	const missing: ClipBeat[] = [];
	spec.beats.forEach((beat, beatIndex) => {
		const chosen = pick.picks.find((p) => p.beat === beat.id);
		const candidate = chosen?.candidate ? candidates[beat.id]?.[chosen.candidate - 1] : undefined;
		if (!candidate) {
			missing.push(beat);
			return;
		}
		const source = sources[candidate.source];
		const brand = beat.requires.onScreenAny?.[0] ?? (beat.requires.spokenAny?.some((s) => spec.brandTerms.includes(s)) ? spec.brandTerms[0] : undefined);
		const isHook = beatIndex === 0;
		const shotLength = candidate.toSec - candidate.fromSec;
		const base: SlidePlanItem = {
			format: "clip",
			title: "",
			lines: [],
			videoFrom: "source",
			videoUrl: source.file.url ?? "",
			fromSec: candidate.fromSec,
			toSec: candidate.toSec,
			beat: beat.label,
			sourceRef: { provider: source.file.provider, fileId: source.file.fileId, name: source.file.name },
		};
		if (isHook && pick.hook) {
			slides.push({ ...base, format: "lower_third", title: pick.hook, lines: [] });
			return;
		}
		if (brand) {
			// The name card runs for the beat window inside the shot, never past it.
			const windowEnd = beat.endSec != null ? Math.min(shotLength, beat.endSec - beat.startSec) : shotLength;
			slides.push({
				...base,
				format: "lower_third",
				title: brand,
				lines: beat.note ? [beat.note.slice(0, 60)] : [],
				overlayAt: { startSec: 0, endSec: Math.max(MIN_SPAN, windowEnd) },
			});
			return;
		}
		slides.push(base);
	});
	return { slides, missing, caption: pick.caption };
}

// ─── Spans ───────────────────────────────────────────────────────────────────

/** The spans a built clip was cut from, in play order, for pipeline_queue.source_spans. */
export function sourceSpansFromSlides(
	slides: SlidePlanItem[],
): Array<{ provider: string; providerFileId: string; fromSec: number; toSec: number }> {
	const out: Array<{ provider: string; providerFileId: string; fromSec: number; toSec: number }> = [];
	for (const slide of slides) {
		if (slide.videoFrom !== "source" || slide.fromSec == null || slide.toSec == null) continue;
		if (!slide.sourceRef) continue;
		out.push({
			provider: slide.sourceRef.provider,
			providerFileId: slide.sourceRef.fileId,
			fromSec: slide.fromSec,
			toSec: slide.toSec,
		});
	}
	return out;
}

/** Seconds the storyboard plays, for the card header. */
export function storyboardSeconds(slides: SlidePlanItem[]): number {
	return slides.reduce((sum, s) => sum + ((s.toSec ?? 0) - (s.fromSec ?? 0)), 0);
}
