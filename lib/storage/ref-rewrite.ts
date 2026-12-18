/**
 * Point every saved reference to a moved file at its new id and URL, one
 * listed column per database call
 *.
 *
 * A move gives a file a new id and URL (integrations/highlevel/media-relocate.ts),
 * and every (table, column) storage_ref_columns()
 * lists, plus the owner's job results, is rewritten from old to new.
 * replace_storage_ref did all of that in one statement per old value, and
 * the API's statement timeout (about 8 s) is per statement: on 2026-11-18 a
 * My Files move failed with "canceling statement due to statement timeout".
 * Here each column is its own call, so its own statement and transaction,
 * with every pair of the move in one scan.
 *
 * The calls run one at a time. Each is a scan of one table, and the
 * database has gone down twice this month when its IO budget ran out
 * (2026-11-07, 2026-11-17): side by side they would add up to the burst the
 * single statement was, only shorter. One after another, a move costs 88
 * calls today (the list, 86 columns, the job results; most answer in
 * milliseconds), well inside a move route's 300 s.
 *
 * A call the timeout canceled is made once more, at once. Postgres rolled it
 * back, so the second is the same work again, and it usually fits: the first
 * scan read the table into the cache, and a slow moment has often passed.
 * Only that once: a column slower than the timeout twice needs the rewrite
 * cut smaller (by row ranges), not a third scan. No other failure is retried.
 * A refusal or a conflict would answer the same, and a call that got no
 * answer (the network, a gateway) may have committed; what to do then is the
 * caller's.
 *
 * Each call commits on its own, so a failure part way leaves the columns
 * before it rewritten and the rest not. The error names the column and says
 * whether anything was rewritten. Calling again with the same pairs finishes
 * the job: a moved file's new id or URL never holds its old one, so a
 * rewritten value no longer matches.
 *
 * Server only: it calls service-role functions.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Db = Pick<SupabaseClient, "rpc">;

/** An old id or URL, and what it is now. */
export type StorageRefPair = readonly [oldRef: string, newRef: string];

export interface StorageRefColumnCount {
	table: string;
	column: string;
	rowsUpdated: number;
}

export interface StorageRefRewrite {
	/** Rows changed: a row counts once per column, however many of the pairs it held. */
	rowsUpdated: number;
	/** The columns that changed, in the order they ran. */
	changed: StorageRefColumnCount[];
}

/**
 * Pairs per call. A move has two per file (its URL and its id), a split
 * upload two per part. The function nests one rewrite per pair and takes up
 * to 100; past 20, one call over a large column costs several scans' worth.
 */
export const PAIRS_PER_CALL = 20;

/** Where the owner's job results are reported (replace_storage_ref_job_results). */
export const JOB_RESULTS = { table: "mcp_jobs", column: "result" } as const;

/** Postgres's code for a statement the statement timeout canceled. */
export const STATEMENT_TIMEOUT = "57014";

/** A call at least this slow is named in the log line, to see which column outgrows the timeout next. */
const SLOW_MS = 2_000;

export class StorageRefRewriteError extends Error {
	/** The column whose call failed; null when the list of columns could not be read. */
	readonly table: string | null;
	readonly column: string | null;
	/** The code PostgREST or Postgres answered with; null when no answer came. */
	readonly code: string | null;
	/** What the calls before it changed. Those are committed. */
	readonly rowsUpdated: number;
	readonly changed: StorageRefColumnCount[];
	/**
	 * The failing call got no answer from the database (the network, a
	 * gateway's page): it may have run and committed.
	 */
	readonly answerLost: boolean;
	/**
	 * Certain that nothing was rewritten: every call before it answered 0, and
	 * the database answered this one with an error, which rolled it back.
	 */
	readonly changedNothing: boolean;
	/** The database's own words, without the column. */
	readonly reason: string;

	constructor(fields: {
		table: string | null;
		column: string | null;
		code: string | null;
		reason: string;
		rowsUpdated: number;
		changed: StorageRefColumnCount[];
		answerLost: boolean;
		changedNothing: boolean;
	}) {
		super(`${fields.table && fields.column ? `${fields.table}.${fields.column}` : "the list of columns"}: ${fields.reason}`);
		this.name = "StorageRefRewriteError";
		this.table = fields.table;
		this.column = fields.column;
		this.code = fields.code;
		this.reason = fields.reason;
		this.rowsUpdated = fields.rowsUpdated;
		this.changed = fields.changed;
		this.answerLost = fields.answerLost;
		this.changedNothing = fields.changedNothing;
	}
}

type Failure = { message: string; code: string | null };
type Answer = { rows: number; ms: number } | { failure: Failure; ms: number };

const wordsOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 500);

/** An answer's error, as postgrest-js gives it: a code when the database or PostgREST answered, '' or none when it never did. */
function failureOf(error: unknown): Failure {
	const e = (error ?? {}) as { message?: unknown; code?: unknown };
	const code = typeof e.code === "string" && e.code.trim() ? e.code.trim() : null;
	const message = typeof e.message === "string" && e.message.trim() ? wordsOf(e.message) : "no answer";
	return { message, code };
}

async function answerOf(call: () => PromiseLike<{ data: unknown; error: unknown }>, now: () => number): Promise<Answer> {
	const started = now();
	try {
		const { data, error } = await call();
		const ms = now() - started;
		if (error) return { failure: failureOf(error), ms };
		const rows = Number(data);
		return { rows: Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 0, ms };
	} catch (err) {
		return { failure: { message: wordsOf(err) || "no answer", code: null }, ms: now() - started };
	}
}

/** The (table, column) pairs storage_ref_columns() lists, once each, in its order. */
async function listedColumns(db: Db): Promise<Array<{ table: string; column: string }>> {
	let data: unknown;
	let error: unknown;
	try {
		({ data, error } = await db.rpc("storage_ref_columns"));
	} catch (err) {
		error = { message: wordsOf(err), code: null };
	}
	const columns: Array<{ table: string; column: string }> = [];
	const seen = new Set<string>();
	for (const row of Array.isArray(data) ? (data as Array<{ table_name?: unknown; column_name?: unknown }>) : []) {
		const table = typeof row?.table_name === "string" ? row.table_name : "";
		const column = typeof row?.column_name === "string" ? row.column_name : "";
		if (!table || !column || seen.has(`${table}.${column}`)) continue;
		seen.add(`${table}.${column}`);
		columns.push({ table, column });
	}
	if (error || !columns.length) {
		// Read only: whatever happened, nothing was rewritten.
		const failure = error ? failureOf(error) : { message: "storage_ref_columns() listed no columns", code: null };
		throw new StorageRefRewriteError({
			table: null,
			column: null,
			code: failure.code,
			reason: failure.message,
			rowsUpdated: 0,
			changed: [],
			answerLost: Boolean(error) && !failure.code,
			changedNothing: true,
		});
	}
	return columns;
}

/**
 * Rewrite every reference to each pair's old value to its new one: every
 * column storage_ref_columns() lists, then `userId`'s job results. The pairs
 * apply in the order given, as calling replace_storage_ref once per pair
 * did; where one value holds another (an Included Storage URL holds its key),
 * the order is the caller's. Empty and unchanged pairs are dropped; with none
 * left, nothing is called.
 *
 * Throws StorageRefRewriteError at the first column that fails, after the one
 * retry a timeout gets.
 */
export async function rewriteStorageRefs(
	db: Db,
	pairs: ReadonlyArray<StorageRefPair>,
	opts: { userId?: string | null } = {},
	deps: { now?: () => number } = {},
): Promise<StorageRefRewrite> {
	const now = deps.now ?? Date.now;
	const kept = pairs.filter(
		([oldRef, newRef]) => typeof oldRef === "string" && typeof newRef === "string" && oldRef !== "" && newRef !== "" && oldRef !== newRef,
	);
	if (!kept.length) return { rowsUpdated: 0, changed: [] };
	const batches: StorageRefPair[][] = [];
	for (let i = 0; i < kept.length; i += PAIRS_PER_CALL) batches.push(kept.slice(i, i + PAIRS_PER_CALL));

	const steps: Array<{ table: string; column: string; call: (batch: StorageRefPair[]) => PromiseLike<{ data: unknown; error: unknown }> }> = (
		await listedColumns(db)
	).map(({ table, column }) => ({
		table,
		column,
		call: (batch) =>
			db.rpc("replace_storage_ref_column", {
				p_table: table,
				p_column: column,
				p_old: batch.map((p) => p[0]),
				p_new: batch.map((p) => p[1]),
			}),
	}));
	const userId = opts.userId?.trim();
	if (userId) {
		steps.push({
			...JOB_RESULTS,
			call: (batch) =>
				db.rpc("replace_storage_ref_job_results", {
					p_old: batch.map((p) => p[0]),
					p_new: batch.map((p) => p[1]),
					p_user: userId,
				}),
		});
	}

	const changed: StorageRefColumnCount[] = [];
	let rowsUpdated = 0;
	const notes: string[] = [];
	try {
		for (const step of steps) {
			const name = `${step.table}.${step.column}`;
			let rows = 0;
			for (const batch of batches) {
				let answer = await answerOf(() => step.call(batch), now);
				let ms = answer.ms;
				const retried = "failure" in answer && answer.failure.code === STATEMENT_TIMEOUT;
				if (retried) {
					answer = await answerOf(() => step.call(batch), now);
					ms += answer.ms;
				}
				if (retried || ms >= SLOW_MS) {
					notes.push(`${name} ${(ms / 1000).toFixed(1)} s${retried ? `, timed out and tried again: ${"failure" in answer ? "failed" : "done"}` : ""}`);
				}
				if ("failure" in answer) {
					const soFar = [...changed, ...(rows > 0 ? [{ table: step.table, column: step.column, rowsUpdated: rows }] : [])];
					const total = rowsUpdated + rows;
					const answerLost = !answer.failure.code;
					throw new StorageRefRewriteError({
						table: step.table,
						column: step.column,
						code: answer.failure.code,
						reason: retried ? `${answer.failure.message} (tried twice)` : answer.failure.message,
						rowsUpdated: total,
						changed: soFar,
						answerLost,
						changedNothing: !answerLost && total === 0,
					});
				}
				rows += answer.rows;
			}
			if (rows > 0) {
				changed.push({ table: step.table, column: step.column, rowsUpdated: rows });
				rowsUpdated += rows;
			}
		}
	} finally {
		if (notes.length) console.warn(`[storage-ref-rewrite] ${notes.join("; ")}`);
	}
	return { rowsUpdated, changed };
}
