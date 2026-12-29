/**
 * What an Account Data import may write back to the signed-in account: the
 * sections of an account export (lib/account/export/sections.ts) that are the
 * person's own work, each with the rules POST /api/account/import applies to
 * every row before it is saved (lib/account/import/write.ts).
 *
 * Every row is saved as the importing account's, whatever the file says:
 *  - the section's owner column, and each column in `me`, become the
 *    account's id; `library` becomes the account's media library id;
 *  - a row whose id already belongs to another account is skipped, and a
 *    child row is saved only under a parent this account owns;
 *  - `drop` columns are never written (sharing, built-in flags, job and
 *    polling state), nor any credential column (`isSecretColumn`);
 *  - `refs` are optional references to other rows: when one points at
 *    nothing this account has, the row is saved with it cleared.
 *
 * Not imported, on purpose: the account, plan, payments, teams and keys
 * (only the server sets those); connections (they need a fresh sign-in);
 * scheduled posts and posting rules (they would post on their own); jobs,
 * renders and queues; plan pages (an address is one page's, and others wrote on
 * them); the file index and media library (the files live in
 * storage the import does not move); wallets of people you follow (they can
 * trade on their own).
 *
 * The order is the order of import: a parent before its children, pipelines
 * and avatars before what refers to them.
 */

import { accountSection } from "@/lib/account/export/sections";

export interface ImportSpec {
	/** The export section, which is also the table. */
	section: string;
	/** Columns set to the importing account's id, besides the owner column. */
	me?: string[];
	/** The column set to the importing account's media library id. */
	library?: string;
	/** Columns never written. */
	drop?: string[];
	/** Optional references cleared when they point at nothing of this account. */
	refs?: string[];
	/** The pipeline settings column: its files are chosen by id only where they are the account's (lib/pipeline/selection-names.ts). */
	settings?: string;
}

export const ACCOUNT_IMPORT_SPECS: ImportSpec[] = [
	// Pipelines and what hangs off them
	{ section: "pipeline_configs", drop: ["team_share_role"], settings: "generation_settings" },
	{
		section: "pipeline_rss_feeds",
		drop: ["polling_at", "next_due_at", "catch_up_requested_at", "checks_on_date", "checks_on_date_count", "last_error", "first_sync_at"],
	},
	{ section: "pipeline_rss_items", refs: ["media_item_id"] },
	{ section: "pipeline_website_sources", drop: ["last_error"] },
	{ section: "pipeline_website_pages" },
	{ section: "product_lab_offers", drop: ["collaborators_may_generate", "collab_snapshot"] },
	{ section: "product_lab_stack_items", drop: ["job_id", "last_built_by"], refs: ["pipeline_id", "library_file_id", "document_id"] },
	{ section: "inspiration_libraries" },
	{ section: "livestream_playlists", drop: ["now_playing_item_id", "now_playing_slot_index", "playhead_sec", "skip_epoch"] },
	// Avatars, objects, voices, sets, places
	{ section: "user_avatars" },
	{ section: "avatar_clips", refs: ["source_id"] },
	{ section: "user_objects" },
	{ section: "tts_cloned_voices" },
	{ section: "user_sets", drop: ["generating_room_ids"], refs: ["walker_avatar_id"] },
	{ section: "user_places" },
	{ section: "user_interviews", drop: ["last_job_id", "job_status"] },
	{ section: "user_storylines", refs: ["forked_from_storyline_id"] },
	{ section: "storyline_scenes", refs: ["current_segment_id"] },
	// Templates and prompts
	{ section: "shotstack_templates", drop: ["is_builtin"], refs: ["parent_template_id", "pipeline_id", "merge_row_id", "template_group_id"] },
	{ section: "template_components", me: ["owner_id"], drop: ["is_builtin", "shared_with"] },
	{ section: "image_generation_prompts" },
	{ section: "video_generation_prompts" },
	// People you follow (not their wallets)
	{ section: "following" },
	{ section: "following_accounts" },
	{ section: "following_emails", me: ["added_by"] },
	{ section: "following_phones", me: ["added_by"] },
	{ section: "following_addresses", me: ["added_by"] },
	{ section: "following_notes", me: ["added_by"] },
	{ section: "inspiration_library_items", refs: ["viral_reference_id", "following_id"] },
	// Links and the Director
	{ section: "affiliate_links", me: ["created_by"] },
	{ section: "ai_director_chats", drop: ["visibility", "queue_id"], refs: ["pipeline_id", "template_id"] },
];

export function importSpec(section: string): ImportSpec | null {
	return ACCOUNT_IMPORT_SPECS.find((s) => s.section === section) ?? null;
}

/** Whether an exported section can be written back. */
export function isImportableSection(section: string): boolean {
	return importSpec(section) !== null && accountSection(section) !== null;
}

/** Rows sent in one request: a batch also stays under IMPORT_BATCH_BYTES. */
export const IMPORT_BATCH_ROWS = 100;
export const IMPORT_BATCH_BYTES = 1_500_000;

export interface ImportBatchResult {
	imported: number;
	/** Rows that belong to another account, or whose parent this account does not own. */
	skipped: number;
	failed: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRowId(value: unknown): value is string {
	return typeof value === "string" && UUID.test(value);
}
