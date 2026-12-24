/**
 * A guest's pipeline tools: what an account's pipeline_* tools do
 * (lib/mcp/tools/pipelines.ts), over the pipelines kept in this browser
 * (packages/actioneditor-editor/services/local-pipelines.ts).
 *
 * Each keeps the account tool's name, arguments and answer, and makes its
 * change with the same pure helpers (lib/bulk-generate/template-groups.ts and
 * beside it), so a model's habits carry over and so does a pipeline that is
 * later moved to an account. What differs is where the row is: it is read and
 * written here and sent nowhere. test/guest-pipeline-tools.test.ts holds the
 * arguments to the account tools'.
 *
 * Left with an account, on purpose: sharing and collaborators, the agent's
 * schedule (nothing runs by itself in a browser tab), ratio adapt, row forks
 * and a duplicate (they copy templates on our servers), and the social-copy
 * rules and platform overrides (they shape copy written for an account's
 * review queue; a video kept here has one title, description and set of
 * hashtags, edited with queue_set_social_meta).
 *
 * Browser-safe; nothing here talks to a server.
 */

import { absorbDeprecatedPreset } from "@/lib/bulk-generate/absorb-preset";
import { applyExportRatiosAliasToBulk, patchIncludesExportRatios } from "@/lib/bulk-generate/export-ratios";
import {
	deleteGroup,
	deleteGroupError,
	findGroup,
	folderWriteError,
	groupHasMergeFields,
	mergeBulkGeneratePatch,
	moveGroupResult,
	newTemplateGroupId,
	placeGroupError,
	selectGroup,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import { type BulkGenerateConfig, emptyTemplateGroup, normalizeBulkGenerate, selectedGroup } from "@/lib/bulk-generate/types";
import { isLocalTemplateId } from "@/lib/editor/session";
import { compactValue, VERBOSE_PROP, wantsVerbose } from "@/lib/mcp/compact";
import {
	BRAND_GUIDE_FIELD_SCHEMA,
	brandGuideToJson,
	isBrandGuidePatchEmpty,
	mergeBrandGuide,
	parseBrandGuide,
	parseBrandGuidePatch,
} from "@/lib/pipeline/brand-guide";
import { effectiveSourceKit, parseIdList } from "@/lib/source/project-kit";
import type { LocalPipelineRow } from "@/packages/actioneditor-editor/services/local-pipelines";
import type { GuestLocalTool } from "./guest-tool-types";
import { coercePipelineSetting, deepSetPath, PIPELINE_SETTING_ALLOWLIST } from "./pipeline-settings-schema";
import { savedRecipesFromSetting, STYLE_RECIPES } from "./style-recipes";

type Settings = Record<string, unknown>;

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

async function pipelineStore() {
	return import("@/packages/actioneditor-editor/services/local-pipelines");
}

const PIPELINE_ID = {
	type: "string",
	description: "From pipeline_list. Default: the pipeline open in the editor.",
} as const;

/**
 * The pipeline a tool names; with none named, the one the guest is working in.
 * Never makes one: a setting is not a reason for a pipeline to exist.
 */
export async function guestPipelineRow(tool: string, id: unknown): Promise<LocalPipelineRow> {
	const { readLocalPipeline, currentLocalPipeline } = await pipelineStore();
	const asked = str(id);
	if (asked) {
		const row = await readLocalPipeline(asked);
		if (!row) throw new Error(`No pipeline "${asked}" is kept in this browser. pipeline_list names the ones that are.`);
		return row;
	}
	const open = await currentLocalPipeline();
	if (!open) throw new Error(`${tool} needs a pipeline, and this browser has none yet. pipeline_create { name } makes one.`);
	return open;
}

/**
 * Read a pipeline's settings, change them and write them back whole. The open
 * drawer saves its own edits before the read and reads the row again after the
 * write (services/local-pipeline-drawer-sync.ts), so neither copy undoes the other.
 */
export async function changeGuestPipelineSettings<T>(
	tool: string,
	id: unknown,
	change: (gen: Settings, row: LocalPipelineRow) => Promise<{ next: Settings; result: T }> | { next: Settings; result: T },
): Promise<T> {
	const named = await guestPipelineRow(tool, id);
	const drawer = await import("@/packages/actioneditor-editor/services/local-pipeline-drawer-sync");
	await drawer.beforeLocalPipelineWrite(named.id);
	const { readLocalPipeline, replaceLocalPipelineSettings } = await pipelineStore();
	const row = (await readLocalPipeline(named.id)) ?? named;
	const { next, result } = await change({ ...(row.generation_settings ?? {}) }, row);
	const saved = await replaceLocalPipelineSettings(row.id, next);
	if (!saved) throw new Error(`The pipeline "${row.id}" is no longer in this browser.`);
	await drawer.afterLocalPipelineWrite(row.id);
	return result;
}

function bulkOf(gen: Settings): BulkGenerateConfig {
	return normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
}

/** Every template a pipeline's groups name. */
function templateIdsIn(bulk: BulkGenerateConfig): string[] {
	return [...new Set((bulk.groups ?? []).flatMap((g) => Object.values(g.templatesByRatio ?? {}).filter((id) => str(id))))];
}

/**
 * A change may name only templates saved on this device: a made-up id would
 * sit in the group until Generate failed on it. Ids the pipeline held before
 * the change are not checked again (a template deleted since is Generate's to report).
 */
async function assertTemplatesHere(prev: Settings, next: Settings): Promise<void> {
	const before = new Set(templateIdsIn(bulkOf(prev)));
	const added = templateIdsIn(bulkOf(next)).filter((id) => !before.has(id));
	if (added.length === 0) return;
	const { readLocalTemplate } = await import("@/packages/actioneditor-editor/services/local-projects");
	const missing: string[] = [];
	for (const id of added) {
		if (!isLocalTemplateId(id) || !(await readLocalTemplate(id))) missing.push(id);
	}
	if (missing.length > 0) {
		throw new Error(`Template not found on this device: ${missing.join(", ")}. template_list names the ones saved here; editor_save_template saves the open project as one.`);
	}
}

/** The merge keys each template binds (its edit's merge[].find), for hasMergeFields. */
async function boundKeysByTemplate(ids: string[]): Promise<Record<string, string[]>> {
	const { readLocalTemplate } = await import("@/packages/actioneditor-editor/services/local-projects");
	const bound: Record<string, string[]> = {};
	for (const id of ids) {
		const row = isLocalTemplateId(id) ? await readLocalTemplate(id) : null;
		const merge = (row?.edit as { merge?: unknown[] } | undefined)?.merge;
		bound[id] = Array.isArray(merge)
			? merge.map((e) => (e && typeof e === "object" && "find" in e ? String((e as { find: unknown }).find) : "")).filter(Boolean)
			: [];
	}
	return bound;
}

/** The styles a video can be made in on this pipeline: the ones saved on it, then the built-in ones. */
function videoStyleList(gen: Settings): Array<Record<string, unknown>> {
	const agent = (gen.agent ?? {}) as Settings;
	const row = (r: (typeof STYLE_RECIPES)[number], saved: boolean) => ({
		id: r.id,
		name: r.name,
		family: r.family,
		summary: r.summary,
		slots: r.slots.map((s) => `${s.role}${s.optional ? "?" : ""}`),
		...(saved ? { saved: true } : {}),
	});
	return [...savedRecipesFromSetting(agent.savedStyles).map((r) => row(r, true)), ...STYLE_RECIPES.map((r) => row(r, false))];
}

/**
 * What comes after the Generate section is set, for a pipeline kept in this
 * browser. The account's chain goes on to QC, an approval and a schedule on
 * our servers; here the videos land in the pipeline's To review list on this
 * device, and every tool named is one this browser runs.
 */
export function guestNextAfterGenerateSection(pipelineId: string): Record<string, unknown> {
	return {
		workflow: "template-publish",
		step: 3,
		label: "Render the Merge Data rows in this browser (each video joins the pipeline's To review list on this device)",
		tool: "generate_run",
		args: { pipelineId, mode: "all" },
		remaining: "queue_list → queue_set_social_meta. The person downloads each MP4 from Publish → To review.",
		askUser: "Rendering runs in this browser tab and takes a while. Ask before starting it unless the person already asked for the videos.",
	};
}

/** With no template on any group yet, the first step is to author one. */
function guestNextForPipeline(pipelineId: string, bulk: BulkGenerateConfig): Record<string, unknown> {
	if (templateIdsIn(bulk).length > 0) return guestNextAfterGenerateSection(pipelineId);
	return {
		workflow: "editor-authoring",
		step: 1,
		label: "Author the first template for the selected group",
		tool: "editor_begin",
		args: { pipelineId },
		remaining: "editor_begin { pipelineId } → editor_save_template { pipelineId } (Save attaches a group). generate_run only when the person asks for the videos.",
	};
}

/** The shared brand-guide schema, described in one line. */
const BRAND_GUIDE_PROP = {
	...BRAND_GUIDE_FIELD_SCHEMA,
	description:
		"colors.primary|secondary|accent|accent2 (#rrggbb), fonts.heading|body, logo, watermark, brandName, tagline, website, voiceNotes, visualNotes; null clears a field.",
};

export const GUEST_PIPELINE_TOOLS: GuestLocalTool[] = [
	{
		name: "pipeline_get",
		description:
			"One pipeline kept in this browser, with its generation settings (trimmed unless verbose). pipeline_get_settings reads the settings with the template groups and the brand guide.",
		inputSchema: { type: "object", properties: { ...VERBOSE_PROP, pipelineId: PIPELINE_ID } },
		run: async (args) => {
			const row = await guestPipelineRow("pipeline_get", args.pipelineId);
			const pipeline = {
				id: row.id,
				name: row.name,
				generation_settings: row.generation_settings ?? {},
				created_at: new Date(row.createdAt).toISOString(),
				updated_at: new Date(row.updatedAt).toISOString(),
			};
			return wantsVerbose(args) ? { pipeline } : { pipeline: compactValue(pipeline, { maxItems: 5 }), trimmed: true };
		},
	},
	{
		name: "pipeline_update",
		description: "Rename a pipeline kept in this browser.",
		inputSchema: {
			type: "object",
			properties: { pipelineId: PIPELINE_ID, name: { type: "string", description: "The new name." } },
			required: ["name"],
		},
		run: async (args) => {
			const name = str(args.name).slice(0, 120);
			if (!name) throw new Error("pipeline_update needs a name.");
			const row = await guestPipelineRow("pipeline_update", args.pipelineId);
			const drawer = await import("@/packages/actioneditor-editor/services/local-pipeline-drawer-sync");
			await drawer.beforeLocalPipelineWrite(row.id);
			const { patchLocalPipeline } = await pipelineStore();
			const saved = await patchLocalPipeline(row.id, { name });
			if (!saved) throw new Error(`The pipeline "${row.id}" is no longer in this browser.`);
			await drawer.afterLocalPipelineWrite(row.id);
			return { pipeline: { id: saved.id, name: saved.name } };
		},
	},
	{
		name: "pipeline_delete",
		description:
			"Delete a pipeline kept in this browser, with its settings, RSS feeds and websites. Permanent: ask the person first. Its templates are not deleted, and neither are the videos it rendered: the answer says how many are left (videosLeft), queue_list with no pipelineId lists them and queue_delete removes one.",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string", description: "From pipeline_list. Required: the open pipeline is never deleted by default." } },
			required: ["pipelineId"],
		},
		run: async (args) => {
			const asked = str(args.pipelineId);
			if (!asked) throw new Error("pipeline_delete needs the pipelineId to delete (pipeline_list names them).");
			const row = await guestPipelineRow("pipeline_delete", asked);
			const { deleteLocalPipeline } = await pipelineStore();
			await deleteLocalPipeline(row.id);
			// Its drawer, if open, closes: left open it would show a pipeline whose edits are saved nowhere.
			const drawer = await import("@/packages/actioneditor-editor/services/local-pipeline-drawer-sync");
			drawer.afterLocalPipelineDelete(row.id);
			// Its videos stay on the device, and no screen lists them once the pipeline is gone: say so.
			const { listLocalPosts } = await import("@/packages/actioneditor-editor/services/local-posts");
			const videosLeft = (await listLocalPosts(row.id).catch(() => [])).length;
			return {
				ok: true,
				deletedId: row.id,
				name: row.name,
				...(videosLeft > 0
					? {
							videosLeft,
							note: `${videosLeft} video${videosLeft === 1 ? "" : "s"} it rendered ${videosLeft === 1 ? "is" : "are"} still on this device. queue_list with no pipelineId lists ${videosLeft === 1 ? "it" : "them"}; queue_delete removes one.`,
						}
					: {}),
			};
		},
	},
	{
		name: "pipeline_get_settings",
		description:
			"Read a pipeline's generation settings, template groups and brand guide, from this browser. Read brandGuide before editor_generate_image / editor_add_text / editor_add_media so stills and type match the brand. Returns { pipelineId, generationSettings, changeablePaths, effective (the kit generate uses: selectedFiles, avatarIds, objectIds, voiceIds, setIds), groups[] { id, kind video|folder, parentId, sortOrder, templatesByRatio }, selectedGroupId, hasMergeFields, brandGuide, videoStyles, suggestedNext }.",
		inputSchema: { type: "object", properties: { pipelineId: PIPELINE_ID } },
		run: async (args) => {
			const named = await guestPipelineRow("pipeline_get_settings", args.pipelineId);
			// A leftover Generate recipe folds into After videos once, as the account's read does.
			const absorbed = absorbDeprecatedPreset({ ...(named.generation_settings ?? {}) });
			const generationSettings = absorbed.dirty
				? await changeGuestPipelineSettings("pipeline_get_settings", named.id, (gen) => {
						const next = absorbDeprecatedPreset(gen).gen;
						return { next, result: next };
					})
				: absorbed.gen;
			const bulk = bulkOf(generationSettings);
			const bound = await boundKeysByTemplate(templateIdsIn(bulk));
			const hasMergeFields: Record<string, boolean> = {};
			for (const g of bulk.groups ?? []) hasMergeFields[g.id] = groupHasMergeFields(g, bound);
			return {
				pipelineId: named.id,
				name: named.name,
				generationSettings,
				// What pipeline_update_setting may change.
				changeablePaths: Object.keys(PIPELINE_SETTING_ALLOWLIST),
				effective: effectiveSourceKit(generationSettings),
				groups: bulk.groups,
				selectedGroupId: bulk.selectedGroupId,
				hasMergeFields,
				brandGuide: parseBrandGuide(generationSettings.brandGuide),
				videoStyles: videoStyleList(generationSettings),
				suggestedNext: guestNextForPipeline(named.id, bulk),
			};
		},
	},
	{
		name: "pipeline_update_setting",
		description:
			"Change one pipeline generation setting by dot-path, in this browser (it applies to videos made from now on). pipeline_get_settings lists the changeable paths.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				path: {
					type: "string",
					description: "Dot-path into the generation settings, e.g. bulkGenerate.reframe.outputQuality or aiSettings.tone.",
				},
				value: { description: "New value (coerced to the setting's type)." },
			},
			required: ["path", "value"],
		},
		run: async (args) => {
			const path = str(args.path);
			if (!path) throw new Error("pipeline_update_setting needs a path.");
			const coerced = coercePipelineSetting(path, args.value);
			if (!coerced.ok) throw new Error(coerced.error);
			return changeGuestPipelineSettings("pipeline_update_setting", args.pipelineId, async (prev, row) => {
				let next = deepSetPath(prev, coerced.path, coerced.value);
				if (path === "bulkGenerate.exportRatios") {
					const bulk = (next.bulkGenerate as Settings | undefined) ?? {};
					next = { ...next, bulkGenerate: applyExportRatiosAliasToBulk(bulk, true) };
				}
				next = absorbDeprecatedPreset(next).gen;
				if (path.startsWith("agent.")) {
					const { normalizePipelineAgent } = await import("@/lib/pipeline/agent/settings");
					const prevAgent = normalizePipelineAgent((prev.agent as Settings) ?? {});
					const mapped = path === "agent.ideasPerRun" && typeof coerced.value === "number" ? { brandIdeasPerRun: coerced.value } : {};
					next = { ...next, agent: normalizePipelineAgent({ ...prevAgent, ...(next.agent as object), ...mapped }) };
				}
				return { next, result: { ok: true, pipelineId: row.id, path: coerced.path, value: coerced.value, generationSettings: next } };
			});
		},
	},
	{
		name: "pipeline_set_brand_guide",
		description:
			"Set this pipeline's brand guide, in this browser. brandGuide is a patch: omit a field to leave it as it is, pass null to clear that field. clear:true empties the whole guide. pipeline_get_settings reads it back.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				clear: { type: "boolean", description: "Empty this pipeline's brand guide." },
				brandGuide: BRAND_GUIDE_PROP,
			},
		},
		run: async (args) => {
			const clear = args.clear === true;
			if (!clear && args.brandGuide === undefined) throw new Error("Provide brandGuide or clear:true");
			const incoming = clear ? null : parseBrandGuidePatch(args.brandGuide);
			if (incoming && isBrandGuidePatchEmpty(incoming)) throw new Error("brandGuide patch was empty");
			return changeGuestPipelineSettings("pipeline_set_brand_guide", args.pipelineId, (gen, row) => {
				const brandGuide = incoming ? brandGuideToJson(mergeBrandGuide(parseBrandGuide(gen.brandGuide), incoming)) : {};
				return { next: { ...gen, brandGuide }, result: { ok: true, pipelineId: row.id, brandGuide: parseBrandGuide(brandGuide) } };
			});
		},
	},
	{
		name: "pipeline_set_kit_ids",
		description:
			"Replace this pipeline's object / voice / set membership, in this browser. Each list you pass is the FULL desired set: read the current values with pipeline_get_settings first. Ids come from object_list, set_list and ai_list_voices.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				objectIds: { type: "array", items: { type: "string" } },
				setIds: { type: "array", items: { type: "string" } },
				voiceIds: { type: "array", items: { type: "string" }, description: "Kokoro ids or clone ids from ai_list_voices." },
			},
		},
		run: async (args) => {
			const patch: Settings = {};
			if (args.objectIds !== undefined) patch.objectIds = parseIdList(args.objectIds);
			if (args.setIds !== undefined) patch.setIds = parseIdList(args.setIds);
			if (args.voiceIds !== undefined) patch.voiceIds = parseIdList(args.voiceIds);
			if (Object.keys(patch).length === 0) throw new Error("Provide at least one of objectIds, setIds, voiceIds");
			return changeGuestPipelineSettings("pipeline_set_kit_ids", args.pipelineId, (gen, row) => {
				const next = { ...gen, ...patch };
				return { next, result: { ok: true, pipelineId: row.id, effective: effectiveSourceKit(next) } };
			});
		},
	},
	{
		name: "pipeline_set_template_group",
		description:
			"Create or replace one template group on a pipeline kept in this browser. A video group is one video in every size (at most one template per ratio). kind:'folder' makes an optional organizer (no templates, no merge table). parentId nests under a folder; omit it for root (create) or to keep the current parent (update). Omit groupId to create. Templates come from template_list; none is deleted when a slot is replaced.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				groupId: { type: "string", description: "The group to replace. Omit to create one." },
				name: { type: "string" },
				kind: { type: "string", enum: ["video", "folder"], description: "folder organizes children. Default video (or keep existing)." },
				parentId: { type: "string", description: "Nest under this folder id. Omit or empty for root." },
				templatesByRatio: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Ratio id → template id, e.g. {'9:16':'local_abc'}. Ignored on folders.",
				},
			},
		},
		run: async (args) =>
			changeGuestPipelineSettings("pipeline_set_template_group", args.pipelineId, async (gen, row) => {
				const prev = bulkOf(gen);
				const groupId = str(args.groupId) || newTemplateGroupId();
				const isNew = !(prev.groups ?? []).some((g) => g.id === groupId);
				// findGroup falls back to the selected group for an unknown id. A new
				// group must not inherit that group's templates or name.
				const prevGroup = isNew ? emptyTemplateGroup({ id: groupId }) : findGroup(prev, groupId);
				const map = args.templatesByRatio;
				const templatesByRatio =
					map && typeof map === "object" && !Array.isArray(map) ? (map as Record<string, string>) : prevGroup.templatesByRatio;
				const kindRaw = str(args.kind);
				const kind = kindRaw === "folder" || kindRaw === "video" ? kindRaw : isNew ? "video" : prevGroup.kind === "folder" ? "folder" : "video";
				const parentRaw = args.parentId;
				const parentId =
					parentRaw === null || parentRaw === ""
						? undefined
						: typeof parentRaw === "string"
							? parentRaw.trim() || undefined
							: isNew
								? undefined
								: prevGroup.parentId;
				const group = emptyTemplateGroup({
					...(isNew ? {} : prevGroup),
					id: groupId,
					name: str(args.name) || prevGroup.name || "Untitled",
					kind,
					parentId,
					templatesByRatio: kind === "folder" ? {} : templatesByRatio,
				});
				const placed = placeGroupError(prev, group);
				if (placed) throw new Error(placed);
				const bulk = upsertGroup(prev, group, isNew || prev.selectedGroupId === groupId);
				const next = absorbDeprecatedPreset({ ...gen, bulkGenerate: bulk }).gen;
				await assertTemplatesHere(gen, next);
				return {
					next,
					result: {
						ok: true,
						pipelineId: row.id,
						group: findGroup(bulk, groupId),
						selectedGroupId: bulk.selectedGroupId,
						nextStep: guestNextForPipeline(row.id, bulk),
					},
				};
			}),
	},
	{
		name: "pipeline_select_template_group",
		description: "Set which template group Generate and the Generate tab work on, for a pipeline kept in this browser. A folder is allowed (every video under it is generated).",
		inputSchema: {
			type: "object",
			properties: { pipelineId: PIPELINE_ID, groupId: { type: "string", description: "From pipeline_get_settings groups[]." } },
			required: ["groupId"],
		},
		run: async (args) => {
			const groupId = str(args.groupId);
			if (!groupId) throw new Error("pipeline_select_template_group needs a groupId.");
			return changeGuestPipelineSettings("pipeline_select_template_group", args.pipelineId, (gen, row) => {
				const prev = bulkOf(gen);
				if (!(prev.groups ?? []).some((g) => g.id === groupId)) throw new Error(`Unknown group "${groupId}"`);
				const bulk = selectGroup(prev, groupId);
				return {
					next: absorbDeprecatedPreset({ ...gen, bulkGenerate: bulk }).gen,
					result: { ok: true, pipelineId: row.id, selectedGroupId: bulk.selectedGroupId, group: selectedGroup(bulk) },
				};
			});
		},
	},
	{
		name: "pipeline_move_template_group",
		description:
			"Reorder or nest a template group (video or folder) on a pipeline kept in this browser. Omit parentId to keep the current parent (reorder in place); null moves it to root. index is the position among its siblings (0-based). Refuses cycles and nesting deeper than 4.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				groupId: { type: "string" },
				parentId: { type: ["string", "null"], description: "Folder id to nest under. Omit to keep the current parent. null or empty = root." },
				index: { type: "number", description: "Sibling index under the parent. Default: last." },
			},
			required: ["groupId"],
		},
		run: async (args) => {
			const groupId = str(args.groupId);
			if (!groupId) throw new Error("pipeline_move_template_group needs a groupId.");
			return changeGuestPipelineSettings("pipeline_move_template_group", args.pipelineId, (gen, row) => {
				const prev = bulkOf(gen);
				const current = findGroup(prev, groupId);
				const parentRaw = args.parentId;
				const parentId =
					parentRaw === undefined
						? current.parentId?.trim() || null
						: parentRaw === null || parentRaw === ""
							? null
							: typeof parentRaw === "string"
								? parentRaw.trim() || null
								: current.parentId?.trim() || null;
				const index = typeof args.index === "number" && Number.isFinite(args.index) ? args.index : undefined;
				const moved = moveGroupResult(prev, groupId, { parentId, index });
				if (!moved.ok) throw new Error(moved.error);
				return {
					next: absorbDeprecatedPreset({ ...gen, bulkGenerate: moved.config }).gen,
					result: { ok: true, pipelineId: row.id, group: findGroup(moved.config, groupId), selectedGroupId: moved.config.selectedGroupId },
				};
			});
		},
	},
	{
		name: "pipeline_delete_template_group",
		description:
			"Delete a template group from a pipeline kept in this browser. A folder's children move up to its parent. The last video group cannot be deleted. Templates are not deleted (template_delete does that).",
		inputSchema: {
			type: "object",
			properties: { pipelineId: PIPELINE_ID, groupId: { type: "string" } },
			required: ["groupId"],
		},
		run: async (args) => {
			const groupId = str(args.groupId);
			if (!groupId) throw new Error("pipeline_delete_template_group needs a groupId.");
			return changeGuestPipelineSettings("pipeline_delete_template_group", args.pipelineId, (gen, row) => {
				const prev = bulkOf(gen);
				const refused = deleteGroupError(prev, groupId);
				if (refused) throw new Error(refused);
				const bulk = deleteGroup(prev, groupId);
				return {
					next: absorbDeprecatedPreset({ ...gen, bulkGenerate: bulk }).gen,
					result: { ok: true, pipelineId: row.id, selectedGroupId: bulk.selectedGroupId },
				};
			});
		},
	},
	{
		name: "pipeline_set_generate_section",
		description:
			"Assign templates to aspect ratios and write the Merge Data table for one video group of a pipeline kept in this browser (groupId; folders are refused). The group's templatesByRatio keys are the sizes a run renders. Each mergeData row is one video; a blank cell keeps the template's own text. Templates come from template_list (editor_save_template saves the open project as one). Returns { ok, pipelineId, bulkGenerate, nextStep }; generate_run then renders the rows in this browser.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: PIPELINE_ID,
				groupId: { type: "string", description: "Which group to write. Default: the pipeline's selected group." },
				bulkGenerate: {
					type: "object",
					description:
						"Merged into the group: templatesByRatio {'9:16':'templateId'} (needed to run), mergeData {rows:[{id, values:{KEY:'text'}}]}, clipMatch. reframe.outputQuality is pipeline-wide.",
					additionalProperties: true,
				},
			},
			required: ["bulkGenerate"],
		},
		run: async (args) => {
			const patch = args.bulkGenerate;
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("bulkGenerate object is required");
			// The retired planner's keys are refused, not stored: writing `slides`
			// would look like it worked and then generate nothing.
			const retired = ["slides", "inputMode", "trackCount"].filter((key) => (patch as Settings)[key] !== undefined);
			if (retired.length > 0) {
				throw new Error(
					`${retired.join(", ")} belonged to the retired slide planner and no longer generate anything. A pipeline now renders one template per aspect ratio (bulkGenerate.templatesByRatio) filled from the Merge Data table (bulkGenerate.mergeData): put the intro, footage and outro in that one template as clips.`,
				);
			}
			const groupId = str(args.groupId) || undefined;
			return changeGuestPipelineSettings("pipeline_set_generate_section", args.pipelineId, async (gen, row) => {
				const prevBulk = (gen.bulkGenerate as Settings | undefined) ?? {};
				const aliased = applyExportRatiosAliasToBulk({ ...(patch as Settings) }, patchIncludesExportRatios(patch as Settings));
				const folder = folderWriteError(findGroup(normalizeBulkGenerate(prevBulk as BulkGenerateConfig), groupId));
				if (folder) throw new Error(folder);
				const bulk = mergeBulkGeneratePatch(prevBulk as BulkGenerateConfig, aliased, groupId);
				const next = { ...gen, bulkGenerate: bulk };
				await assertTemplatesHere(gen, next);
				return {
					next,
					result: { ok: true, pipelineId: row.id, bulkGenerate: bulk, nextStep: guestNextForPipeline(row.id, normalizeBulkGenerate(bulk)) },
				};
			});
		},
	},
];
