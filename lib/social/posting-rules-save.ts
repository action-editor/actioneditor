import type { SupabaseClient } from "@supabase/supabase-js";

export interface PostingRulesWrite {
	user_id: string;
	pipeline_id: string | null;
	posts_per_day: number;
	time_slots: string[];
	timezone: string;
	active_days: number[];
}

type RulesRow = Record<string, unknown>;

/** A posting_rules row as the readers use it. */
export interface StoredRulesRow {
	id: string;
	user_id: string;
	pipeline_id: string | null;
	posts_per_day: number;
	time_slots: string[];
	timezone: string;
	active_days: number[];
	[column: string]: unknown;
}

type OrderableQuery<Q> = {
	order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): Q;
};

/**
 * Newest row first, by the rule 20260929210000 used to dedupe default rows:
 * updated_at, then created_at, then id. Migration 20261130100000 deduped
 * rows from the old per-install days the same way and added unique indexes
 * on (user_id, pipeline_id) and (user_id) where pipeline_id is null, so there
 * is one match; the order stays as a tie-break.
 */
export function newestRulesFirst<Q extends OrderableQuery<Q>>(query: Q): Q {
	return query
		.order("updated_at", { ascending: false, nullsFirst: false })
		.order("created_at", { ascending: false, nullsFirst: false })
		.order("id", { ascending: false });
}

/**
 * The owner's rules row for one pipeline, or the owner's default when
 * `pipelineId` is null: the newest when more than one matches, the row
 * savePostingRules updates.
 */
export function readOwnerRules(
	supabase: SupabaseClient,
	userId: string,
	pipelineId: string | null,
	columns: string,
) {
	const base = supabase.from("posting_rules").select(columns).eq("user_id", userId);
	const scoped = pipelineId ? base.eq("pipeline_id", pipelineId) : base.is("pipeline_id", null);
	return newestRulesFirst(scoped).limit(1).maybeSingle<StoredRulesRow>();
}

/**
 * Save posting rules: one row per owner and pipeline, plus the owner's default
 * (pipeline_id null).
 *
 * Update the owner's existing row, or insert one. If a concurrent insert wins
 * the unique index, update the row that landed. No upsert: the default row
 * (pipeline_id null) is unique through a partial index, which a conflict
 * target cannot name with nulls, so both rows go the same way.
 */
export async function savePostingRules(
	supabase: SupabaseClient,
	row: PostingRulesWrite,
): Promise<{ data: RulesRow | null; error: { message: string; code?: string } | null }> {
	const updatedAt = new Date().toISOString();
	const fields = {
		posts_per_day: row.posts_per_day,
		time_slots: row.time_slots,
		timezone: row.timezone,
		active_days: row.active_days,
		updated_at: updatedAt,
	};

	const existing = await updateOwnerRules(supabase, row, fields);
	if (existing.error || existing.data) return existing;

	const inserted = await supabase
		.from("posting_rules")
		.insert(
			{
				user_id: row.user_id,
				pipeline_id: row.pipeline_id,
				...fields,
			},
		)
		.select("*")
		.maybeSingle();
	if (inserted.error && inserted.error.code === "23505") {
		const retried = await updateOwnerRules(supabase, row, fields);
		if (!retried.data && !retried.error) {
			return { data: null, error: { message: "Could not save posting rules" } };
		}
		return retried;
	}
	return { data: (inserted.data as RulesRow | null) ?? null, error: inserted.error };
}

async function updateOwnerRules(
	supabase: SupabaseClient,
	row: PostingRulesWrite,
	fields: Record<string, unknown>,
): Promise<{ data: RulesRow | null; error: { message: string; code?: string } | null }> {
	const current = await readOwnerRules(supabase, row.user_id, row.pipeline_id, "id");
	if (current.error) return { data: null, error: current.error };
	if (!current.data) return { data: null, error: null };
	const { data, error } = await supabase
		.from("posting_rules")
		.update(fields)
		.eq("id", current.data.id)
		.eq("user_id", row.user_id)
		.select("*")
		.maybeSingle();
	return { data: (data as RulesRow | null) ?? null, error };
}
