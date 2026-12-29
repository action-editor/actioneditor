/**
 * lib/storage/reconcile.ts — Deciding which recorded objects are actually unused.
 *
 * The dangerous half of cleanup. A recorded object's URL is not private to the
 * upload that created it: a saved template embeds it as `asset.src`, a finished
 * render points at it as `output_url`, and a queued post is waiting to publish it. Delete an object one of those still
 * needs and the user opens a template to find missing footage — with no way back,
 * because the bytes are gone.
 *
 * So this module is built around one rule: **an object is a candidate only if no
 * reference to it can be found anywhere we know to look, and it is old enough
 * that an in-flight upload cannot still be mid-flight.** Anything unclear counts
 * as referenced. A missed candidate costs storage; a wrong delete costs the
 * user's work.
 *
 * The reference set is collected as raw text rather than by walking each schema:
 * a template's `edit` is arbitrary JSON whose shape changes as the editor gains
 * features, and a structural walk that misses a new field would silently
 * authorize a delete. Substring matching over the serialized rows cannot miss a
 * field it has never heard of.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileTranscript, isTranscriptTable } from "@/lib/transcript/file";
import { isDeletable, type LedgerObject } from "@/lib/storage/object-ledger";

/**
 * How long an object is protected regardless of references. An upload records
 * itself before the template that will point at it is saved, so a young object
 * with no references may simply be a job still in progress.
 */
export const RECONCILE_MIN_AGE_DAYS = 14;

export interface ReconcileCandidate {
	object: LedgerObject;
	/** Why it is safe to delete — always "unreferenced", kept for the report. */
	reason: "unreferenced";
}

export interface ReconcileReport {
	examined: number;
	referenced: number;
	tooYoung: number;
	/** Unreferenced but missing the ids a delete needs. Reported, never deleted. */
	notDeletable: LedgerObject[];
	candidates: ReconcileCandidate[];
	candidateBytes: number;
	/** Tables that were searched, so a report reader can judge its coverage. */
	sources: string[];
}

/**
 * Every table whose rows can hold a URL to a stored object, verified against the
 * live schema. Adding a new place that persists media URLs means adding it here —
 * the fail-safe direction is to over-collect, since an extra source can only
 * protect objects.
 *
 * A wrong table or column name here does not cause a wrong delete (the read
 * fails, the source is reported missing, and the script refuses to delete), but
 * it does make the whole pass useless, so treat this list as schema-coupled and
 * re-check it when tables are renamed. `test/storage-reconcile.test.ts` asserts
 * the names, and a schema query is the only real proof:
 *   select table_name, column_name from information_schema.columns
 *   where table_schema = 'public' and table_name = '…';
 */
export const REFERENCE_SOURCES: {
	table: string;
	columns: string[];
	/**
	 * True when the table's `user_id` is a `uuid` column. Filtering one of those by
	 * a non-UUID string is a Postgres cast error, not an empty result — which would
	 * read as "no references found" for six of seven sources at once. Flagged so
	 * that case can be reported as the single cause it is.
	 */
	uuidKeyed?: boolean;
}[] = [
	{
		table: "shotstack_templates",
		columns: ["edit", "thumbnail_url", "source_path", "caption_srt_assets"],
		uuidKeyed: true,
	},
	{
		table: "shotstack_renders",
		columns: ["output_url", "request_json", "storage_meta"],
		uuidKeyed: true,
	},
	// A saved project's media library: the row that makes a MediaItem's URL
	// outlive the browser tab, so it is the most direct reference of all.
	{
		table: "library_items",
		columns: ["url", "thumbnail_url", "source_meta", "transcript_json"],
		uuidKeyed: true,
	},
	// Anything queued or scheduled is waiting to publish these bytes.
	{
		table: "pipeline_queue",
		columns: [
			"source_video_url",
			"trimmed_video_url",
			"still_url",
			"post_result",
			"social_meta",
		],
	},
	{
		table: "ghl_scheduled_posts",
		columns: ["payload", "response"],
		uuidKeyed: true,
	},
	{
		table: "publish_receipts",
		columns: ["payload", "response"],
		uuidKeyed: true,
	},
	// Voice-clone samples are uploads too, and a cloned voice keeps working only
	// while its reference audio exists.
	{
		table: "tts_cloned_voices",
		columns: ["reference_audio_url", "sample_urls", "preview_url"],
		uuidKeyed: true,
	},
];

/**
 * `storage_objects.user_id` is `text`, so it can hold an id that most reference
 * tables cannot be filtered by. Checked up front so the report names that as one
 * cause rather than repeating a cast error per table.
 */
export function isUuidShaped(userId: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
		userId,
	);
}

/**
 * Serialized text of every row that could reference an object, for one user.
 *
 * A table that does not exist in this deployment is skipped rather than fatal —
 * but the caller is told, because a silently missing source is exactly how a
 * reconcile ends up authorizing a delete it should not have.
 */
export async function collectReferenceText(
	supabase: SupabaseClient,
	userId: string,
	onSourceMissing?: (table: string, message: string) => void,
): Promise<{ text: string; sources: string[] }> {
	const chunks: string[] = [];
	const sources: string[] = [];
	const uuidOk = isUuidShaped(userId);
	for (const source of REFERENCE_SOURCES) {
		if (source.uuidKeyed && !uuidOk) {
			onSourceMissing?.(
				source.table,
				`user id "${userId}" is not a UUID, and this table's user_id is a uuid column`,
			);
			continue;
		}
		// library_items keeps transcript_json, whose URLs count: a heavy read, through lib/transcript/file.ts.
		const columns = source.columns.join(", ");
		const { data, error } = await (isTranscriptTable(source.table) ? fileTranscript(supabase, source.table, columns) : supabase.from(source.table).select(columns)).eq(
			"user_id",
			userId,
		);
		if (error) {
			onSourceMissing?.(source.table, error.message);
			continue;
		}
		sources.push(source.table);
		for (const row of data ?? []) chunks.push(JSON.stringify(row));
	}
	return { text: chunks.join("\n"), sources };
}

/**
 * Which recorded objects are unreferenced, old enough, and deletable.
 *
 * Pure over its inputs so the dry run and the real run share one decision — the
 * report a human approves is the plan that executes.
 */
export function planReconcile(input: {
	objects: LedgerObject[];
	referenceText: string;
	sources: string[];
	now?: number;
	minAgeDays?: number;
	/** Whether a later account store can delete its objects (lib/storage/account, `deleteObject`). */
	storeDeletes?: (store: string) => boolean;
}): ReconcileReport {
	const now = input.now ?? Date.now();
	const minAgeMs = (input.minAgeDays ?? RECONCILE_MIN_AGE_DAYS) * 86_400_000;

	const candidates: ReconcileCandidate[] = [];
	const notDeletable: LedgerObject[] = [];
	let referenced = 0;
	let tooYoung = 0;

	for (const object of input.objects) {
		// Order matters for the counts: report the *reason* a reader would act on.
		// An object both referenced and young is simply in use.
		if (isReferenced(object, input.referenceText)) {
			referenced++;
			continue;
		}
		if (now - Date.parse(object.createdAt) < minAgeMs) {
			tooYoung++;
			continue;
		}
		if (!isDeletable(object, input.storeDeletes)) {
			notDeletable.push(object);
			continue;
		}
		candidates.push({ object, reason: "unreferenced" });
	}

	return {
		examined: input.objects.length,
		referenced,
		tooYoung,
		notDeletable,
		candidates,
		candidateBytes: candidates.reduce(
			(n, c) => n + (c.object.sizeBytes ?? 0),
			0,
		),
		sources: input.sources,
	};
}

/**
 * Whether anything mentions this object.
 *
 * Both the full URL and the provider's own id count. Templates store the URL,
 * but some rows keep only a file id, and an object referenced by id is just as
 * in-use as one referenced by URL.
 */
export function isReferenced(
	object: LedgerObject,
	referenceText: string,
): boolean {
	if (!object.url) return true; // Nothing to match on: assume in use.
	if (referenceText.includes(object.url)) return true;
	if (object.ghlMediaId && referenceText.includes(object.ghlMediaId))
		return true;
	if (object.supabasePath && referenceText.includes(object.supabasePath))
		return true;
	return false;
}
