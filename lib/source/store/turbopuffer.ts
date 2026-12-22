/**
 * The turbopuffer side of the source store.
 * Server only: the key
 * never leaves it. What the API accepts and what it costs is recorded in the
 * plan under "D0 result" (ids of at most 64 bytes, an id once per write, a
 * namespace with a vector column refuses a record without one, 16-bit
 * vectors declared in the schema).
 *
 * Every request goes through one breaker (plan F4, at the end of this file).
 * After a few failures in a row, reads fail at once with a
 * StoreUnavailableError for a while instead of each waiting out the timeout,
 * and a search names the pass that did not run. Writes are always sent.
 */

import { currentStoreAccount, currentStoreUser, resolveNamespace, storeMeter } from "./account";
import { HOSTED_STORE_PAUSE_MS, pauseHostedStore, storeEndpoint, storeKeyed } from "./endpoint";

type Env = Record<string, string | undefined>;

function flagOn(raw: string | undefined): boolean {
	const value = String(raw ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

/** SOURCE_STORE_WRITE=1 with a key set: kinds that are still dual-written also go to the store. */
export function sourceStoreWriteOn(env: Env = process.env): boolean {
	return flagOn(env.SOURCE_STORE_WRITE) && storeKeyed(env);
}

/** A store is set (a key of its own, or a hosted one: ./endpoint.ts): the kinds that live only in the store (look-alike windows) can be written and read. */
export function sourceStoreReady(env: Env = process.env): boolean {
	return storeKeyed(env);
}

/** Queries one request may carry, and the most rows one query returns (the service's limits). */
export const STORE_QUERIES_PER_REQUEST = 16;
export const STORE_MAX_ROWS = 10_000;
/**
 * A namespace runs 16 slots' worth of queries at once, and one request may
 * not ask for more: it is refused outright ("requires 18 permits, max is
 * 16"), not queued. A query does not always cost one slot.
 */
export const STORE_SLOTS_PER_REQUEST = 16;

/** The slots a query takes: an exact search (kNN) two, a count or other aggregate four, anything else one. */
export function storeQuerySlots(query: Record<string, unknown>): number {
	if (query.aggregate_by !== undefined) return 4;
	const rank = query.rank_by;
	return Array.isArray(rank) && rank[1] === "kNN" ? 2 : 1;
}

/** Queries in the order given, cut into requests that each fit the query count and the slots. */
export function storeQueryBatches<T extends Record<string, unknown>>(queries: T[]): T[][] {
	const batches: T[][] = [];
	let batch: T[] = [];
	let slots = 0;
	for (const query of queries) {
		const cost = storeQuerySlots(query);
		if (batch.length && (batch.length >= STORE_QUERIES_PER_REQUEST || slots + cost > STORE_SLOTS_PER_REQUEST)) {
			batches.push(batch);
			batch = [];
			slots = 0;
		}
		batch.push(query);
		slots += cost;
	}
	if (batch.length) batches.push(batch);
	return batches;
}

/**
 * Run queries against a namespace, as many to a request as its slots allow;
 * each query's rows in the order asked. A namespace nothing was written to
 * yet (404) answers with no rows. A store that is unavailable (breaker open,
 * or no key here) is a StoreUnavailableError, never no rows.
 */
export async function storeQuery(
	namespace: string,
	queries: Array<Record<string, unknown>>,
	opts: { env?: Env; fetch?: StoreFetch; failFast?: boolean } = {},
): Promise<Array<Array<Record<string, unknown>>>> {
	const out: Array<Array<Record<string, unknown>>> = [];
	for (const batch of storeQueryBatches(queries)) {
		let json: Record<string, unknown>;
		try {
			({ json } = await storeRequest(namespace, "/query", batch.length === 1 ? batch[0] : { queries: batch }, opts));
		} catch (e) {
			if (e instanceof Error && / 404: /.test(e.message)) {
				out.push(...batch.map(() => []));
				continue;
			}
			throw e;
		}
		if (batch.length === 1) out.push((json.rows ?? []) as Array<Record<string, unknown>>);
		else for (const r of (json.results ?? []) as Array<{ rows?: unknown }>) out.push((r.rows ?? []) as Array<Record<string, unknown>>);
	}
	return out;
}

/** A call may not hold a save up for longer than this. */
export const STORE_TIMEOUT_MS = 10_000;
/** Rows in one write; a write of a few megabytes is also the cheapest per row. */
export const STORE_WRITE_ROWS = 2000;

export type StoreRow = Record<string, unknown> & { id: string };

export interface StoreCall {
	ms: number;
	json: Record<string, unknown>;
}

export type StoreFetch = (url: string, init: RequestInit) => Promise<Response>;

/** A request that only reads: a query, or a GET. Everything else (upserts, removals, a namespace delete) writes. */
function isStoreRead(method: string, path: string): boolean {
	return method === "GET" || path.startsWith("/query");
}

/**
 * One request to a namespace. Throws on a refusal, a timeout or a missing
 * key. A read fails at once with a StoreUnavailableError while the breaker
 * is open or when this server has no key; `failFast: false` sends a read
 * anyway (one that is part of a write, which must not be skipped). A write
 * is always sent, and one the store does not answer counts toward opening
 * the breaker.
 */
export async function storeRequest(
	namespace: string,
	path: string,
	body: unknown,
	opts: { method?: string; env?: Env; fetch?: StoreFetch; failFast?: boolean } = {},
): Promise<StoreCall> {
	const env = opts.env ?? process.env;
	const method = opts.method ?? "POST";
	const read = isStoreRead(method, path);
	const at = storeEndpoint(env);
	if (!at) {
		// A search names the pass that did not run; a save fails, as it always has.
		if (read) throw new StoreUnavailableError("the vector store is not set up on this server (TURBOPUFFER_API_KEY is not set)", null);
		throw new Error("TURBOPUFFER_API_KEY is not set");
	}
	// The account's own namespace of this name (./account.ts): refused when the work was done for nobody.
	const own = resolveNamespace(namespace);
	// A site that passes its store's cost on to users (lib/store-billing): a person whose search storage is used up
	// goes on as one with no store. Only their own work is held back; a removal never is.
	const who = { account: currentStoreAccount() as string, userId: currentStoreUser() };
	const removal = !read && body !== null && typeof body === "object" && "delete_by_filter" in body && !("upsert_rows" in body);
	const counting = storeMeter();
	if (counting?.refuse && who.userId && !removal) {
		const why = await counting.refuse({ account: who.account, userId: who.userId }, read ? "read" : "write");
		if (why) {
			if (read) throw new StoreUnavailableError(why, null);
			throw new Error(why);
		}
	}
	const trial = read && opts.failFast !== false ? breaker.admit() : 0;
	const started = Date.now();
	const sent = body === undefined ? "" : JSON.stringify(body);
	let res: Response;
	let text: string;
	try {
		res = await (opts.fetch ?? fetch)(`${at.base}/v2/namespaces/${own}${path}`, {
			method,
			headers: { Authorization: `Bearer ${at.key}`, "Content-Type": "application/json" },
			body: body === undefined ? undefined : sent,
			signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
		});
		text = await res.text();
	} catch (e) {
		breaker.settle(read, trial, isStoreRetryable(e) ? "failed" : "unknown", e);
		throw e;
	}
	if (at.kind === "hosted" && res.status === 402) {
		// The hosted store's balance is used up (lib/store-hosting): not an outage, so the breaker is told it answered,
		// and this install goes on as one with no store until it is asked again (./endpoint.ts).
		breaker.settle(read, trial, "answered");
		pauseHostedStore();
		const why = "the hosted search store's balance is used up: add to it on the site that hosts it, or set a turbopuffer key of your own";
		if (read) throw new StoreUnavailableError(why, Date.now() + HOSTED_STORE_PAUSE_MS);
		throw new Error(why);
	}
	if (!res.ok) {
		const error = new Error(`turbopuffer ${method} ${namespace}${path} ${res.status}: ${text.slice(0, 300)}`);
		breaker.settle(read, trial, statusOutcome(res.status, read), error);
		throw error;
	}
	breaker.settle(read, trial, "answered");
	if (counting?.used && method === "POST") {
		try {
			counting.used({ ...who, kind: path.startsWith("/query") ? "query" : removal ? "delete" : "write", bytes: sent.length });
		} catch {
			// Counting never fails a request the store answered.
		}
	}
	return { ms: Date.now() - started, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/**
 * A failure a second try usually gets past: the store did not answer inside
 * STORE_TIMEOUT_MS, asked the caller to slow down (429), failed on its side
 * (5xx) or was not reached at all (Node's fetch: "fetch failed"). A read the
 * breaker did not send is not: a second try fails the same way.
 */
export function isStoreRetryable(error: unknown): boolean {
	if (isStoreUnavailable(error)) return false;
	const name = error instanceof Error ? error.name : "";
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	if (name === "TimeoutError" || /aborted due to timeout/i.test(message)) return true;
	if (error instanceof TypeError && /^fetch failed/i.test(message)) return true;
	return /^turbopuffer \S+ \S+ (429|5\d\d): /.test(message);
}

/** Write rows, each id once (the last one named wins), in writes of STORE_WRITE_ROWS. */
export async function storeUpsert(
	namespace: string,
	rows: StoreRow[],
	extra: Record<string, unknown>,
	opts: { env?: Env; fetch?: StoreFetch } = {},
): Promise<{ rows: number; requests: number }> {
	const byId = new Map<string, StoreRow>();
	for (const row of rows) byId.set(row.id, row);
	const unique = [...byId.values()];
	let requests = 0;
	for (let i = 0; i < unique.length; i += STORE_WRITE_ROWS) {
		await storeRequest(namespace, "", { upsert_rows: unique.slice(i, i + STORE_WRITE_ROWS), ...extra }, opts);
		requests += 1;
	}
	return { rows: unique.length, requests };
}

/* ------------------------------------------------------------------ */
/*  Outage breaker (plan F4)                                           */
/* ------------------------------------------------------------------ */

/**
 * Store failures in a row that open the breaker: requests the store did not
 * answer in time, slowed down with a 429, failed on its side (5xx) or that
 * never reached it (isStoreRetryable). One or two are bad luck; by the
 * third, one caller has waited up to 30 s on reads that were not going to
 * answer.
 */
export const STORE_BREAKER_FAILURES = 3;
/**
 * Failures this close together count as in a row (three timeouts one after
 * another take 30 s); one older than this is forgotten.
 */
export const STORE_BREAKER_WINDOW_MS = 60_000;
/** How long reads fail at once after the breaker opens; then one read is sent to try the store. */
export const STORE_BREAKER_HOLD_MS = 30_000;
/** A trial read still out after this long (twice the timeout) is taken as lost, and the next read tries instead. */
export const STORE_TRIAL_LOST_MS = 2 * STORE_TIMEOUT_MS;

/** The `code` of the error a read fails with while the store is unavailable. */
export const STORE_UNAVAILABLE_CODE = "store_unavailable";

/**
 * A read that was not sent: the breaker is open, or this server has no key.
 * Not retryable, since a second try fails the same way; a search names the
 * pass as not searched. Never stands for "no rows".
 */
export class StoreUnavailableError extends Error {
	readonly code = STORE_UNAVAILABLE_CODE;
	/** When reads are sent again (ms since the epoch); null when this server has no key. */
	readonly retryAt: number | null;
	constructor(message: string, retryAt: number | null) {
		super(message);
		this.name = "StoreUnavailableError";
		this.retryAt = retryAt;
	}
}

/** A StoreUnavailableError, also one thrown by another bundle's copy of this module. */
export function isStoreUnavailable(error: unknown): error is StoreUnavailableError {
	return error instanceof StoreUnavailableError || (error instanceof Error && (error as { code?: unknown }).code === STORE_UNAVAILABLE_CODE);
}

/** What one request said about the store: it answered, it failed (it counts), or nothing either way. */
type StoreOutcome = "answered" | "failed" | "unknown";

/**
 * A refusal still means the store answered, except a 5xx (it failed on its
 * side) and a 429 on a read (it asks for fewer). A 429 on a write is that
 * namespace's write backlog and says nothing about reads.
 */
function statusOutcome(status: number, read: boolean): StoreOutcome {
	if (status >= 500) return "failed";
	if (status === 429) return read ? "failed" : "unknown";
	return "answered";
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error ?? ""));

/**
 * The breaker, one per server instance (module memory: an instance is reused
 * across requests). Closed: reads are sent, and failures in a row are
 * counted; a read the store answers clears them, a write does not (the
 * breaker guards reads, and writes going through says little about reads).
 * Open: reads fail at once until the hold is over; then one read is let
 * through as the trial while the others still fail at once. A trial (or any
 * read) the store answers closes it; a trial that fails holds it again.
 * Writes are never held back.
 */
class StoreBreaker {
	/** When each failure in the current run happened. */
	private failures: number[] = [];
	/** Reads fail at once before this; 0 while closed. */
	private heldUntil = 0;
	/** When the trial read went out; null when none is out. */
	private trialAt: number | null = null;
	private trialId = 0;
	now: () => number = Date.now;

	/** The error a read would fail with now, without taking the trial; null when it would be sent. */
	held(): StoreUnavailableError | null {
		if (!this.heldUntil) return null;
		const now = this.now();
		if (now < this.heldUntil) {
			const secs = Math.max(1, Math.ceil((this.heldUntil - now) / 1000));
			return new StoreUnavailableError(
				`the vector store stopped answering (requests failed or timed out); it is asked again in ${secs} s`,
				this.heldUntil,
			);
		}
		if (this.trialAt !== null && now - this.trialAt < STORE_TRIAL_LOST_MS) {
			return new StoreUnavailableError("the vector store stopped answering; one request is trying it again now", this.trialAt + STORE_TIMEOUT_MS);
		}
		return null;
	}

	/** Before a read: 0 to send it, or the trial's number when it goes as the trial. Throws while reads are held. */
	admit(): number {
		const held = this.held();
		if (held) throw held;
		if (!this.heldUntil) return 0;
		this.trialAt = this.now();
		this.trialId += 1;
		return this.trialId;
	}

	/** After a request: what it said about the store. `trial` is admit's number (0 for any other request). */
	settle(read: boolean, trial: number, outcome: StoreOutcome, error?: unknown): void {
		if (outcome === "answered") {
			if (!read) return;
			this.failures = [];
			if (this.heldUntil) {
				this.heldUntil = 0;
				this.trialAt = null;
				console.info("[source-store] the store answers again; reads are sent again");
			}
			return;
		}
		const current = trial !== 0 && trial === this.trialId && this.trialAt !== null;
		if (outcome === "unknown") {
			// Says nothing about the store: the next read may try it.
			if (current) this.trialAt = null;
			return;
		}
		const now = this.now();
		if (current) {
			this.trialAt = null;
			this.heldUntil = now + STORE_BREAKER_HOLD_MS;
			console.warn(`[source-store] the trial read failed; reads fail at once for ${STORE_BREAKER_HOLD_MS / 1000} s more:`, said(error));
			return;
		}
		// Open already: a request sent before it opened, a lost trial or a write changes nothing.
		if (this.heldUntil) return;
		this.failures = this.failures.filter((t) => now - t < STORE_BREAKER_WINDOW_MS);
		this.failures.push(now);
		if (this.failures.length < STORE_BREAKER_FAILURES) return;
		this.failures = [];
		this.heldUntil = now + STORE_BREAKER_HOLD_MS;
		this.trialAt = null;
		console.warn(
			`[source-store] ${STORE_BREAKER_FAILURES} requests in a row failed; reads fail at once for ${STORE_BREAKER_HOLD_MS / 1000} s:`,
			said(error),
		);
	}

	status(): StoreBreakerStatus {
		const now = this.now();
		return {
			state: !this.heldUntil ? "closed" : now < this.heldUntil ? "open" : "half-open",
			failures: this.failures.filter((t) => now - t < STORE_BREAKER_WINDOW_MS).length,
			retryAt: this.heldUntil || null,
			trialOut: this.trialAt !== null,
		};
	}

	reset(now: () => number = Date.now): void {
		this.failures = [];
		this.heldUntil = 0;
		this.trialAt = null;
		this.now = now;
	}
}

export interface StoreBreakerStatus {
	/** closed: reads are sent. open: they fail at once. half-open: the hold is over and the next read is the trial (or it is out). */
	state: "closed" | "open" | "half-open";
	/** Failures counted toward opening it. */
	failures: number;
	/** When the hold ends (or ended); null while closed. */
	retryAt: number | null;
	trialOut: boolean;
}

const breaker = new StoreBreaker();

/**
 * The error a store read would fail with right now, or null when it would be
 * sent: for a pass that would do costly work before its first read (embed a
 * query, queue a job) and can skip it. It does not take the trial.
 */
export function storeReadsHeld(): StoreUnavailableError | null {
	return breaker.held();
}

/** Where the breaker stands, for logs and tests. */
export function storeBreakerStatus(): StoreBreakerStatus {
	return breaker.status();
}

/** For tests: close the breaker, forget every failure, and read the time from `now` (Date.now when absent). */
export function resetStoreBreaker(opts: { now?: () => number } = {}): void {
	breaker.reset(opts.now);
}
