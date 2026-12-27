/**
 * Media placed on a pipeline's templates, as opposed to everything in the
 * template owner's library.
 *
 * A pipeline share already lets a collaborator see files selected as sources.
 * Clips on the timeline are a different set: their URLs live in the ShotStack
 * edit, and they are the only extra files a share should reveal. Anyone who
 * can open the pipeline (owner, editor, or viewer) can see those files and
 * the templates that reference them. A file that is merely in the same
 * HighLevel account, and not on one of those templates, stays hidden.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	isSharedGhlMediaUrl,
	sharedGhlLocationIdHere,
	SHARED_STORAGE_SOURCE_ID,
} from "@/lib/pipeline/selected-files";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** HighLevel CDN clip: location id, then the provider file id. */
const FILESAFE_MEDIA =
	/https?:\/\/assets\.cdn\.filesafe\.space\/([^/\s]+)\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/**
 * HighLevel file address since 2026-11-10: the file id, then its name. The
 * location is not in it (resolveTemplateMediaLocations reads it back).
 */
const HIGHLEVEL_FILE =
	/https?:\/\/files\.leadconnectorhq\.com\/file\/([0-9a-f]{24})\/[^\s"'<>\\]+/gi;

const IN_CHUNK = 80;

export interface TemplateMediaRef {
	provider: string;
	sourceId: string;
	fileId: string;
	url: string;
	/**
	 * True when the URL does not say which location holds the file. Provider
	 * and sourceId are then a guess until resolveTemplateMediaLocations runs.
	 */
	locationUnknown?: boolean;
}

function addTemplateId(into: Set<string>, value: unknown) {
	if (typeof value !== "string") return;
	const id = value.trim();
	if (UUID.test(id)) into.add(id);
}

function addTemplateMap(into: Set<string>, raw: unknown) {
	if (!raw || typeof raw !== "object") return;
	for (const value of Object.values(raw as Record<string, unknown>)) {
		addTemplateId(into, value);
	}
}

function addMergeRowTemplates(into: Set<string>, merge: unknown) {
	if (!merge || typeof merge !== "object") return;
	const rows = (merge as { rows?: unknown }).rows;
	if (!Array.isArray(rows)) return;
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		addTemplateMap(
			into,
			(row as { templatesByRatio?: unknown }).templatesByRatio,
		);
	}
}

/**
 * Template ids assigned on a pipeline: each group's ratio map, per-row forks,
 * and the legacy root maps. Folders and empty slots contribute nothing.
 */
export function collectPipelineTemplateIds(
	generationSettings: unknown,
): string[] {
	const ids = new Set<string>();
	if (!generationSettings || typeof generationSettings !== "object") return [];
	const bulk = (generationSettings as { bulkGenerate?: unknown }).bulkGenerate;
	if (!bulk || typeof bulk !== "object") return [];
	const config = bulk as {
		templatesByRatio?: unknown;
		mergeData?: unknown;
		groups?: unknown;
	};
	addTemplateMap(ids, config.templatesByRatio);
	addMergeRowTemplates(ids, config.mergeData);
	if (Array.isArray(config.groups)) {
		for (const group of config.groups) {
			if (!group || typeof group !== "object") continue;
			const g = group as { templatesByRatio?: unknown; mergeData?: unknown };
			addTemplateMap(ids, g.templatesByRatio);
			addMergeRowTemplates(ids, g.mergeData);
		}
	}
	return Array.from(ids);
}

/**
 * HighLevel clips embedded in a template edit, at either of its file
 * addresses. Merge tokens (`{{ S1_MEDIA }}`) are not files. The shared My Files
 * location is stored as SharedStorage; any other location stays HighLevel. A
 * clip at the newer address comes back with `locationUnknown`.
 */
export function collectTemplateMediaRefs(edit: unknown): TemplateMediaRef[] {
	const found = new Map<string, TemplateMediaRef>();
	const walk = (node: unknown) => {
		if (typeof node === "string") {
			FILESAFE_MEDIA.lastIndex = 0;
			for (const match of node.matchAll(FILESAFE_MEDIA)) {
				const fileId = match[2];
				if (!fileId || found.has(fileId)) continue;
				const url = match[0];
				const shared = isSharedGhlMediaUrl(url);
				found.set(fileId, {
					provider: shared ? "SharedStorage" : "HighLevel",
					sourceId: shared ? SHARED_STORAGE_SOURCE_ID : match[1],
					fileId,
					url,
				});
			}
			HIGHLEVEL_FILE.lastIndex = 0;
			for (const match of node.matchAll(HIGHLEVEL_FILE)) {
				const fileId = match[1].toLowerCase();
				if (found.has(fileId)) continue;
				found.set(fileId, {
					provider: "HighLevel",
					sourceId: "",
					fileId,
					url: match[0],
					locationUnknown: true,
				});
			}
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (node && typeof node === "object") {
			for (const value of Object.values(node as Record<string, unknown>))
				walk(value);
		}
	};
	walk(edit);
	return Array.from(found.values());
}

/**
 * Fill in the location of clips whose URL does not carry one, from the ledger
 * row their upload wrote. A clip the ledger does not know (uploaded inside
 * HighLevel itself) keeps `locationUnknown` and stays HighLevel with no
 * location. Changes the refs in place and returns them.
 */
export async function resolveTemplateMediaLocations(
	supabase: SupabaseClient,
	refs: TemplateMediaRef[],
): Promise<TemplateMediaRef[]> {
	const unknown = refs.filter((ref) => ref.locationUnknown);
	if (unknown.length === 0) return refs;
	const { ledgerLocationsByUrl } = await import("@/lib/storage/object-ledger");
	const locations = await ledgerLocationsByUrl(
		unknown.map((ref) => ref.url),
		supabase,
	);
	for (const ref of unknown) {
		const location = locations.get(ref.url);
		if (!location) continue;
		const shared = location === sharedGhlLocationIdHere();
		ref.provider = shared ? "SharedStorage" : "HighLevel";
		ref.sourceId = shared ? SHARED_STORAGE_SOURCE_ID : location;
		delete ref.locationUnknown;
	}
	return refs;
}

export function accessiblePipelineOrFilter(
	userId: string,
	sharedIds: string[],
): string {
	return sharedIds.length > 0
		? `user_id.eq.${userId},id.in.(${sharedIds.join(",")})`
		: `user_id.eq.${userId}`;
}

async function accessiblePipelineSettings(
	supabase: SupabaseClient,
	userId: string,
): Promise<unknown[]> {
	if (!userId) return [];
	const { data: pipelineShares, error: shareErr } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id")
		.eq("user_id", userId);
	if (shareErr) throw new Error(shareErr.message);
	const sharedIds = (pipelineShares ?? [])
		.map((row) => row.pipeline_id as string)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	const { data: pipelines, error } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.or(accessiblePipelineOrFilter(userId, sharedIds));
	if (error) throw new Error(error.message);
	return (pipelines ?? []).map((row) => row.generation_settings);
}

/** Template ids on pipelines this user owns or that are shared with them. */
export async function listTemplateIdsForAccessiblePipelines(
	supabase: SupabaseClient,
	userId: string,
): Promise<string[]> {
	const settings = await accessiblePipelineSettings(supabase, userId);
	const ids = new Set<string>();
	for (const generationSettings of settings) {
		for (const id of collectPipelineTemplateIds(generationSettings))
			ids.add(id);
	}
	return Array.from(ids);
}

export async function templateIsOnAccessiblePipeline(
	supabase: SupabaseClient,
	userId: string,
	templateId: string,
): Promise<boolean> {
	if (!UUID.test(templateId)) return false;
	const ids = await listTemplateIdsForAccessiblePipelines(supabase, userId);
	return ids.includes(templateId);
}

/** A template's edit, and whose template it is. */
export interface TemplateEditRow {
	id: string;
	edit: unknown;
	user_id: string | null;
	/** One of the site's own templates. */
	is_builtin: boolean;
}

/** The given templates' edits, with whose they are. Missing rows are skipped. */
export async function listTemplateEditRows(
	supabase: SupabaseClient,
	templateIds: string[],
): Promise<TemplateEditRow[]> {
	const rows: TemplateEditRow[] = [];
	for (let i = 0; i < templateIds.length; i += IN_CHUNK) {
		const chunk = templateIds.slice(i, i + IN_CHUNK);
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("id, edit, user_id, is_builtin")
			.in("id", chunk);
		if (error) throw new Error(error.message);
		for (const row of data ?? []) {
			rows.push({ id: String(row.id ?? ""), edit: row.edit, user_id: (row.user_id as string | null) ?? null, is_builtin: row.is_builtin === true });
		}
	}
	return rows;
}
