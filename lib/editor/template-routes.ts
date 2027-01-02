import { aliasMapFromRefs, rewriteExactUrls } from "@/lib/avatar/looks";
import { parseMediaRefs } from "@/lib/avatar/types";
import { removeDeletedTemplateFromPipelines } from "@/lib/bulk-generate/template-delete-groups";
import { BOX_PAGE_COOKIE } from "@/lib/auth/box-session";
import { workflowMachineOfCookies } from "@/lib/auth/workflow-machine-session";
import { processTemplateCaptionsForSave } from "@/lib/caption/srt-sync";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { listTemplateIdsForAccessiblePipelines } from "@/lib/pipeline/template-media";
import { getServiceSupabase } from "@/lib/supabase/service";
import { withRenderAnywhereFlag } from "@/lib/site/plugin-cloud-render-server";
import { withTemplateRequirements } from "@/lib/template/requires";
import {
	SHOTSTACK_TEMPLATE_SELECT,
	shotstackVisibleOrFilter,
	userCanSeeTemplate,
} from "@/lib/template/visibility";

import {
	isValidTemplateVersion,
	TEMPLATE_CHANGED,
	templateChangedDetails,
	templateVersionIsStale,
} from "@/lib/template/version";
import {
	historyTrimNote,
	mergeHistoryOverRow,
	withEditHistoryJson,
} from "@/packages/actioneditor-editor/stores/history-persistence";

export { SHOTSTACK_TEMPLATE_SELECT };

/**
 * A failed PATCH as JSON: the error, and for a save refused because the row
 * moved on (409 TEMPLATE_CHANGED), which save the row holds, when it was made
 * and a message saying so.
 */
export function templatePatchErrorBody(res: {
	error: string;
	details?: Record<string, unknown>;
}): Record<string, unknown> {
	return res.details ? { error: res.error, ...res.details } : { error: res.error };
}

const BUILTIN_READONLY = "Built-in template is read-only; clone it first";

const PATCH_ROW_SELECT = "id, is_builtin, updated_at, name";
/** The row's merge fields (its edit history is one), not its whole edit. */
const ROW_MERGE_SELECT = "row_merge:edit->merge";
/** Writes an edit save makes before it gives up on a row other saves keep moving. */
const HISTORY_MERGE_ATTEMPTS = 3;

/** The client's `history_base`: a list of step keys, or null when it sent none. */
function historyBaseFrom(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	return value.filter((key): key is string => typeof key === "string").slice(0, 5_000);
}

/**
 * Whether the request this save came in on is from a HighLevel workflow machine's page
 * (lib/auth/workflow-machine-session.ts): such a save hosts no new caption file in the
 * account's My Files. False outside a request (a server tool's save).
 */
async function savedByWorkflowMachine(): Promise<boolean> {
	try {
		const { cookies } = await import("@/src/web/request");
		const store = await cookies();
		return workflowMachineOfCookies(store.get(SESSION_COOKIE)?.value, store.get(BOX_PAGE_COOKIE)?.value) !== null;
	} catch {
		return false;
	}
}

/**
 * Run the caption→SRT save sync over a template `edit` (mutating it in place to
 * set rich-caption `src` values) and return the `caption_srt_assets` rows for
 * the DB column. Never throws — caption processing must not block template saves.
 */
async function safeProcessCaptions(
	edit: Record<string, unknown>,
	internalUserId: string,
): Promise<unknown[] | null> {
	try {
		const processed = await processTemplateCaptionsForSave(edit, { internalUserId, hostNew: !(await savedByWorkflowMachine()) });
		return processed.captionAssets.length > 0 ? processed.captionAssets : null;
	} catch (err) {
		console.warn("[shotstack-templates] caption SRT processing failed:", err);
		return null;
	}
}

/** @deprecated use shotstackVisibleOrFilter + join-table ids */
export function shotstackListOrFilter(userId: string, sharedTemplateIds: string[]) {
	return shotstackVisibleOrFilter(userId, sharedTemplateIds);
}

export async function visibleTemplateOrFilter(userId: string) {
	// Own templates, built-ins, and the templates on a pipeline shared with the
	// caller. A project tag no longer shows a template to anyone.
	const ids = await listTemplateIdsForAccessiblePipelines(
		getServiceSupabase(),
		userId,
	);
	return shotstackVisibleOrFilter(userId, ids);
}

/**
 * App cookie routes: list templates for the internal user.
 */
export async function listTemplatesForUser(
	internalUserId: string,
	opts?: { kind?: "authoring" | "instance" | "all" },
) {
	const supabase = getServiceSupabase();
	const orFilter = await visibleTemplateOrFilter(internalUserId);
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select(SHOTSTACK_TEMPLATE_SELECT)
		.or(orFilter)
		.order("updated_at", { ascending: false });
	if (error) return { ok: false as const, status: 500, error: error.message };
	const filter = opts?.kind ?? "all";
	const rows = (data ?? []).filter((row) => {
		const kind = (row as { kind?: string }).kind ?? "master";
		if (filter === "all") return true;
		if (filter === "instance") return kind === "instance";
		return kind !== "instance";
	});
	// What each needs that not every place has (plugin clip kinds), read from its edit.
	return { ok: true as const, data: rows.map(withTemplateRequirements) };
}

export async function getTemplateByIdForUser(internalUserId: string, id: string) {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select(SHOTSTACK_TEMPLATE_SELECT)
		.eq("id", id)
		.maybeSingle();
	if (error) return { ok: false as const, status: 500, error: error.message };
	if (!data) return { ok: false as const, status: 404, error: "Not found" };
	const visible = await userCanSeeTemplate(supabase, internalUserId, data, id);
	if (!visible) return { ok: false as const, status: 404, error: "Not found" };
	const { data: avatars } = await supabase
		.from("user_avatars")
		.select("source_images")
		.eq("user_id", internalUserId);
	const aliases = aliasMapFromRefs(
		(avatars ?? []).flatMap((row) => parseMediaRefs(row.source_images)),
	);
	const edit = aliases.size > 0 ? rewriteExactUrls(data.edit, aliases) : data.edit;
	const found = { ok: true as const, data: withTemplateRequirements({ ...data, edit }) };
	// With the site's warning when its owner asks that every clip render anywhere (lib/site/plugin-cloud-render.ts).
	return { ...found, data: withRenderAnywhereFlag(found.data) };
}

export async function createTemplateForUser(
	internalUserId: string,
	body: {
		name: string;
		edit?: Record<string, unknown>;
		default_env?: string;
		/** Sent by older callers; projects are gone and these are not read. */
		project_id?: string | null;
		project_ids?: string[] | null;
		projectIds?: string[] | null;
		source?: unknown;
		kind?: "master" | "fork" | "instance";
		parentTemplateId?: string | null;
		pipelineId?: string | null;
		mergeRowId?: string | null;
		templateGroupId?: string | null;
		lineage?: Record<string, unknown> | null;
	},
) {
	if (!body.name || typeof body.name !== "string" || !body.name.trim()) {
		return { ok: false as const, status: 400, error: "name is required" };
	}
	const edit = body.edit && typeof body.edit === "object" ? body.edit : {};
	const default_env = body.default_env === "stage" || body.default_env === "v1" ? body.default_env : "v1";
	const supabase = getServiceSupabase();
	const captionSrtAssets = await safeProcessCaptions(edit, internalUserId);

	const now = new Date().toISOString();
	const { data: row, error } = await supabase
		.from("shotstack_templates")
		.insert({
			user_id: internalUserId,
			name: body.name.trim(),
			edit,
			default_env,
			is_builtin: false,
			source_path: null,
			caption_srt_assets: captionSrtAssets,
			kind: body.kind === "fork" || body.kind === "instance" ? body.kind : "master",
			parent_template_id: body.parentTemplateId ?? null,
			pipeline_id: body.pipelineId ?? null,
			merge_row_id: body.mergeRowId ?? null,
			template_group_id: body.templateGroupId ?? null,
			lineage: body.lineage ?? null,
			updated_at: now,
		})
		.select(SHOTSTACK_TEMPLATE_SELECT)
		.single();
	if (error || !row) {
		return { ok: false as const, status: 500, error: error?.message ?? "Failed to create template" };
	}
	// Saved, and told when a clip needs a plugin this site cannot render everywhere (`renderAnywhere`).
	return { ok: true as const, data: withRenderAnywhereFlag(row) };
}

export async function patchTemplateForUser(
	internalUserId: string,
	id: string,
	body: {
		name?: string;
		edit?: Record<string, unknown>;
		default_env?: string;
		project_ids?: string[] | null;
		projectIds?: string[] | null;
		lineage?: Record<string, unknown> | null;
		/** Refuse the write if the row has moved on from this version. */
		expected_updated_at?: string;
		/**
		 * The keys of the edit-history steps in the row as the saving page last
		 * loaded or saved it (historyBaseKeys): the steps that page had. See
		 * the history merge below.
		 */
		history_base?: unknown;
	},
) {
	const supabase = getServiceSupabase();
	// With an edit, the row's merge fields too: the edit history is merged below.
	const withHistory = body.edit !== undefined;
	const readRow = (select: string) =>
		supabase.from("shotstack_templates").select(select).eq("id", id).eq("user_id", internalUserId).maybeSingle();
	const first = await readRow(withHistory ? `${PATCH_ROW_SELECT}, ${ROW_MERGE_SELECT}` : PATCH_ROW_SELECT);
	let existing = first.data as {
		id: string;
		is_builtin: boolean | null;
		updated_at: string | null;
		name: string | null;
		row_merge?: unknown;
	} | null;
	let historyReadable = withHistory;
	if (first.error && withHistory) {
		// Never fail a save over the merge: write as sent, and say so.
		console.warn(
			`[template-save] ${id}: the row's edit history could not be read (${first.error.message}); this save is not merged with it`,
		);
		historyReadable = false;
		existing = (await readRow(PATCH_ROW_SELECT)).data as typeof existing;
	}

	if (!existing) {
		const { data: builtin } = await supabase
			.from("shotstack_templates")
			.select("id")
			.eq("id", id)
			.eq("is_builtin", true)
			.maybeSingle();
		if (builtin) return { ok: false as const, status: 409, error: BUILTIN_READONLY };
		return { ok: false as const, status: 404, error: "Not found" };
	}

	if (existing.is_builtin) {
		return { ok: false as const, status: 409, error: BUILTIN_READONLY };
	}

	const expected = body.expected_updated_at;
	if (expected !== undefined && !isValidTemplateVersion(expected)) {
		return { ok: false as const, status: 400, error: "expected_updated_at must be a timestamp" };
	}
	if (expected !== undefined && templateVersionIsStale(existing.updated_at, expected)) {
		return {
			ok: false as const,
			status: 409,
			error: TEMPLATE_CHANGED,
			details: templateChangedDetails({
				name: existing.name,
				currentUpdatedAt: existing.updated_at,
				expectedUpdatedAt: expected,
			}),
		};
	}

	const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (body.name !== undefined) {
		if (typeof body.name !== "string" || !body.name.trim()) {
			return { ok: false as const, status: 400, error: "name must be non-empty" };
		}
		updates.name = body.name.trim();
	}
	if (body.edit !== undefined) {
		if (!body.edit || typeof body.edit !== "object") {
			return { ok: false as const, status: 400, error: "edit must be an object" };
		}
		const captionSrtAssets = await safeProcessCaptions(body.edit, internalUserId);
		updates.edit = body.edit;
		updates.caption_srt_assets = captionSrtAssets;
	}
	if (body.default_env !== undefined) {
		if (body.default_env !== "stage" && body.default_env !== "v1") {
			return { ok: false as const, status: 400, error: "default_env must be stage or v1" };
		}
		updates.default_env = body.default_env;
	}
	if (body.lineage !== undefined) {
		updates.lineage = body.lineage;
	}

	// The edit's history is merged with the row's, so no save loses a step
	// another session saved (packages/actioneditor-editor/stores/history-persistence.ts):
	// a step the saver had (`history_base`) and does not write is gone, as an
	// undo or the cap takes it; every other step in the row is kept, marked
	// superseded. Every save of an edit, not only one over a row that moved: a
	// superseded step is on no session's stack, so only this carries it on.
	const outgoingEdit = updates.edit as Record<string, unknown> | undefined;
	const historyBase = historyBaseFrom(body.history_base);
	let rowVersion: string = existing.updated_at ?? "";
	let rowMerge: unknown = existing.row_merge;
	// What the last write's merge kept (set by write()).
	const history: { merged: { kept: number; superseded: number; note: string | null } | null } = { merged: null };
	// The check above reads, then this writes, and captions run in between. Matching
	// on the version just read is what makes the refusal hold across that gap, and
	// what makes the history merged the one in the row this save writes over.
	const conditioned = () => !!rowVersion && (expected !== undefined || (!!outgoingEdit && historyReadable));
	const write = () => {
		if (outgoingEdit && historyReadable) {
			const merged = mergeHistoryOverRow({
				outgoing: outgoingEdit,
				row: { merge: rowMerge },
				base: historyBase,
				versionChecked: expected !== undefined,
			});
			updates.edit = merged ? withEditHistoryJson(outgoingEdit, merged.json) : outgoingEdit;
			history.merged = merged
				? { kept: merged.kept, superseded: merged.superseded, note: historyTrimNote(merged.trim) }
				: null;
		}
		let update = supabase
			.from("shotstack_templates")
			.update(updates)
			.eq("id", id)
			.eq("user_id", internalUserId);
		if (conditioned()) update = update.eq("updated_at", rowVersion);
		return update.select(SHOTSTACK_TEMPLATE_SELECT).maybeSingle();
	};
	let written = await write();
	// A save that names no version lost a race with another one: merge with the
	// row as that left it, and write again.
	for (let attempt = 1; !written.error && !written.data && conditioned() && expected === undefined; attempt++) {
		const now = (await readRow(`updated_at, name, ${ROW_MERGE_SELECT}`)).data as {
			updated_at: string | null;
			name: string | null;
			row_merge?: unknown;
		} | null;
		if (!now) return { ok: false as const, status: 404, error: "Not found" };
		if (attempt >= HISTORY_MERGE_ATTEMPTS) {
			return {
				ok: false as const,
				status: 409,
				error: TEMPLATE_CHANGED,
				details: templateChangedDetails({
					name: now.name,
					currentUpdatedAt: now.updated_at,
					expectedUpdatedAt: rowVersion,
				}),
			};
		}
		rowVersion = now.updated_at ?? "";
		rowMerge = now.row_merge;
		updates.updated_at = new Date().toISOString();
		written = await write();
	}
	const { data, error } = written;
	const historyMerged = history.merged;
	if (data && historyMerged && (historyMerged.superseded > 0 || historyMerged.note)) {
		console.warn(
			`[template-save] ${id}: kept ${historyMerged.superseded} edit-history step(s) from the row that this save did not have, marked superseded${historyMerged.note ? `. ${historyMerged.note}` : ""}`,
		);
	}

	if (!error && !data && expected !== undefined) {
		// Another save landed between the read and this write. Say which one.
		const { data: now } = await supabase
			.from("shotstack_templates")
			.select("updated_at, name")
			.eq("id", id)
			.eq("user_id", internalUserId)
			.maybeSingle();
		if (!now) return { ok: false as const, status: 404, error: "Not found" };
		return {
			ok: false as const,
			status: 409,
			error: TEMPLATE_CHANGED,
			details: templateChangedDetails({
				name: now.name,
				currentUpdatedAt: now.updated_at,
				expectedUpdatedAt: expected,
			}),
		};
	}
	if (error || !data) {
		return { ok: false as const, status: 500, error: error?.message ?? "Update failed" };
	}

	// The save is never refused over the site's "every clip must render anywhere" rule: a refused
	// save loses work, and clips made before the rule are still in templates. The reply says so
	// instead (`renderAnywhere`: a code, the plugins not approved for cloud render, a sentence).
	return { ok: true as const, data: withRenderAnywhereFlag({ ...data, ...(historyMerged ? { historyMerged } : {}) }) };
}

export async function deleteTemplateForUser(internalUserId: string, id: string) {
	const supabase = getServiceSupabase();
	const { data: builtin } = await supabase
		.from("shotstack_templates")
		.select("id")
		.eq("id", id)
		.eq("is_builtin", true)
		.maybeSingle();
	if (builtin) {
		return { ok: false as const, status: 409, error: BUILTIN_READONLY };
	}
	const { data: deleted, error } = await supabase
		.from("shotstack_templates")
		.delete()
		.eq("id", id)
		.eq("user_id", internalUserId)
		.select("id, pipeline_id, template_group_id");
	if (error) return { ok: false as const, status: 500, error: error.message };
	if (!deleted || deleted.length === 0) {
		return { ok: false as const, status: 404, error: "Not found" };
	}
	const removedGroups = await removeDeletedTemplateFromPipelines(
		supabase,
		internalUserId,
		deleted[0]!,
	);
	return { ok: true as const, removedGroups };
}

export async function cloneTemplateForUser(
	internalUserId: string,
	id: string,
	overrides: {
		name?: string;
		project_id?: string | null;
		project_ids?: string[] | null;
		projectIds?: string[] | null;
		kind?: "master" | "fork" | "instance";
		parentTemplateId?: string | null;
		pipelineId?: string | null;
		mergeRowId?: string | null;
		templateGroupId?: string | null;
		lineage?: Record<string, unknown> | null;
	},
) {
	const supabase = getServiceSupabase();
	const sourceRes = await getTemplateByIdForUser(internalUserId, id);
	if (!sourceRes.ok) return sourceRes;

	const source = sourceRes.data as {
		id: string;
		name: string;
		edit: unknown;
		default_env: string | null;
		is_builtin: boolean;
	};

	const name =
		typeof overrides.name === "string" && overrides.name.trim() ? overrides.name.trim() : `${source.name} (copy)`;
	const now = new Date().toISOString();
	const { data: row, error } = await supabase
		.from("shotstack_templates")
		.insert({
			user_id: internalUserId,
			name,
			edit: source.edit ?? {},
			default_env: source.default_env === "stage" ? "stage" : "v1",
			is_builtin: false,
			source_path: null,
			kind: overrides.kind === "fork" || overrides.kind === "instance" ? overrides.kind : "master",
			parent_template_id: overrides.parentTemplateId ?? id,
			pipeline_id: overrides.pipelineId ?? null,
			merge_row_id: overrides.mergeRowId ?? null,
			template_group_id: overrides.templateGroupId ?? null,
			lineage: overrides.lineage ?? null,
			// Both alike until somebody saves it.
			created_at: now,
			updated_at: now,
		})
		.select(SHOTSTACK_TEMPLATE_SELECT)
		.single();

	if (error || !row) {
		return { ok: false as const, status: 500, error: error?.message ?? "Failed to clone template" };
	}
	return { ok: true as const, data: row };
}
