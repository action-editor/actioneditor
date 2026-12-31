/**
 * What an account export holds: one section per table that keeps a person's
 * data, read a page at a time by GET /api/account/export.
 *
 * A section is a table and the column that names its owner, or a child table
 * reached through a parent section's ids. Rows are returned as they are
 * saved, less anything that is a credential:
 *  - a section's own `drop` list, and
 *  - every column whose name says it holds a token, key, secret, password or
 *    a provider's raw payload (`isSecretColumn`), whatever the table. A new
 *    credential column is left out without anyone adding it here.
 * Tables that are nothing but credentials (sign-in codes, key hashes) have no
 * section. Logs and queues (jobs, tool calls, audit trails,
 * telemetry) are not part of an export either.
 */

export interface AccountSection {
	/** The section's name in the export: `account/<name>.json`. */
	name: string;
	table: string;
	/** The column holding the account's id. */
	owner?: string;
	/** A child table: the parent section, and this table's column holding the parent's id. */
	parent?: { section: string; column: string; key?: string };
	/** Columns giving a fixed order, so pages do not overlap. */
	order: string[];
	/** Columns left out besides the ones `isSecretColumn` catches. */
	drop?: string[];
	/** Read only these columns (a table whose rows are large and exported elsewhere). */
	columns?: string;
	group: string;
}

const own = (group: string, name: string, owner = "user_id", order: string[] = ["id"], drop?: string[]): AccountSection => ({
	name,
	table: name,
	owner,
	order,
	group,
	...(drop ? { drop } : {}),
});
const child = (group: string, name: string, section: string, column: string, order: string[] = ["id"]): AccountSection => ({
	name,
	table: name,
	parent: { section, column },
	order,
	group,
});

export const ACCOUNT_SECTIONS: AccountSection[] = [
	// Account and plan
	own("account", "users", "id", ["id"]),
	own("account", "user_entitlements", "user_id", ["user_id"]),
	own("account", "payment_subscriptions"),
	own("account", "payment_orders"),
	own("account", "trial_credit_usage"),
	own("account", "teams", "owner_user_id"),
	own("account", "team_members", "user_id", ["team_id"]),
	own("account", "user_ai_preferences", "user_id", ["user_id"]),
	own("account", "device_ai_preferences", "user_id", ["user_id"]),
	own("account", "user_interviews"),
	own("account", "user_places"),
	own("account", "business_profiles", "user_id", ["user_id"]),
	own("account", "content_plans", "user_id", ["user_id"]),
	own("account", "content_ideas"),
	own("account", "content_reviews", "user_id", ["url"]),
	own("account", "content_watch", "user_id", ["account_id"]),
	own("account", "content_rules"),
	own("account", "own_posts", "user_id", ["platform", "post_id"]),
	own("account", "api_keys"),
	// Projects and templates
	own("projects", "library_items"),
	own("projects", "image_generation_prompts"),
	own("projects", "video_generation_prompts"),
	own("projects", "shotstack_templates"),
	own("projects", "template_components"),
	own("projects", "shotstack_renders"),
	// Pipelines and generation
	own("pipelines", "pipeline_configs"),
	own("pipelines", "pipeline_queue"),
	own("pipelines", "posting_rules"),
	own("pipelines", "pipeline_rss_feeds"),
	child("pipelines", "pipeline_rss_items", "pipeline_rss_feeds", "feed_id"),
	own("pipelines", "pipeline_website_sources"),
	child("pipelines", "pipeline_website_pages", "pipeline_website_sources", "source_id"),
	own("pipelines", "product_lab_offers"),
	child("pipelines", "product_lab_stack_items", "product_lab_offers", "offer_id"),
	own("pipelines", "user_storylines"),
	child("pipelines", "storyline_scenes", "user_storylines", "storyline_id"),
	own("pipelines", "inspiration_libraries"),
	child("pipelines", "inspiration_library_items", "inspiration_libraries", "library_id"),
	own("pipelines", "livestream_playlists"),
	child("pipelines", "livestream_playlist_items", "livestream_playlists", "playlist_id"),
	// Plan pages (/plan/<name>) they made, what was written on each, and its research
	{ name: "plans", table: "pages", owner: "created_by", order: ["id"], drop: ["updated_by", "guest_origin"], group: "plans" },
	// Who wrote something is the name they gave there, not their account.
	{ name: "page_entries", table: "page_entries", parent: { section: "plans", column: "page_id" }, order: ["id"], drop: ["author_user_id"], group: "plans" },
	child("plans", "plan_research", "plans", "page_id", ["page_id"]),
	// Sources
	own("sources", "provider_file_index", "user_id", ["provider", "location_id", "file_id"]),
	own("sources", "source_vision_index"),
	own("sources", "source_segment_index"),
	own("sources", "source_user_groups"),
	own("sources", "source_person_links", "user_id", ["avatar_id", "key"]),
	own("sources", "transcript_user_edits"),
	{
		name: "transcribed_files",
		table: "external_media_transcripts",
		owner: "created_by",
		order: ["id"],
		group: "sources",
		// The transcripts themselves are in each file's own folder of the export.
		columns: "id, provider, provider_file_id, filename, content_type, transcript_status, transcript_updated_at, clip_analysis_status, created_at",
	},
	own("sources", "clip_links", "owner_id"),
	own("sources", "storage_objects"),
	own("sources", "media_files", "owner_id"),
	// Avatars, objects, voices, sets
	own("library", "user_avatars"),
	child("library", "avatar_clips", "user_avatars", "avatar_id"),
	own("library", "avatar_generations"),
	own("library", "user_objects"),
	own("library", "tts_cloned_voices"),
	own("library", "user_sets"),
	// Social
	own("social", "user_social_connections"),
	own("social", "ghl_scheduled_posts"),
	own("social", "publish_receipts"),
	own("social", "publisher_connections"),
	own("social", "upload_post_accounts"),
	own("social", "following"),
	child("social", "following_accounts", "following", "following_id"),
	child("social", "following_emails", "following", "following_id"),
	child("social", "following_phones", "following", "following_id"),
	child("social", "following_addresses", "following", "following_id"),
	child("social", "following_notes", "following", "following_id"),
	child("social", "following_wallets", "following", "following_id"),
	// Affiliate links. Short links live in the person's fRedirect account, not here.
	own("links", "affiliate_links", "owner_user_id"),
	// Connections: which accounts are linked, never their tokens
	own("connections", "ghl_connections"),
	own("connections", "ghl_locations"),
	own("connections", "storage_connections"),
	// Which AI accounts are connected and what the vendor said of each. The key is `ciphertext`,
	// left out by its name; `hint` is its last characters, left out here.
	own("connections", "user_provider_credentials", "user_id", ["provider", "connection"], ["hint"]),
	// AI Director
	own("director", "ai_director_chats", "owner_user_id"),
];

/** A column that holds a credential or a provider's raw payload, by its name. */
export function isSecretColumn(column: string): boolean {
	return /token|jwt|secret|password|passwd|api_key|apikey|key_hash|ciphertext|encrypted|license_key|credential|ssh_|private_key|signing|ip_hash|referral_key|(^|_)(raw|payload|last_payload)$|^code$/i.test(column);
}

/** A key inside a saved JSON value that holds a credential. Narrower than the column rule: templates have "tokens" of their own. */
function isSecretKey(key: string): boolean {
	return /access_?token|refresh_?token|id_?token|bearer|api_?key|client_?secret|secret|password|authorization|private_?key|ciphertext/i.test(key);
}

function scrub(value: unknown, depth = 0): unknown {
	if (depth > 12 || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
		if (!isSecretKey(key)) out[key] = scrub(v, depth + 1);
	}
	return out;
}

/** A row as it goes into an export: without its credential columns, or credentials inside its JSON values. */
export function exportableRow(row: Record<string, unknown>, section: Pick<AccountSection, "drop">): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [column, value] of Object.entries(row)) {
		if (isSecretColumn(column) || section.drop?.includes(column)) continue;
		out[column] = scrub(value);
	}
	return out;
}

export function accountSection(name: string): AccountSection | null {
	return ACCOUNT_SECTIONS.find((s) => s.name === name) ?? null;
}
