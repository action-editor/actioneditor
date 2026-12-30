/**
 * Clip ideas put together from cards.
 *
 * The candidates come from the cards and the links between them, with no
 * model: a question with the reply it leads to, a claim with its proof, and
 * runs of neighbouring cards on one subject. Their edges are card edges, so
 * they start and end on a sentence and a speaker turn. One model call then
 * reads the candidates as card summaries, a fraction of the transcript, and
 * picks, titles and scores the best.
 *
 * Pure: the caller supplies the model call.
 */

import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "@/lib/ai-director/structured";
import type { ClipSlot } from "@/lib/bulk-generate/clip-slots";
import type { ClipSpan } from "@/lib/bulk-generate/clip-spans";
import type { ClipLink, LinkKind } from "@/lib/clip/links/types";
import { roomFor } from "@/lib/clip/title-language";
import { LINKS } from "@/lib/linking/registry";
import { shareOfShorter } from "@/lib/linking/spans";
import type { Card, CardRole } from "./types";

export interface CardIdeaOptions {
	minSec?: number;
	maxSec?: number;
	/** Join a question or claim to an answer or proof from elsewhere in the file. */
	joined?: boolean;
	/** Stretches already made into clips; candidates on them are left out. */
	taken?: ReadonlyArray<{ start_sec: number; end_sec: number }>;
	maxCandidates?: number;
}

export interface CardCandidate {
	/** 1-based, as the model sees it. */
	id: number;
	/** Indices into the speech cards, in play order. */
	cards: number[];
	/** The stretches played, in play order: one for a run, two or more when joined. */
	spans: Array<{ t0: number; t1: number }>;
	joined: boolean;
	/** The link the candidate is built on, when it is a chain. */
	link?: LinkKind;
	seconds: number;
	score: number;
	why: string;
}

const OPENERS: ReadonlySet<CardRole> = new Set(["question", "claim", "number", "story"]);
const LANDERS: ReadonlySet<CardRole> = new Set(["answer", "proof", "number", "advice"]);
/** A hook taken from elsewhere is a line, not a stretch. */
const JOINED_HOOK_MAX_SEC = 14;

function at(speech: readonly Card[], end: { t0: number; t1: number }): number {
	return speech.findIndex((c) => Math.abs(c.t0 - end.t0) < 0.05 && Math.abs(c.t1 - end.t1) < 0.05);
}

function sharesTopic(a: Card, b: Card): boolean {
	const topics = a.signposts.filter((s) => s.kind === "topic");
	if (topics.length === 0 || !b.signposts.some((s) => s.kind === "topic")) return true;
	return topics.some((t) => b.signposts.some((s) => s.kind === "topic" && s.key === t.key));
}

/** Cards from `from` onward while they follow on and the stretch stays under `maxSec`; stops once it is long enough and the subject changes. */
function runFrom(speech: readonly Card[], from: number, minSec: number, maxSec: number, target: number): number[] {
	const out = [from];
	for (let j = from + 1; j < speech.length; j++) {
		const prev = speech[j - 1];
		const next = speech[j];
		const length = prev.t1 - speech[from].t0;
		if (next.t0 - prev.t1 > 2.5) break;
		if (next.t1 - speech[from].t0 > maxSec) break;
		if (length >= minSec && (!sharesTopic(speech[from], next) || length >= target)) break;
		out.push(j);
	}
	return out;
}

const overlapShare = shareOfShorter;

/** The longest stretch a candidate plays: what "the same clip" is judged on. */
function body(c: CardCandidate): { t0: number; t1: number } {
	return c.spans.reduce((best, s) => (s.t1 - s.t0 > best.t1 - best.t0 ? s : best), c.spans[0]);
}

/**
 * Every clip the cards could make, strongest first. `speech` is the file's
 * speech cards in time order; `links` are the links between them.
 */
export function cardCandidates(speech: readonly Card[], links: readonly ClipLink[], opts: CardIdeaOptions = {}): CardCandidate[] {
	const minSec = opts.minSec ?? 15;
	const maxSec = Math.max(minSec + 5, opts.maxSec ?? 60);
	const target = (minSec + maxSec) / 2;
	const found: Array<Omit<CardCandidate, "id">> = [];
	const fit = (seconds: number) => 0.1 * (1 - Math.min(1, Math.abs(seconds - target) / target));
	const roleScore = (cards: number[]) =>
		(OPENERS.has(speech[cards[0]].role ?? "other") ? 0.2 : 0) + (cards.slice(1).some((i) => LANDERS.has(speech[i].role ?? "other")) ? 0.15 : 0);

	// Chains: a card and the one a link says it leads to.
	for (const link of links) {
		if (!LINKS[link.kind].leads) continue;
		const a = at(speech, link.a);
		const b = at(speech, link.b);
		if (a < 0 || b < 0 || a === b) continue;
		if (link.kind === "response" && speech[a].role !== "question") continue;
		const close = b > a && speech[b].t0 - speech[a].t1 < 4;
		if (close) {
			// The answer runs on until the clip is long enough.
			const cards = runFrom(speech, a, minSec, maxSec, target);
			if (!cards.includes(b)) continue;
			const seconds = speech[cards[cards.length - 1]].t1 - speech[a].t0;
			if (seconds < minSec || seconds > maxSec) continue;
			found.push({
				cards,
				spans: [{ t0: speech[a].t0, t1: speech[cards[cards.length - 1]].t1 }],
				joined: false,
				link: link.kind,
				seconds,
				score: 0.45 + link.strength * 0.2 + roleScore(cards) + fit(seconds),
				why: LINKS[link.kind].pair ?? "one card leads to the next",
			});
			continue;
		}
		if (!opts.joined || speech[a].t1 - speech[a].t0 > JOINED_HOOK_MAX_SEC) continue;
		const tail = runFrom(speech, b, minSec * 0.6, maxSec - (speech[a].t1 - speech[a].t0), target);
		if (tail.includes(a)) continue;
		const bodySpan = { t0: speech[b].t0, t1: speech[tail[tail.length - 1]].t1 };
		const seconds = speech[a].t1 - speech[a].t0 + (bodySpan.t1 - bodySpan.t0);
		if (seconds < minSec || seconds > maxSec || overlapShare(speech[a], bodySpan) > 0) continue;
		found.push({
			cards: [a, ...tail],
			spans: [{ t0: speech[a].t0, t1: speech[a].t1 }, bodySpan],
			joined: true,
			link: link.kind,
			seconds,
			score: 0.4 + link.strength * 0.2 + roleScore([a, ...tail]) + fit(seconds),
			why: `${LINKS[link.kind].pair ?? "two linked moments"}, from different places in the video`,
		});
	}

	// Runs: neighbouring cards on one subject.
	for (let i = 0; i < speech.length; i++) {
		const cards = runFrom(speech, i, minSec, maxSec, target);
		const seconds = speech[cards[cards.length - 1]].t1 - speech[i].t0;
		if (seconds < minSec || seconds > maxSec) continue;
		const topic = speech[i].signposts.find((s) => s.kind === "topic")?.label;
		found.push({
			cards,
			spans: [{ t0: speech[i].t0, t1: speech[cards[cards.length - 1]].t1 }],
			joined: false,
			seconds,
			score: 0.3 + roleScore(cards) + fit(seconds),
			why: topic ? `a stretch about ${topic}` : "a stretch that stands on its own",
		});
	}

	const taken = (opts.taken ?? []).map((t) => ({ t0: t.start_sec, t1: t.end_sec }));
	const kept: Array<Omit<CardCandidate, "id">> = [];
	for (const c of found.sort((x, y) => y.score - x.score)) {
		const mine = body(c as CardCandidate);
		if (taken.some((t) => overlapShare(t, mine) > 0.6)) continue;
		if (kept.some((k) => k.joined === c.joined && overlapShare(body(k as CardCandidate), mine) > 0.6)) continue;
		kept.push(c);
		if (kept.length >= (opts.maxCandidates ?? 24)) break;
	}
	return kept.map((c, i) => ({ ...c, id: i + 1 }));
}

// ─── The pick ────────────────────────────────────────────────────────────────

export const CARD_PICK_SYSTEM =
	"You choose the best short social clips from a list of candidates, each described by summaries of what is said in it. Judge whether a viewer who has seen nothing else would stop, follow it and feel it finished. Titles use only what the candidate says. Reply with JSON only.";

function clock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function line(card: Card): string {
	const said = card.summary || (card.text ?? "").split(/\s+/).slice(0, 14).join(" ");
	return `${card.role && card.role !== "other" ? `${card.role}: ` : ""}${said}`;
}

export function cardPickPrompt(
	speech: readonly Card[],
	candidates: readonly CardCandidate[],
	count: number,
	opts: { brief?: string; claimTone?: string; language?: string } = {},
): string {
	const rows = candidates.map((c) => {
		const where = c.spans.map((s) => `${clock(s.t0)}–${clock(s.t1)}`).join(" + ");
		const said = c.cards.slice(0, 8).map((i) => `"${line(speech[i])}"`).join(" / ");
		return `${c.id}. ${where} (${Math.round(c.seconds)}s) ${c.why}\n   ${said}`;
	});
	const language = opts.language ? `, ${opts.language}` : "";
	const rules = [opts.brief?.trim() ? `The clips are for: ${opts.brief.trim().slice(0, 400)}` : "", opts.claimTone?.trim() ?? ""].filter(Boolean).join(" ");
	return `CANDIDATE CLIPS from one video:\n${rows.join("\n")}\n\n${rules ? `${rules}\n` : ""}Pick the ${Math.min(count, candidates.length)} best, each on a different point. For each give "candidate" (its number), "title" (under 9 words${language}, from what is said; no figure the candidate does not state), "reason" (one sentence${language && `${language},`} on why a viewer would watch), "score" 1 to 10 for the clip as a whole and "hook" 1 to 10 for its opening. Reply with JSON only: {"picks":[{"candidate":1,"title":"...","reason":"...","score":8,"hook":7}]}`;
}

export function cardPickSchema(candidates: number, count: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			picks: {
				type: "array",
				minItems: 1,
				maxItems: Math.max(1, Math.min(count, candidates)),
				items: {
					type: "object",
					properties: {
						candidate: { type: "integer", minimum: 1, maximum: candidates },
						title: { type: "string" },
						reason: { type: "string" },
						score: { type: "number", minimum: 1, maximum: 10 },
						hook: { type: "number", minimum: 1, maximum: 10 },
					},
					required: ["candidate", "title", "reason", "score"],
				},
			},
		},
		required: ["picks"],
	};
}

export interface CardPick {
	candidate: number;
	title: string;
	reason: string;
	score: number;
	hook: number;
}

export function cardPicksFromReply(raw: unknown, candidates: number, count: number): CardPick[] {
	if (!raw || typeof raw !== "object" || !Array.isArray((raw as { picks?: unknown }).picks)) throw new Error("picks must be a list");
	const out: CardPick[] = [];
	const seen = new Set<number>();
	for (const item of (raw as { picks: unknown[] }).picks) {
		const p = (item ?? {}) as Record<string, unknown>;
		const candidate = Number(p.candidate);
		if (!Number.isInteger(candidate) || candidate < 1 || candidate > candidates) throw new Error(`candidate ${String(p.candidate)} is not one of 1–${candidates}`);
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		const title = typeof p.title === "string" ? p.title.replace(/\s+/g, " ").trim().slice(0, 90) : "";
		if (!title) throw new Error(`candidate ${candidate} needs a title`);
		const score = Math.max(1, Math.min(10, Number(p.score) || 5));
		out.push({
			candidate,
			title,
			reason: typeof p.reason === "string" ? p.reason.replace(/\s+/g, " ").trim().slice(0, 240) : "",
			score,
			hook: Math.max(1, Math.min(10, Number(p.hook) || score)),
		});
		if (out.length >= count) break;
	}
	if (out.length === 0) throw new Error("no usable pick");
	return out;
}

/** No model: the strongest candidates, titled from their first card. */
export function heuristicCardPicks(speech: readonly Card[], candidates: readonly CardCandidate[], count: number): CardPick[] {
	return candidates.slice(0, count).map((c) => {
		const first = speech[c.cards[0]];
		const title = (first.summary || (first.text ?? "")).split(/\s+/).slice(0, 9).join(" ");
		const score = Math.max(1, Math.min(10, Math.round(c.score * 10)));
		return { candidate: c.id, title, reason: `Built from ${c.why}.`, score, hook: score };
	});
}

// ─── Ideas ───────────────────────────────────────────────────────────────────

/** A clip idea as the transcript row stores it (the fields LLMDetectedSegment has). */
export interface CardIdea {
	start_sec: number;
	end_sec: number;
	text: string;
	word_count: number;
	score: number;
	title: string;
	reason: string;
	hook_quality: number;
	completeness: number;
	engagement: number;
	suggested_platform: string;
	detection_method: "llm" | "heuristic";
	/** How the idea was made, so the two paths can be told apart. */
	madeFrom: "cards";
	spans?: ClipSpan[];
	slots?: ClipSlot[];
}

export function ideaFromPick(speech: readonly Card[], candidate: CardCandidate, pick: CardPick, byModel: boolean): CardIdea {
	const main = body(candidate);
	const said = (span: { t0: number; t1: number }) =>
		candidate.cards
			.map((i) => speech[i])
			.filter((c) => c.t0 >= span.t0 - 0.05 && c.t1 <= span.t1 + 0.05)
			.map((c) => (c.text ?? "").trim())
			.filter(Boolean)
			.join(" ");
	const text = candidate.spans.map(said).filter(Boolean).join(" … ");
	const idea: CardIdea = {
		start_sec: main.t0,
		end_sec: main.t1,
		text,
		word_count: text.split(/\s+/).filter(Boolean).length,
		score: Math.round(pick.score * 10) / 100,
		title: pick.title,
		reason: pick.reason || `Built from ${candidate.why}.`,
		hook_quality: pick.hook,
		completeness: candidate.link ? 8 : 6,
		engagement: pick.score,
		suggested_platform: "tiktok",
		detection_method: byModel ? "llm" : "heuristic",
		madeFrom: "cards",
	};
	if (candidate.joined && candidate.spans.length >= 2) {
		idea.spans = candidate.spans.map((s) => ({ startSec: s.t0, endSec: s.t1 }));
		idea.slots = candidate.spans.map((s) => ({
			role: s === main ? "body" : candidate.spans.indexOf(s) < candidate.spans.indexOf(main) ? "hook" : "payoff",
			chosen: 0,
			options: [{ startSec: s.t0, endSec: s.t1, text: said(s) }],
		}));
	}
	return idea;
}

export interface CardIdeasResult {
	ideas: CardIdea[];
	candidates: number;
	review: "model" | "heuristic";
}

/** Up to `count` ideas from a file's cards. Empty when the cards make no candidate of the asked length. */
export async function ideasFromCards(
	cards: readonly Card[],
	links: readonly ClipLink[],
	count: number,
	complete: StructuredCompleteFn,
	opts: CardIdeaOptions & {
		brief?: string;
		claimTone?: string;
		/** What titles and reasons are written in, as "in Hindi" (lib/clip/title-language.ts). Unset for English. */
		language?: string;
		signal?: AbortSignal;
	} = {},
): Promise<CardIdeasResult> {
	const speech = cards.filter((c) => c.kind === "speech").sort((a, b) => a.t0 - b.t0);
	const candidates = cardCandidates(speech, links, opts);
	if (candidates.length === 0 || count <= 0) return { ideas: [], candidates: 0, review: "heuristic" };
	let picks: CardPick[];
	let review: CardIdeasResult["review"] = "model";
	try {
		picks = await completeStructuredWith(complete, {
			prompt: cardPickPrompt(speech, candidates, count, opts),
			systemPrompt: CARD_PICK_SYSTEM,
			maxTokens: roomFor(160 + Math.min(count, candidates.length) * 90, opts.language),
			temperature: 0.3,
			schema: cardPickSchema(candidates.length, count),
			signal: opts.signal,
			validate: (raw) => cardPicksFromReply(raw, candidates.length, count),
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		picks = heuristicCardPicks(speech, candidates, count);
		review = "heuristic";
	}
	const ideas = picks
		.map((p) => {
			const c = candidates.find((x) => x.id === p.candidate);
			return c ? ideaFromPick(speech, c, p, review === "model") : null;
		})
		.filter((i): i is CardIdea => !!i)
		.sort((a, b) => b.score - a.score);
	return { ideas, candidates: candidates.length, review };
}
