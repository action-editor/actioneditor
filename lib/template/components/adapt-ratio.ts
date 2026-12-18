/**
 * Create or rebuild a template-group sibling at another aspect ratio using
 * template-component zones. Recompose PATCHes an existing sibling id.
 */

import { isIdeaTemplateGroupId } from "@/lib/bulk-generate/idea-template-groups";
import {
	findGroup,
	pipelineRatioIds,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import {
	coerceComponentScenes,
	normalizeBulkGenerate,
	ratioAutoUpdate,
	type BulkGenerateConfig,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import { templateRefAllowed, type TemplateRefRow } from "@/lib/pipeline/template-refs";
import { getServiceSupabase } from "@/lib/supabase/service";
import { userCanSeeTemplate } from "@/lib/template/visibility";
import { withRowHistoryKept } from "./keep-row-history";
import { compiledToEdit } from "./build-edit";
import { copyCaptionAndPresenterTracks } from "./copy-overlays";
import { flattenScenes } from "./expand-slideshow";
import { inferScenesFromEdit } from "./infer-scenes";
import { nearestComponentRatio } from "./nearest-ratio";
import { LOOKS, type Look } from "./motion";
import { compileScenes } from "./recipes";
import type { ComposeScene } from "./types";
import { dimensionsForRatio } from "@/lib/mcp/video-format";

export type AdaptMode = "fill-missing" | "make" | "recompose-from";

export interface AdaptTarget {
	ratio: string;
	fromRatio: string;
	existingId: string;
	/** After a successful first fill, turn auto-update on. */
	enableAutoUpdate: boolean;
}

export function shouldSkipGroupAdapt(group: TemplateGroup): boolean {
	if (group.kind === "folder") return true;
	if (!isIdeaTemplateGroupId(group.id)) return false;
	return !(group.componentScenes && group.componentScenes.length > 0);
}

export function firstAssignedSource(
	group: TemplateGroup,
	prefer?: string | null,
	sourceTemplateId?: string | null,
): { ratio: string; templateId: string } | null {
	const explicitId = sourceTemplateId?.trim() ?? "";
	const preferId = prefer?.trim() ?? "";
	if (explicitId) {
		if (preferId) return { ratio: preferId, templateId: explicitId };
		for (const [ratio, raw] of Object.entries(group.templatesByRatio ?? {})) {
			if ((raw ?? "").trim() === explicitId) {
				return { ratio, templateId: explicitId };
			}
		}
		const firstKey = Object.keys(group.templatesByRatio ?? {})[0];
		return { ratio: firstKey || "9:16", templateId: explicitId };
	}
	if (preferId) {
		const id = (group.templatesByRatio[preferId] ?? "").trim();
		if (id) return { ratio: preferId, templateId: id };
	}
	for (const [ratio, raw] of Object.entries(group.templatesByRatio ?? {})) {
		const id = raw?.trim() ?? "";
		if (id) return { ratio, templateId: id };
	}
	return null;
}

/**
 * Ratios to fill or rebuild. Does not invent slots that are not already on
 * the group or the pipeline union — callers add empty keys first.
 */
export function planAdaptTargets(
	config: BulkGenerateConfig,
	group: TemplateGroup,
	opts: {
		mode: AdaptMode;
		ratio?: string | null;
		fromRatio?: string | null;
		/** Do not rebuild this canvas (the one just saved). */
		skipRatio?: string | null;
		/** Client already has this id even if the group map is stale. */
		sourceTemplateId?: string | null;
	},
): AdaptTarget[] {
	if (shouldSkipGroupAdapt(group)) return [];
	const source = firstAssignedSource(
		group,
		opts.fromRatio,
		opts.sourceTemplateId,
	);
	const skip = opts.skipRatio?.trim() ?? "";
	const wanted = new Set<string>();
	if (opts.mode === "make" && opts.ratio?.trim()) {
		wanted.add(opts.ratio.trim());
	} else if (opts.mode === "recompose-from") {
		if (!source) return [];
		for (const [ratio, raw] of Object.entries(group.templatesByRatio ?? {})) {
			if (ratio === skip) continue;
			if (!raw?.trim()) continue;
			if (!ratioAutoUpdate(group, ratio)) continue;
			wanted.add(ratio);
		}
	} else {
		if (opts.ratio?.trim()) {
			wanted.add(opts.ratio.trim());
		} else {
			const slots = new Set([
				...pipelineRatioIds(config),
				...Object.keys(group.templatesByRatio ?? {}),
			]);
			for (const ratio of slots) {
				if (source && ratio === source.ratio) continue;
				const filled = (group.templatesByRatio[ratio] ?? "").trim();
				if (filled) continue;
				wanted.add(ratio);
			}
		}
	}
	const targets: AdaptTarget[] = [];
	for (const ratio of wanted) {
		if (ratio === skip) continue;
		if (source && ratio === source.ratio && opts.mode !== "recompose-from") {
			continue;
		}
		const existingId = (group.templatesByRatio[ratio] ?? "").trim();
		if (opts.mode === "fill-missing" && existingId) continue;
		if (opts.mode === "make" && existingId) continue;
		targets.push({
			ratio,
			fromRatio: source?.ratio ?? "",
			existingId,
			enableAutoUpdate: !!source,
		});
	}
	return targets;
}

export function applyAdaptToGroup(
	group: TemplateGroup,
	opts: {
		scenes?: ComposeScene[];
		templatesByRatio: Record<string, string>;
		enableAutoUpdate: string[];
	},
): TemplateGroup {
	const ratioSync = { ...(group.ratioSync ?? {}) };
	for (const ratio of opts.enableAutoUpdate) {
		ratioSync[ratio] = { autoUpdate: true };
	}
	return {
		...group,
		templatesByRatio: { ...group.templatesByRatio, ...opts.templatesByRatio },
		...(opts.scenes?.length ? { componentScenes: opts.scenes } : {}),
		...(Object.keys(ratioSync).length ? { ratioSync } : {}),
	};
}

export function setGroupRatioAutoUpdate(
	group: TemplateGroup,
	ratioId: string,
	autoUpdate: boolean,
): TemplateGroup {
	const id = ratioId.trim();
	if (!id) return group;
	return {
		...group,
		ratioSync: { ...(group.ratioSync ?? {}), [id]: { autoUpdate } },
	};
}

/** The brand guide's Look as a motion Look, when it names one. */
export function deckLookOf(guide: { look?: string | null } | null | undefined): Look | undefined {
	const look = guide?.look;
	return look && (LOOKS as readonly string[]).includes(look) ? (look as Look) : undefined;
}

export async function buildAdaptedEdit(opts: {
	scenes: ComposeScene[];
	ratio: string;
	name?: string;
	sourceEdit?: Record<string, unknown> | null;
	karaokeCaptions?: boolean;
	narrateSlides?: boolean;
	/**
	 * The deck's Look: media slots and graphics keep their MotionSpec across
	 * sizes and each ratio's zone table resolves the rests; the Look decides
	 * the knobs a scene left open, the same way compose does.
	 */
	deckLook?: Look;
}): Promise<Record<string, unknown>> {
	const zoneRatio = nearestComponentRatio(opts.ratio);
	const atomic = await flattenScenes(opts.scenes, zoneRatio);
	const compiled = compileScenes(atomic, zoneRatio, {
		karaokeCaptions: opts.karaokeCaptions,
		narrateSlides: opts.narrateSlides,
		...(opts.deckLook ? { deckLook: opts.deckLook } : {}),
	});
	let edit = compiledToEdit(
		compiled.scenes,
		zoneRatio,
		opts.name ?? "Adapted template",
	);
	try {
		const size = dimensionsForRatio(opts.ratio, "1080p");
		const output = { ...((edit.output ?? {}) as Record<string, unknown>) };
		edit = {
			...edit,
			output: { ...output, format: output.format ?? "mp4", size },
		};
	} catch {
		/* keep compiled size */
	}
	if (opts.sourceEdit) {
		edit = copyCaptionAndPresenterTracks(opts.sourceEdit, edit);
	}
	return edit;
}

function resolutionForQuality(quality?: string | null): string {
	const q = quality?.trim() ?? "";
	if (!q || q === "auto") return "1080p";
	return q;
}

export function canvasSizeForRatio(
	ratio: string,
	quality?: string | null,
): { width: number; height: number } {
	try {
		return dimensionsForRatio(ratio, resolutionForQuality(quality));
	} catch {
		return { width: 1080, height: 1920 };
	}
}

export function blankEditForRatio(
	ratio: string,
	name: string,
	quality?: string | null,
): Record<string, unknown> {
	const size = canvasSizeForRatio(ratio, quality);
	return {
		timeline: { background: "#000000", tracks: [] },
		output: { format: "mp4", size },
		merge: [],
		_name: name,
	};
}

export function cloneEditToRatio(
	sourceEdit: Record<string, unknown>,
	ratio: string,
	quality?: string | null,
): Record<string, unknown> {
	const size = canvasSizeForRatio(ratio, quality);
	const output = { ...((sourceEdit.output ?? {}) as Record<string, unknown>) };
	return {
		...sourceEdit,
		output: { ...output, format: output.format ?? "mp4", size },
	};
}

/**
 * The existing sibling ids the caller may overwrite, with each one's owner:
 * their own templates, or the pipeline owner's that already belong to this
 * pipeline (an editor collaborator). Built-ins never.
 */
async function writableTargetIds(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: { userId: string; pipelineOwnerId: string | null; pipelineId: string; ids: string[] },
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (opts.ids.length === 0) return out;
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select("id, user_id, is_builtin, pipeline_id")
		.in("id", opts.ids);
	if (error) throw new Error(error.message);
	for (const row of (data ?? []) as TemplateRefRow[]) {
		if (row.is_builtin || !row.user_id) continue;
		if (templateRefAllowed(row, opts)) out.set(row.id, row.user_id);
	}
	return out;
}

export interface AdaptPipelineResult {
	bulk: BulkGenerateConfig;
	group: TemplateGroup;
	templatesByRatio: Record<string, string>;
	adapted: Array<{ ratio: string; templateId: string }>;
	scenes: ComposeScene[];
	confidence: "high" | "low";
}

export async function adaptPipelineRatios(opts: {
	userId: string;
	pipelineId: string;
	groupId?: string | null;
	mode?: AdaptMode;
	ratio?: string | null;
	fromRatio?: string | null;
	skipRatio?: string | null;
	/** Persist inferred/updated scenes on the group. */
	updateScenes?: boolean;
	sourceTemplateId?: string | null;
}): Promise<AdaptPipelineResult> {
	const supabase = getServiceSupabase();
	const { data: row, error: loadErr } = await supabase
		.from("pipeline_configs")
		.select("user_id, generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	if (loadErr) throw new Error(loadErr.message);
	const pipelineOwnerId = (row?.user_id as string | null | undefined) ?? null;
	const gen = (row?.generation_settings ?? {}) as Record<string, unknown>;
	const { normalizePipelineAgent } = await import("@/lib/pipeline/agent/settings");
	const agent = normalizePipelineAgent(gen.agent);
	const bulk = normalizeBulkGenerate(
		(gen.bulkGenerate ?? {}) as BulkGenerateConfig,
	);
	const group = findGroup(bulk, opts.groupId);
	const mode = opts.mode ?? "fill-missing";
	const empty = (
		scenes: ComposeScene[] = group.componentScenes ?? [],
		confidence: "high" | "low" = scenes.length ? "high" : "low",
	): AdaptPipelineResult => ({
		bulk,
		group,
		templatesByRatio: {},
		adapted: [],
		scenes,
		confidence,
	});

	if (group.kind === "folder") {
		throw new Error(
			"That id is a folder. Assign templates and merge rows on a video group.",
		);
	}
	if (shouldSkipGroupAdapt(group)) {
		if (mode === "make") {
			throw new Error(
				"Idea groups are not adapted. Assign sizes on the wrap group.",
			);
		}
		return empty();
	}

	const planned = planAdaptTargets(bulk, group, {
		mode,
		ratio: opts.ratio,
		fromRatio: opts.fromRatio,
		skipRatio: opts.skipRatio,
		sourceTemplateId: opts.sourceTemplateId,
	});
	if (mode === "recompose-from") {
		const sourceRatio = opts.fromRatio?.trim() || opts.skipRatio?.trim() || "";
		if (sourceRatio && !ratioAutoUpdate(group, sourceRatio)) {
			return empty();
		}
	}

	const source = firstAssignedSource(
		group,
		opts.fromRatio,
		opts.sourceTemplateId,
	);
	let sourceEdit: Record<string, unknown> | null = null;
	if (source) {
		const { data: tpl } = await supabase
			.from("shotstack_templates")
			.select("id, name, edit, user_id, is_builtin")
			.eq("id", source.templateId)
			.maybeSingle();
		// The id can come from the request: copy only a template the caller can open.
		if (tpl && !(await userCanSeeTemplate(supabase, opts.userId, tpl, source.templateId))) {
			throw new Error("Template not found");
		}
		sourceEdit = (tpl?.edit ?? null) as Record<string, unknown> | null;
	}
	// Ids to rebuild come from the pipeline's settings: only templates the
	// caller may write (never a built-in). Another sibling is left as it is.
	const writable = await writableTargetIds(supabase, {
		userId: opts.userId,
		pipelineOwnerId,
		pipelineId: opts.pipelineId,
		ids: planned.map((target) => target.existingId).filter(Boolean),
	});
	const targets = planned.filter((target) => {
		if (!target.existingId || writable.has(target.existingId)) return true;
		console.warn(`[adapt-ratio] skipped ${target.existingId}: not writable by ${opts.userId}`);
		return false;
	});

	let scenes = coerceComponentScenes(group.componentScenes) ?? [];
	let confidence: "high" | "low" = scenes.length ? "high" : "low";
	if (scenes.length === 0 && sourceEdit) {
		const inferred = inferScenesFromEdit(sourceEdit);
		scenes = inferred.scenes;
		confidence = inferred.confidence;
	}
	if (mode === "recompose-from" && sourceEdit && opts.updateScenes !== false) {
		const inferred = inferScenesFromEdit(sourceEdit);
		if (inferred.confidence === "high" && inferred.scenes.length) {
			scenes = inferred.scenes;
			confidence = "high";
		}
	}
	if (targets.length === 0) {
		if (mode === "make") {
			const ratio = opts.ratio?.trim() ?? "";
			const existing = ratio
				? (group.templatesByRatio[ratio] ?? "").trim()
				: "";
			if (existing) {
				throw new Error("That size already has a template.");
			}
			throw new Error("Could not create a template for that size.");
		}
		return empty(scenes, confidence);
	}

	const enableAutoUpdate: string[] = [];
	const templatesByRatio: Record<string, string> = {};
	const persistScenes =
		confidence === "high" || (group.componentScenes?.length ?? 0) > 0;
	if (confidence === "low" && !group.componentScenes?.length) {
		// One-shot fill only; do not opt the new size into later overwrites.
	}

	const quality = bulk.reframe?.outputQuality;
	// The pipeline's Look rides along, so an adapted size animates like the
	// one it came from (compose reads the same guide).
	let deckLook: Look | undefined;
	if (scenes.length > 0) {
		try {
			const { loadEffectiveBrandGuide } = await import("@/lib/source/project-kit-db");
			deckLook = deckLookOf(await loadEffectiveBrandGuide(supabase, opts.pipelineId));
		} catch {
			deckLook = undefined;
		}
	}
	for (const target of targets) {
		const name = `${group.name || "Group"} (${target.ratio})`;
		let edit: Record<string, unknown>;
		if (scenes.length > 0) {
			edit = await buildAdaptedEdit({
				scenes,
				ratio: target.ratio,
				name,
				sourceEdit,
				karaokeCaptions: agent.karaokeCaptions === true,
				narrateSlides: agent.narrateSlides === true,
				...(deckLook ? { deckLook } : {}),
			});
		} else if (sourceEdit) {
			edit = cloneEditToRatio(sourceEdit, target.ratio, quality);
		} else {
			edit = blankEditForRatio(target.ratio, name, quality);
		}
		const now = new Date().toISOString();
		if (target.existingId) {
			const owner = writable.get(target.existingId) as string;
			const { data: updated, error } = await supabase
				.from("shotstack_templates")
				.update({
					// The row's saved undo steps go with the rebuilt edit.
					edit: await withRowHistoryKept(supabase, target.existingId, edit),
					pipeline_id: opts.pipelineId,
					template_group_id: group.id,
					updated_at: now,
				})
				.eq("id", target.existingId)
				.eq("user_id", owner)
				.eq("is_builtin", false)
				.select("id");
			if (error) throw new Error(error.message);
			if (!updated?.length) throw new Error("Template not found");
			templatesByRatio[target.ratio] = target.existingId;
		} else {
			const { data, error } = await supabase
				.from("shotstack_templates")
				.insert({
					user_id: opts.userId,
					name,
					edit,
					default_env: "stage",
					is_builtin: false,
					kind: "master",
					pipeline_id: opts.pipelineId,
					template_group_id: group.id,
					updated_at: now,
				})
				.select("id")
				.single();
			if (error || !data) {
				throw new Error(error?.message ?? "Failed to create adapted template");
			}
			templatesByRatio[target.ratio] = data.id as string;
		}
		if (target.enableAutoUpdate && persistScenes && confidence === "high") {
			enableAutoUpdate.push(target.ratio);
		}
	}

	const nextGroup = applyAdaptToGroup(group, {
		scenes: persistScenes ? scenes : undefined,
		templatesByRatio,
		enableAutoUpdate,
	});
	const nextBulk = upsertGroup(bulk, nextGroup);
	const { error: saveErr } = await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (saveErr) throw new Error(saveErr.message);

	return {
		bulk: nextBulk,
		group: nextGroup,
		templatesByRatio,
		adapted: Object.entries(templatesByRatio).map(([ratio, templateId]) => ({
			ratio,
			templateId,
		})),
		scenes,
		confidence,
	};
}
