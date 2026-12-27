/**
 * lib/pipeline/rewrite-settings.ts — change a stored pipeline's settings when
 * nobody is there to answer a conflict (a file was renamed, a person is about
 * to be added).
 *
 * Saved only over what was read: when somebody saved the pipeline meanwhile,
 * theirs is read and changed instead. `updated_at` stays, as in every rewrite
 * of what is stored: a tab that has the pipeline open is not told to reload it.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Db = Pick<SupabaseClient, "from">;

/** A pipeline as this reads it: ask for `PIPELINE_COLUMNS`. */
export interface StoredPipeline {
	id: string;
	user_id: string;
	updated_at: string | null;
	generation_settings: unknown;
}

export const PIPELINE_COLUMNS = "id, user_id, updated_at, generation_settings";

/** How often settings that somebody else saved meanwhile are read again. */
const SAVE_TRIES = 5;

const failed = (error: { message?: string }) => new Error(`pipeline_configs: ${error.message || "no reason given"}`);

/** Saves what `change` makes of the settings; the same object back means leave them. Says whether anything was saved. */
export async function rewriteSettings(db: Db, pipeline: StoredPipeline, change: (pipeline: StoredPipeline) => unknown): Promise<boolean> {
	let stored = pipeline;
	for (let left = SAVE_TRIES; ; left--) {
		const next = change(stored);
		if (next === stored.generation_settings) return false;
		if (left === 0) throw new Error("pipeline_configs: the pipeline is being saved by somebody else");
		let save = db.from("pipeline_configs").update({ generation_settings: next }).eq("id", stored.id);
		save = stored.updated_at == null ? save.is("updated_at", null) : save.eq("updated_at", stored.updated_at);
		const saved = await save.select("id");
		if (saved.error) throw failed(saved.error);
		if (saved.data?.length) return true;
		const again = await db.from("pipeline_configs").select(PIPELINE_COLUMNS).eq("id", stored.id).maybeSingle();
		if (again.error) throw failed(again.error);
		if (!again.data) return false;
		stored = again.data as unknown as StoredPipeline;
	}
}
