/**
 * A meaning search's words as a bge-small vector, for the server.
 *
 * A box that reports `text_embed` (the Salad vision replicas, once their
 * image bakes the two files) answers POST /control/embed-query: the query
 * with bge's instruction in front, on its CPU, beside the job slot, as CLIP's
 * looks-like queries reach /control/embed-text (lib/media/search/visual-runner.ts).
 * The vectors are the ones a tab and a box give cards
 * (lib/text-embed/shared/recipe.ts), so a query from here meets cards made
 * anywhere.
 *
 * Every answer is data, never an exception: with no such box, or none that
 * answers in time, the caller gets MEANING_SEARCH_UNAVAILABLE and goes on
 * with word search. Answers are kept by model and text, a bounded number of
 * them. After MEANING_BREAKER_FAILURES asks in MEANING_BREAKER_WINDOW_MS that
 * no box answered, asks stop for MEANING_BREAKER_HOLD_MS and are answered
 * "unavailable" at once; then one ask tries the boxes again, as the store's
 * breaker does (lib/source/store/turbopuffer.ts).
 *
 * Server only (it reads the fleet); a tab embeds its own query with
 * packages/actioneditor-editor/services/browser-text-embed/cards.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type EditorVisionMachine, textEmbedBoxSees } from "@/lib/fleet/editor-vision-fallback";
import { PRESENCE_WINDOW_MS } from "@/lib/fleet/types";
import { EMBED_CARDS_MODEL, MEANING_SEARCH_UNAVAILABLE } from "./cards-job";
import { MEANING_DIM as TEXT_EMBED_DIM } from "./shared/multilingual";

export { MEANING_SEARCH_UNAVAILABLE };

/** One box's wait: a query is milliseconds of work on its CPU. */
export const MEANING_QUERY_TIMEOUT_MS = 5_000;
/** Boxes asked for one query before it is called unavailable. */
export const MEANING_QUERY_MAX_TARGETS = 2;
/** Answers kept, oldest out first. */
export const MEANING_QUERY_CACHE_MAX = 500;
/** A longer query is answered but not kept. */
export const MEANING_QUERY_CACHE_MAX_CHARS = 2_000;
/** Unanswered asks within the window that stop asking for a while. */
export const MEANING_BREAKER_FAILURES = 3;
export const MEANING_BREAKER_WINDOW_MS = 60_000;
export const MEANING_BREAKER_HOLD_MS = 30_000;
/** A trial ask that never settles stops holding the others back after this. */
export const MEANING_TRIAL_LOST_MS = 2 * MEANING_QUERY_TIMEOUT_MS * MEANING_QUERY_MAX_TARGETS;

export type MeaningQueryVector =
	| { ok: true; model: string; vector: number[]; cached: boolean }
	| { ok: false; unavailable: true; message: string; reason: string };

/** A box's control endpoint, as the search calls it. */
export interface TextEmbedTarget {
	url: string;
	token: string;
}

type ControlMachine = EditorVisionMachine & { controlUrl?: string | null; controlToken?: string | null };

/**
 * The control endpoints of the live boxes with the bge-small files, one per
 * URL (a Salad gateway URL is shared by a group's replicas), busy ones
 * included: the route runs beside the job slot.
 */
export function textEmbedTargets(
	machines: ControlMachine[],
	now: number,
	tokenFor: (m: ControlMachine) => string | null,
): TextEmbedTarget[] {
	const out: TextEmbedTarget[] = [];
	const seen = new Set<string>();
	for (const m of machines) {
		if (!m.enabled || !(m.status === "ready" || m.status === "degraded")) continue;
		if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) continue;
		if (!textEmbedBoxSees(m)) continue;
		const url = (m.controlUrl ?? "").trim().replace(/\/$/, "");
		const token = tokenFor(m);
		if (!url || !token || seen.has(url)) continue;
		seen.add(url);
		out.push({ url, token });
	}
	return out;
}

/** One query on the first target that answers with a bge-small vector, or why none did. Never throws. */
export async function embedMeaningQueryDirect(
	query: string,
	targets: readonly TextEmbedTarget[],
	opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ vector: number[] } | { error: string }> {
	const doFetch = opts.fetch ?? fetch;
	let last = "no live box with the text model has a control URL";
	for (const target of targets.slice(0, MEANING_QUERY_MAX_TARGETS)) {
		try {
			const res = await doFetch(`${target.url}/control/embed-query`, {
				method: "POST",
				headers: { Authorization: `Bearer ${target.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query, model: EMBED_CARDS_MODEL }),
				signal: AbortSignal.timeout(opts.timeoutMs ?? MEANING_QUERY_TIMEOUT_MS),
			});
			const data = (await res.json().catch(() => ({}))) as { embedding?: unknown; error?: unknown; model?: unknown };
			const embedding = data.embedding;
			if (
				res.ok &&
				data.model === EMBED_CARDS_MODEL &&
				Array.isArray(embedding) &&
				embedding.length === TEXT_EMBED_DIM &&
				embedding.every((n) => typeof n === "number" && Number.isFinite(n))
			) {
				return { vector: embedding as number[] };
			}
			last =
				res.status === 404
					? "the box has no embed-query route yet (older image)"
					: typeof data.error === "string" && data.error.trim()
						? data.error.trim()
						: `the box answered http ${res.status}`;
		} catch (e) {
			last = `the box did not answer (${e instanceof Error ? e.message : String(e)})`;
		}
	}
	return { error: last };
}

/** Answers by model and text, at most `max` (about 3 KB each), the least recently used out first. */
export class MeaningQueryCache {
	private readonly entries = new Map<string, readonly number[]>();
	constructor(readonly max: number = MEANING_QUERY_CACHE_MAX) {}

	static key(model: string, query: string): string {
		return `${model}\n${query}`;
	}

	get size(): number {
		return this.entries.size;
	}

	get(key: string): number[] | null {
		const hit = this.entries.get(key);
		if (!hit) return null;
		this.entries.delete(key);
		this.entries.set(key, hit);
		// A copy: a caller that changes its vector changes nothing kept.
		return [...hit];
	}

	set(key: string, vector: readonly number[]): void {
		if (this.max <= 0) return;
		this.entries.delete(key);
		this.entries.set(key, [...vector]);
		while (this.entries.size > this.max) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}
}

/** Stops asking boxes that do not answer, for a while, then tries one ask. */
export class MeaningBreaker {
	private failures: number[] = [];
	private heldUntil = 0;
	private trialAt: number | null = null;
	now: () => number = Date.now;

	/** Why an ask would not go out now, or null when it would. */
	held(): string | null {
		if (!this.heldUntil) return null;
		const now = this.now();
		if (now < this.heldUntil) {
			return `no box answered the last ${MEANING_BREAKER_FAILURES} asks; asked again in ${Math.max(1, Math.ceil((this.heldUntil - now) / 1000))} s`;
		}
		if (this.trialAt !== null && now - this.trialAt < MEANING_TRIAL_LOST_MS) {
			return "no box answered the last asks; one ask is trying again now";
		}
		return null;
	}

	/** Before an ask: null to send it (as the trial while held), or why not. */
	admit(): string | null {
		const why = this.held();
		if (why) return why;
		if (this.heldUntil) this.trialAt = this.now();
		return null;
	}

	answered(): void {
		this.failures = [];
		this.heldUntil = 0;
		this.trialAt = null;
	}

	/** Nothing was asked (no box to ask, the fleet unread): says nothing about the boxes; a trial out is given back. */
	neutral(): void {
		this.trialAt = null;
	}

	unanswered(): void {
		const now = this.now();
		if (this.heldUntil) {
			// The trial failed: hold again.
			this.trialAt = null;
			this.heldUntil = now + MEANING_BREAKER_HOLD_MS;
			return;
		}
		this.failures = this.failures.filter((at) => now - at < MEANING_BREAKER_WINDOW_MS);
		this.failures.push(now);
		if (this.failures.length >= MEANING_BREAKER_FAILURES) {
			this.failures = [];
			this.heldUntil = now + MEANING_BREAKER_HOLD_MS;
			console.warn(`[text-embed] no box answered ${MEANING_BREAKER_FAILURES} meaning queries; asking again in ${MEANING_BREAKER_HOLD_MS / 1000} s`);
		}
	}
}

export interface MeaningQueryDeps {
	/** The boxes to ask, or a reason there are none. */
	loadTargets: () => Promise<TextEmbedTarget[]>;
	cache?: MeaningQueryCache;
	breaker?: MeaningBreaker;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

const unavailable = (reason: string): MeaningQueryVector => ({
	ok: false,
	unavailable: true,
	message: MEANING_SEARCH_UNAVAILABLE,
	reason,
});

/** The ask with its seams: targets, cache, breaker and fetch handed in. Never throws. */
export async function embedMeaningQueryWith(rawQuery: string, deps: MeaningQueryDeps): Promise<MeaningQueryVector> {
	try {
		// The tokenizer splits on any run of spaces, tabs and line breaks, so
		// these give one vector. Other characters stay as typed: the tokenizer
		// drops some that a wider trim would turn into a space.
		const query = String(rawQuery ?? "")
			.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "")
			.replace(/[ \t\n\r]+/g, " ");
		if (!query) return unavailable("no words to search");
		const key = MeaningQueryCache.key(EMBED_CARDS_MODEL, query);
		const hit = deps.cache?.get(key);
		if (hit) return { ok: true, model: EMBED_CARDS_MODEL, vector: hit, cached: true };
		const held = deps.breaker?.admit() ?? null;
		if (held) return unavailable(held);
		let targets: TextEmbedTarget[];
		try {
			targets = await deps.loadTargets();
		} catch (e) {
			// The fleet could not be read: nothing was asked, the breaker learns nothing.
			deps.breaker?.neutral();
			return unavailable(`fleet read failed (${e instanceof Error ? e.message : String(e)})`);
		}
		if (!targets.length) {
			// No box to ask is not a box that stopped answering.
			deps.breaker?.neutral();
			return unavailable("no box with the text model is up");
		}
		const out = await embedMeaningQueryDirect(query, targets, { fetch: deps.fetch, timeoutMs: deps.timeoutMs });
		if ("error" in out) {
			deps.breaker?.unanswered();
			return unavailable(out.error);
		}
		deps.breaker?.answered();
		if (query.length <= MEANING_QUERY_CACHE_MAX_CHARS) deps.cache?.set(key, out.vector);
		return { ok: true, model: EMBED_CARDS_MODEL, vector: out.vector, cached: false };
	} catch (e) {
		return unavailable(e instanceof Error ? e.message : String(e));
	}
}

const sharedCache = new MeaningQueryCache();
const sharedBreaker = new MeaningBreaker();

/** A meaning search's words as a vector from a live box, or MEANING_SEARCH_UNAVAILABLE as data. Never throws. */
export async function embedMeaningQuery(supabase: SupabaseClient, query: string): Promise<MeaningQueryVector> {
	return embedMeaningQueryWith(query, {
		cache: sharedCache,
		breaker: sharedBreaker,
		loadTargets: async () => {
			const { controlAuthFor, loadMachines } = await import("@/lib/fleet/registry");
			const machines = await loadMachines(supabase as Parameters<typeof loadMachines>[0]);
			return textEmbedTargets(machines, Date.now(), (m) => controlAuthFor({ controlToken: m.controlToken ?? null }));
		},
	});
}
