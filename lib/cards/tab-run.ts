/**
 * The cards work a person starts from the previewer: check the cuts, then
 * write each speech card's summary, role and topics, a batch at a time, with
 * each batch saved before the next is asked. Stopping keeps what was saved,
 * and the next run reads only the cards still unread.
 *
 * Two homes. A library file's cards live on the server, so the answers are
 * posted to the cards routes. A file that is only on this device is cut,
 * read and saved here, and nothing leaves the browser unless the model
 * itself runs in the cloud.
 *
 * Pure but for the `fetch` and `save` the caller hands in.
 */

import type { StructuredCompleteFn } from "@/lib/ai-director/structured";
import { normalizeTranscriptWords } from "@/lib/transcript/words";
import { buildCards, type CardBuild, type CardOverview, type CardWord, cardsOfGroups, speechGroups, turnsOf } from "./chunk";
import { LABEL_BATCH, labelCards } from "./label";
import { applySeamAnswers, askSeams, SEAM_BATCH, type Seam, type SeamAnswer, seamsToCheck } from "./refine";
import type { Card } from "./types";

/** The most seam text one question carries, so it fits the cloud route's prompt limit. */
export const SEAM_PROMPT_CHARS = 8000;

export interface CardsRunFile {
	provider: string;
	fileId: string;
	sourceId?: string;
}

export interface CardsRunProgress {
	step: "cuts" | "summaries";
	done: number;
	total: number;
}

export interface CardsRunResult {
	/** Speech cards a model read in this run. */
	labelled: number;
	/** Speech cards whose batch came back unreadable; they are asked about again next time. */
	unread: number;
	moved: number;
	joined: number;
	stopped: boolean;
}

export interface CardsRunOpts {
	signal?: AbortSignal;
	onProgress?: (progress: CardsRunProgress) => void;
}

type SeamLines = Pick<Seam, "lines" | "cut">;

/** Seams in batches a model can answer in one go: no more than SEAM_BATCH, and no more text than the limit. */
export function seamBatches<T extends SeamLines>(seams: readonly T[], maxChars = SEAM_PROMPT_CHARS): T[][] {
	const out: T[][] = [];
	let cur: T[] = [];
	let chars = 0;
	for (const seam of seams) {
		const size = seam.lines.reduce((n, line) => n + line.length + 8, 40);
		if (cur.length > 0 && (cur.length >= SEAM_BATCH || chars + size > maxChars)) {
			out.push(cur);
			cur = [];
			chars = 0;
		}
		cur.push(seam);
		chars += size;
	}
	if (cur.length) out.push(cur);
	return out;
}

async function askAllSeams(
	seams: readonly SeamLines[],
	complete: StructuredCompleteFn,
	opts: CardsRunOpts,
): Promise<{ answers: SeamAnswer[]; skipped: number }> {
	const answers: SeamAnswer[] = [];
	let skipped = 0;
	let at = 0;
	opts.onProgress?.({ step: "cuts", done: 0, total: seams.length });
	for (const batch of seamBatches(seams)) {
		if (opts.signal?.aborted) break;
		const got = await askSeams(batch, complete, { signal: opts.signal });
		for (const a of got.answers) answers.push({ seam: at + a.seam, start: a.start });
		skipped += got.skipped;
		at += batch.length;
		opts.onProgress?.({ step: "cuts", done: at, total: seams.length });
	}
	return { answers, skipped };
}

const topicsOf = (cards: readonly Card[]) => [...new Set(cards.flatMap((c) => c.signposts.filter((s) => s.kind === "topic").map((s) => s.label)))];

type LinkEnds = { a: { t0: number; t1: number }; b: { t0: number; t1: number }; kind: string; why?: string };

/** Read the unread speech cards a batch at a time; `onBatch` saves each batch before the next is asked. */
async function labelInBatches(
	file: CardsRunFile,
	cards: Card[],
	complete: StructuredCompleteFn,
	opts: CardsRunOpts,
	onBatch: (batch: Card[], links: LinkEnds[]) => Promise<void>,
): Promise<{ labelled: number; unread: number }> {
	const unread = cards.filter((c) => c.kind === "speech" && !c.labelled && (c.text ?? "").trim());
	let labelled = 0;
	let missed = 0;
	opts.onProgress?.({ step: "summaries", done: 0, total: unread.length });
	for (let at = 0; at < unread.length; at += LABEL_BATCH) {
		if (opts.signal?.aborted) break;
		const batch = unread.slice(at, at + LABEL_BATCH);
		const result = await labelCards(file, batch, complete, { knownTopics: topicsOf(cards), signal: opts.signal });
		if (opts.signal?.aborted && result.labelled === 0) break;
		labelled += result.labelled;
		missed += result.fallback;
		await onBatch(
			batch,
			result.links.map((l) => ({ a: { t0: l.a.t0, t1: l.a.t1 }, b: { t0: l.b.t0, t1: l.b.t1 }, kind: l.kind, why: l.why })),
		);
		opts.onProgress?.({ step: "summaries", done: Math.min(unread.length, at + LABEL_BATCH), total: unread.length });
	}
	return { labelled, unread: missed };
}

// ─── A library file ──────────────────────────────────────────────────────────

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function readJson<T>(res: Response, fallback: string): Promise<T> {
	const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
	if (!res.ok || !body) throw new Error(body?.error ?? fallback);
	return body;
}

/** Check the cuts and write the summaries of a library file, posting each batch to the cards routes. */
export async function runAccountCards(
	file: CardsRunFile,
	complete: StructuredCompleteFn,
	opts: CardsRunOpts & { fetch?: Fetch } = {},
): Promise<CardsRunResult> {
	const call: Fetch = opts.fetch ?? ((input, init) => fetch(input, init));
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	const post = (path: string, body: Record<string, unknown>) =>
		call(path, {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}), ...body }),
		});
	const out: CardsRunResult = { labelled: 0, unread: 0, moved: 0, joined: 0, stopped: false };

	// Cuts first, so the summaries are written for the cards that stay.
	const cuts = await readJson<{ refined?: boolean; seams?: SeamLines[] }>(await call(`/api/cards/seams?${q}`, { credentials: "same-origin" }), "Couldn't read the cuts");
	if (!cuts.refined) {
		const seams = cuts.seams ?? [];
		const { answers, skipped } = await askAllSeams(seams, complete, opts);
		if (opts.signal?.aborted) return { ...out, stopped: true };
		// Nothing to ask marks the file checked too, so it is not asked about again.
		if (seams.length === 0 || skipped < seams.length) {
			const applied = await readJson<{ moved?: number; joined?: number }>(await post("/api/cards/seams", { answers }), "Couldn't save the cuts");
			out.moved = applied.moved ?? 0;
			out.joined = applied.joined ?? 0;
		}
	}

	const read = await readJson<{ cards?: Card[] }>(await call(`/api/cards?${q}`, { credentials: "same-origin" }), "Couldn't read the cards");
	const cards = (read.cards ?? []).map((c) => ({ ...c, signposts: Array.isArray(c.signposts) ? c.signposts : [] }));
	const done = await labelInBatches(file, cards, complete, opts, async (batch, links) => {
		const labels = batch
			.filter((c) => c.labelled && c.summary)
			.map((c) => ({ t0: c.t0, t1: c.t1, summary: c.summary, role: c.role, topics: c.signposts.filter((s) => s.kind === "topic").map((s) => s.label) }));
		if (labels.length === 0) return;
		await readJson(await post("/api/cards/label", { labels, links }), "Couldn't save the summaries");
	});
	return { ...out, ...done, stopped: !!opts.signal?.aborted };
}

// ─── A file that is only on this device ──────────────────────────────────────

/** What this browser keeps of a device-only file's cards: the speech cards with what a model wrote, and the links it found. */
export interface SavedCards {
	/** The words and voices the cuts were made from. */
	stamp: string;
	speech: Card[];
	/** True when a model has checked the cuts. */
	refined: boolean;
	links: LinkEnds[];
	updatedAt: number;
}

export interface LocalCardInput {
	file: CardsRunFile;
	words: readonly CardWord[];
	overview: CardOverview | null;
	saved: SavedCards | null;
}

const ms = (sec: number) => Math.round(sec * 1000);
const edge = (n: { t0: number; t1: number }) => `${ms(n.t0)}-${ms(n.t1)}`;

/** Saved cuts hold while the words and the voice turns are the ones they were made from. */
export function cardsStamp(words: readonly CardWord[], overview: CardOverview | null): string {
	const last = words.length ? ms(words[words.length - 1].end) : 0;
	return `${words.length}:${last}:${turnsOf(overview).length}`;
}

export interface LocalCardSet {
	cards: Card[];
	links: LinkEnds[];
	/** True when every speech card has been read by a model. */
	labelled: boolean;
	refined: boolean;
}

function keptOf(input: LocalCardInput): SavedCards | null {
	return input.saved && input.saved.stamp === cardsStamp(input.words, input.overview) ? input.saved : null;
}

/**
 * The words cards are cut from: as they read (lib/transcript/words.ts). The
 * stamp stays on the words as stored, so saved cuts hold.
 */
function cutWords(input: LocalCardInput): CardWord[] {
	return normalizeTranscriptWords(input.words);
}

function buildWith(input: LocalCardInput, speech: readonly Card[] | null): CardBuild {
	return buildCards(input.file, cutWords(input), input.overview, speech ? { speech: speech.map((c) => ({ ...c, signposts: [...c.signposts] })) } : {});
}

function linksOf(build: CardBuild, saved: readonly LinkEnds[]): LinkEnds[] {
	const speech = new Set(build.cards.filter((c) => c.kind === "speech").map(edge));
	const seen = new Set<string>();
	const out: LinkEnds[] = [];
	for (const l of [...build.links.map((x) => ({ a: { t0: x.a.t0, t1: x.a.t1 }, b: { t0: x.b.t0, t1: x.b.t1 }, kind: x.kind as string, why: x.why })), ...saved]) {
		const key = `${edge(l.a)}:${edge(l.b)}:${l.kind}`;
		if (seen.has(key) || !speech.has(edge(l.a)) || !speech.has(edge(l.b))) continue;
		seen.add(key);
		out.push(l);
	}
	return out;
}

/** A device-only file's cards, from its words, what its vision index saw, and what was saved of an earlier run. No model, no network. */
export function localCardSet(input: LocalCardInput): LocalCardSet {
	const kept = keptOf(input);
	const build = buildWith(input, kept?.speech ?? null);
	const speech = build.cards.filter((c) => c.kind === "speech");
	return {
		cards: build.cards,
		links: linksOf(build, kept?.links ?? []),
		labelled: speech.length > 0 && speech.every((c) => c.labelled),
		refined: !!kept?.refined,
	};
}

/** Check the cuts and write the summaries of a device-only file; `save` keeps each step in this browser. */
export async function runLocalCards(
	input: LocalCardInput,
	complete: StructuredCompleteFn,
	opts: CardsRunOpts & { save: (cards: SavedCards) => Promise<void> },
): Promise<CardsRunResult> {
	const stamp = cardsStamp(input.words, input.overview);
	const kept = keptOf(input);
	const out: CardsRunResult = { labelled: 0, unread: 0, moved: 0, joined: 0, stopped: false };
	let speech: Card[] | null = kept ? kept.speech : null;
	let refined = !!kept?.refined;
	let links: LinkEnds[] = kept?.links ?? [];
	const keep = (cards: readonly Card[]) => opts.save({ stamp, speech: cards.map((c) => ({ ...c, signposts: [...c.signposts] })), refined, links, updatedAt: Date.now() });

	if (!refined) {
		const groups = speechGroups(cutWords(input), turnsOf(input.overview));
		const seams = seamsToCheck(groups);
		const { answers, skipped } = await askAllSeams(seams, complete, opts);
		if (opts.signal?.aborted) return { ...out, stopped: true };
		if (seams.length === 0 || skipped < seams.length) {
			const outcome = applySeamAnswers(groups, seams, answers);
			const cut = cardsOfGroups(outcome.groups);
			// What a model wrote stays with a card whose edges and words did not move.
			const old = new Map((speech ?? []).map((c) => [edge(c), c]));
			speech = cut.map((c) => {
				const had = old.get(edge(c));
				return had && had.text === c.text ? { ...c, summary: had.summary, role: had.role ?? c.role, labelled: had.labelled, signposts: had.signposts.filter((s) => s.kind === "topic") } : c;
			});
			refined = true;
			out.moved = outcome.moved;
			out.joined = outcome.joined;
			await keep(speech);
		}
	}

	const build = buildWith(input, speech);
	const cards = build.cards.filter((c) => c.kind === "speech");
	const done = await labelInBatches(input.file, cards, complete, opts, async (_batch, found) => {
		links = [...links, ...found];
		await keep(cards);
	});
	return { ...out, ...done, stopped: !!opts.signal?.aborted };
}

// ─── Where the model runs ────────────────────────────────────────────────────

/** What this device can do with the browser model: on its graphics card, on its processor (slow), or not at all (a phone). */
export type BrowserModelFit = "gpu" | "cpu" | "none";

export type CardsWorkPlan =
	/** The model runs in this tab. Nothing is sent anywhere. */
	| { run: "here"; slow: boolean }
	/** The model runs on our servers; `orHere` when this tab can take over if the plan does not cover it. */
	| { run: "cloud"; orHere: boolean }
	/** A guest on a device that cannot run the model: the work needs an account. */
	| { run: "signup" };

/**
 * A device that can run the model does, for everyone. One that would be slow
 * sends an account's library file to the cloud and falls back here when the
 * plan does not cover that; a file that is only on this device stays here.
 * One that cannot run it at all needs the cloud: a guest is asked to sign up,
 * and an account whose plan does not cover it to upgrade.
 */
export function cardsWorkPlan(who: { fit: BrowserModelFit; guest: boolean; local: boolean }): CardsWorkPlan {
	if (who.fit === "gpu") return { run: "here", slow: false };
	if (who.fit === "cpu" && (who.guest || who.local)) return { run: "here", slow: true };
	if (who.guest) return { run: "signup" };
	return { run: "cloud", orHere: who.fit === "cpu" };
}
