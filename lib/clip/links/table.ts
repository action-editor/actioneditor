/**
 * The clip_links table before and after its subject migration
 *.
 * Production gets this code and that migration at different moments, so
 * every write here works on the table either way:
 *
 * - Before it there is no `subject` or `evidence` column and the unique
 *   rule is a pair of moments, a kind and an owner (PAIR_KEY). A request
 *   naming the columns is refused (PostgREST PGRST204, Postgres 42703); it
 *   goes again without them, and for five minutes requests leave them out
 *   before they are tried again.
 * - After it the rule takes the subject too (SUBJECT_KEY) and the old one is
 *   gone, so an upsert on the old rule is refused (42P10). It goes again on
 *   the new rule, which this server keeps to from then on: the old rule does
 *   not come back.
 * - In between (the columns added by hand and the new index still building,
 *   the steps in the migration's header) the old rule still answers, and is
 *   used: until it is refused, an upsert names the old rule.
 *
 * Server-side.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { NO_SUBJECT } from "@/lib/linking/stored";

export const LINK_TABLE = "clip_links";

/** The unique rule before the migration: a pair, its kind and its owner (built links have owner ''). */
export const PAIR_KEY = "a_provider,a_file_id,a_t0_ms,a_t1_ms,b_provider,b_file_id,b_t0_ms,b_t1_ms,kind,owner_id";

/** The unique rule after it: the subject separates links of one kind between the same two moments. */
export const SUBJECT_KEY = "a_provider,a_file_id,a_t0_ms,a_t1_ms,b_provider,b_file_id,b_t0_ms,b_t1_ms,kind,subject,owner_id";

const PAIR_COLUMNS = PAIR_KEY.split(",");
const SUBJECT_COLUMNS = SUBJECT_KEY.split(",");

/** How long a server writes without the columns before it tries them again. */
export const COLUMNS_RECHECK_MS = 5 * 60_000;

export interface LinkTableShape {
	/** `subject` and `evidence` are columns of the table. */
	columns: boolean;
	/** The unique rule an upsert names. */
	key: "pair" | "subject";
}

let columnsAbsentUntil = 0;
let subjectRule = false;

/** The shape this server takes the table to have now. */
export function linkTableShape(now = Date.now()): LinkTableShape {
	const columns = now >= columnsAbsentUntil;
	return { columns, key: columns && subjectRule ? "subject" : "pair" };
}

/** Tests only: forget what earlier requests showed about the table. */
export function resetLinkTableShape(): void {
	columnsAbsentUntil = 0;
	subjectRule = false;
}

type DbError = { code?: string; message?: string } | null | undefined;

/** PostgREST's and Postgres's answers for subject or evidence not being a column of the table. */
function columnMissing(error: DbError): boolean {
	if (!error) return false;
	const message = error.message ?? "";
	const named = /\b(subject|evidence)\b/.test(message);
	if (error.code === "PGRST204" || error.code === "42703") return named || !message;
	return named && /column|schema cache/i.test(message);
}

/** Postgres's answer for an upsert naming a unique rule the table does not have. */
function ruleMissing(error: DbError): boolean {
	if (!error) return false;
	return error.code === "42P10" || /no unique or exclusion constraint matching the ON CONFLICT/i.test(error.message ?? "");
}

/**
 * What a refused request shows about the table, as the shape to try next;
 * null when it was refused for something else. Remembered for the requests
 * after it.
 */
export function learnLinkTableShape(error: DbError, tried: LinkTableShape, now = Date.now()): LinkTableShape | null {
	if (tried.columns && columnMissing(error)) {
		columnsAbsentUntil = now + COLUMNS_RECHECK_MS;
		subjectRule = false;
		return { columns: false, key: "pair" };
	}
	if (ruleMissing(error)) {
		if (tried.key === "pair") {
			// The old rule is gone, so the migration is in, columns and all.
			columnsAbsentUntil = 0;
			subjectRule = true;
			return { columns: true, key: "subject" };
		}
		subjectRule = false;
		return { columns: tried.columns, key: "pair" };
	}
	return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * A row as the table takes it in this shape: with the columns, every row
 * carries a subject (NO_SUBJECT when it has none) and evidence (null when
 * none), since one row of a batch without a column would write null into
 * it; without them, neither.
 */
export function rowInShape(row: Record<string, unknown>, shape: LinkTableShape): Record<string, unknown> {
	const { subject, evidence, ...rest } = row;
	if (!shape.columns) return rest;
	return { ...rest, subject: typeof subject === "string" ? subject : NO_SUBJECT, evidence: isPlainObject(evidence) ? evidence : null };
}

/** A row's place in the unique rule of this shape. A row read without a subject has NO_SUBJECT. */
export function keyInShape(row: Record<string, unknown>, shape: Pick<LinkTableShape, "key">): string {
	return (shape.key === "subject" ? SUBJECT_COLUMNS : PAIR_COLUMNS).map((c) => String(row[c] ?? "")).join("\u0000");
}

/** The unique rule to name in an upsert in this shape. */
export function conflictKey(shape: LinkTableShape): string {
	return shape.key === "subject" ? SUBJECT_KEY : PAIR_KEY;
}

/**
 * Upsert link rows on the table's unique rule, whatever shape the table
 * has: a request refused for the shape goes again in the shape the refusal
 * shows (twice at most). Answers the last error, if any.
 */
export async function upsertLinkRows(
	supabase: SupabaseClient,
	rows: ReadonlyArray<Record<string, unknown>>,
	opts: { ignoreDuplicates?: boolean } = {},
): Promise<{ error: { message: string } | null }> {
	let shape = linkTableShape();
	for (let tries = 0; ; tries++) {
		const { error } = await supabase.from(LINK_TABLE).upsert(
			rows.map((r) => rowInShape(r, shape)),
			{ onConflict: conflictKey(shape), ...(opts.ignoreDuplicates ? { ignoreDuplicates: true } : {}) },
		);
		if (!error) return { error: null };
		const next = tries < 2 ? learnLinkTableShape(error, shape) : null;
		if (!next) return { error };
		shape = next;
	}
}
