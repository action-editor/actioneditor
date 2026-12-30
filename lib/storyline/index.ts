import type { SupabaseClient } from "@supabase/supabase-js";
import { currentSegments } from "../ai-content/chain";
import {
	type SceneLine,
	emptyLine,
	parseSceneLines,
	spokenLines,
} from "../ai-content/storyboard";
import { mayEditPipeline } from "../pipeline/access";
import { clampClipDuration, clipDurationForLine } from "../speech/placement";
import {
	type AccessibleStoryline,
	type StorylineMembership,
	type StorylineRole,
	StorylineAccessError,
	assertStorylineAccess,
	canEditStoryline,
	listAccessibleStorylines,
	resolvePendingStorylineInvites,
} from "./access";
import {
	type StorylineLayout,
	type StorylineSceneDraft,
	mergeAiContentSettings,
	parseClipUrls,
	parseStorylineLayout,
	pinnedStorylineIdFromSettings,
	scenesFromGenerationSegments,
	storylineNameFromPrompt,
} from "./draft";

export type StorylineOutputKind = "joined" | "timeline_export" | "template";

export type StorylineOutputRow = {
	id: string;
	storylineId: string;
	kind: StorylineOutputKind;
	url: string | null;
	templateId: string | null;
	clipId: string | null;
	clipUrls: string[];
	createdFromGenerationId: string | null;
	createdBy: string | null;
	createdAt: string;
};

export type HydratedStorylineScene = StorylineSceneDraft & { id: string };

export type HydratedStoryline = {
	storyline: AccessibleStoryline;
	role: StorylineRole;
	scenes: HydratedStorylineScene[];
	generationId: string | null;
	outputs: StorylineOutputRow[];
	pinnedPipelineIds: string[];
};

function mapOutput(row: Record<string, unknown>): StorylineOutputRow {
	const kindRaw = row.kind;
	const kind: StorylineOutputKind =
		kindRaw === "timeline_export" || kindRaw === "template" ? kindRaw : "joined";
	return {
		id: String(row.id),
		storylineId: String(row.storyline_id),
		kind,
		url: typeof row.url === "string" ? row.url : null,
		templateId: typeof row.template_id === "string" ? row.template_id : null,
		clipId: typeof row.clip_id === "string" ? row.clip_id : null,
		clipUrls: parseClipUrls(row.clip_urls),
		createdFromGenerationId:
			typeof row.created_from_generation_id === "string"
				? row.created_from_generation_id
				: null,
		createdBy: typeof row.created_by === "string" ? row.created_by : null,
		createdAt: String(row.created_at ?? ""),
	};
}

function mapSceneRow(
	row: Record<string, unknown>,
	segment?: Record<string, unknown> | null,
): HydratedStorylineScene {
	const lines = parseSceneLines(row.lines, null);
	return {
		id: String(row.id),
		sortOrder: Number(row.sort_order) || 0,
		motionPrompt: typeof row.motion_prompt === "string" ? row.motion_prompt : "",
		durationSec: clampClipDuration(row.duration_sec as number | null),
		lines: lines.length ? lines : [emptyLine()],
		startFrameUrl:
			typeof row.start_frame_url === "string"
				? row.start_frame_url
				: typeof segment?.start_frame_url === "string"
					? segment.start_frame_url
					: null,
		endFrameUrl:
			typeof row.end_frame_url === "string"
				? row.end_frame_url
				: typeof segment?.end_frame_url === "string"
					? segment.end_frame_url
					: null,
		lastFrameUrl:
			typeof segment?.last_frame_url === "string" ? segment.last_frame_url : null,
		currentSegmentId:
			typeof row.current_segment_id === "string" ? row.current_segment_id : null,
		outputUrl:
			typeof segment?.output_url === "string" ? segment.output_url : null,
		status: typeof segment?.status === "string" ? segment.status : null,
		version: typeof segment?.version === "number" ? segment.version : undefined,
		generationId:
			typeof segment?.generation_id === "string" ? segment.generation_id : null,
		jobId: typeof segment?.job_id === "string" ? segment.job_id : null,
	};
}

async function touchStoryline(supabase: SupabaseClient, storylineId: string) {
	await supabase
		.from("user_storylines")
		.update({ updated_at: new Date().toISOString() })
		.eq("id", storylineId);
}

async function latestGenerationId(
	supabase: SupabaseClient,
	storylineId: string,
): Promise<string | null> {
	const { data } = await supabase
		.from("avatar_generations")
		.select("id")
		.eq("storyline_id", storylineId)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	return typeof data?.id === "string" ? data.id : null;
}

async function loadOutputs(
	supabase: SupabaseClient,
	storylineId: string,
): Promise<StorylineOutputRow[]> {
	const { data, error } = await supabase
		.from("storyline_outputs")
		.select("*")
		.eq("storyline_id", storylineId)
		.order("created_at", { ascending: false });
	if (error) throw new StorylineAccessError(error.message, 500);
	return (data ?? []).map((r) => mapOutput(r as Record<string, unknown>));
}

async function loadPinnedPipelineIds(
	supabase: SupabaseClient,
	storylineId: string,
): Promise<string[]> {
	const { data } = await supabase
		.from("storyline_pipeline_links")
		.select("pipeline_id")
		.eq("storyline_id", storylineId);
	return (data ?? [])
		.map((r) => r.pipeline_id as string)
		.filter((id) => typeof id === "string");
}

async function loadHydratedScenes(
	supabase: SupabaseClient,
	storylineId: string,
): Promise<HydratedStorylineScene[]> {
	const { data: rows, error } = await supabase
		.from("storyline_scenes")
		.select("*")
		.eq("storyline_id", storylineId)
		.order("sort_order", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	const segmentIds = (rows ?? [])
		.map((r) => r.current_segment_id as string | null)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	const segments = new Map<string, Record<string, unknown>>();
	if (segmentIds.length) {
		const { data: segs } = await supabase
			.from("avatar_generation_segments")
			.select("*")
			.in("id", segmentIds);
		for (const s of segs ?? []) {
			segments.set(s.id as string, s as Record<string, unknown>);
		}
	}
	return (rows ?? []).map((r) => {
		const rec = r as Record<string, unknown>;
		const segId =
			typeof rec.current_segment_id === "string" ? rec.current_segment_id : "";
		return mapSceneRow(rec, segId ? segments.get(segId) : null);
	});
}

export async function getHydratedStoryline(
	supabase: SupabaseClient,
	storylineId: string,
	userId: string,
): Promise<HydratedStoryline> {
	const membership = await assertStorylineAccess(
		supabase,
		storylineId,
		userId,
		"user",
	);
	const [scenes, outputs, pinnedPipelineIds, generationId] = await Promise.all([
		loadHydratedScenes(supabase, storylineId),
		loadOutputs(supabase, storylineId),
		loadPinnedPipelineIds(supabase, storylineId),
		latestGenerationId(supabase, storylineId),
	]);
	return {
		storyline: {
			...membership.storyline,
			shared: membership.role !== "owner",
			role: membership.role,
		},
		role: membership.role,
		scenes,
		generationId,
		outputs,
		pinnedPipelineIds,
	};
}

async function insertScenes(
	supabase: SupabaseClient,
	storylineId: string,
	scenes: StorylineSceneDraft[],
): Promise<HydratedStorylineScene[]> {
	if (scenes.length === 0) {
		const { data, error } = await supabase
			.from("storyline_scenes")
			.insert({
				storyline_id: storylineId,
				sort_order: 0,
				motion_prompt: "",
				duration_sec: 5,
				lines: [emptyLine()],
			})
			.select("*")
			.single();
		if (error || !data) {
			throw new StorylineAccessError(error?.message ?? "Failed to create scene", 500);
		}
		return [mapSceneRow(data as Record<string, unknown>)];
	}
	const rows = scenes.map((s, i) => ({
		storyline_id: storylineId,
		sort_order: i,
		motion_prompt: s.motionPrompt || null,
		duration_sec: clampClipDuration(s.durationSec),
		lines: s.lines,
		start_frame_url: s.startFrameUrl ?? null,
		end_frame_url: s.endFrameUrl ?? null,
		current_segment_id: s.currentSegmentId || null,
	}));
	const { data, error } = await supabase
		.from("storyline_scenes")
		.insert(rows)
		.select("*")
		.order("sort_order", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	return (data ?? []).map((r) => mapSceneRow(r as Record<string, unknown>));
}

export async function createStoryline(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		name?: string;
		layout?: StorylineLayout;
		selectedAvatars?: Record<string, string>;
		selectedObjects?: Record<string, string>;
		scenes?: StorylineSceneDraft[];
		pipelineId?: string | null;
		forkedFromStorylineId?: string | null;
	},
): Promise<HydratedStoryline> {
	// Pinning it below changes the pipeline: that is for those who may edit it.
	if (opts.pipelineId && !(await mayEditPipeline(supabase, opts.pipelineId, opts.userId))) {
		throw new StorylineAccessError("Pipeline not found", 404);
	}
	const { data, error } = await supabase
		.from("user_storylines")
		.insert({
			user_id: opts.userId,
			name: opts.name?.trim() || "Untitled storyline",
			layout: parseStorylineLayout(opts.layout),
			selected_avatars: opts.selectedAvatars ?? {},
			selected_objects: opts.selectedObjects ?? {},
			forked_from_storyline_id: opts.forkedFromStorylineId ?? null,
		})
		.select("*")
		.single();
	if (error || !data) {
		throw new StorylineAccessError(error?.message ?? "Failed to create storyline", 500);
	}
	const storylineId = data.id as string;
	await insertScenes(supabase, storylineId, opts.scenes ?? []);
	if (opts.pipelineId) {
		await pinStorylineToPipeline(supabase, {
			userId: opts.userId,
			storylineId,
			pipelineId: opts.pipelineId,
		});
	}
	return getHydratedStoryline(supabase, storylineId, opts.userId);
}

export async function updateStorylineMeta(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		storylineId: string;
		name?: string;
		layout?: StorylineLayout;
		selectedAvatars?: Record<string, string>;
		selectedObjects?: Record<string, string>;
	},
) {
	await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "editor");
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (typeof opts.name === "string") patch.name = opts.name.trim() || "Untitled storyline";
	if (opts.layout) patch.layout = parseStorylineLayout(opts.layout);
	if (opts.selectedAvatars) patch.selected_avatars = opts.selectedAvatars;
	if (opts.selectedObjects) patch.selected_objects = opts.selectedObjects;
	const { error } = await supabase
		.from("user_storylines")
		.update(patch)
		.eq("id", opts.storylineId);
	if (error) throw new StorylineAccessError(error.message, 500);
	return getHydratedStoryline(supabase, opts.storylineId, opts.userId);
}

export async function replaceStorylineScenes(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		storylineId: string;
		scenes: StorylineSceneDraft[];
	},
): Promise<HydratedStoryline> {
	await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "editor");
	const { data: existing, error: listErr } = await supabase
		.from("storyline_scenes")
		.select("id, sort_order")
		.eq("storyline_id", opts.storylineId);
	if (listErr) throw new StorylineAccessError(listErr.message, 500);
	const incomingIds = new Set(
		opts.scenes.map((s) => s.id).filter((id): id is string => Boolean(id)),
	);
	// Refused before anything is deleted: a mistyped id used to update nothing,
	// and every scene not listed was already gone.
	const knownIds = new Set((existing ?? []).map((r) => r.id as string));
	const unknownIds = [...incomingIds].filter((id) => !knownIds.has(id));
	if (unknownIds.length) {
		throw new StorylineAccessError(
			`Scene id not on this storyline: ${unknownIds.join(", ")}. Nothing changed. Use ids from storyline_get, or omit id to insert a new scene.`,
			400,
		);
	}
	const toDelete = (existing ?? []).filter((r) => !incomingIds.has(r.id as string));
	if (toDelete.length) {
		const { error } = await supabase
			.from("storyline_scenes")
			.delete()
			.in(
				"id",
				toDelete.map((r) => r.id as string),
			);
		if (error) throw new StorylineAccessError(error.message, 500);
	}
	const keep = (existing ?? []).filter((r) => incomingIds.has(r.id as string));
	const park = 10_000;
	for (const row of keep) {
		const { error } = await supabase
			.from("storyline_scenes")
			.update({ sort_order: (row.sort_order as number) + park })
			.eq("id", row.id);
		if (error) throw new StorylineAccessError(error.message, 500);
	}
	const now = new Date().toISOString();
	for (let i = 0; i < opts.scenes.length; i++) {
		const s = opts.scenes[i];
		// "" is kept as-is: it is how a cleared slot outranks the take's own
		// still in mapSceneRow instead of being re-inferred as "never set".
		const row = {
			sort_order: i,
			motion_prompt: s.motionPrompt || null,
			duration_sec: clampClipDuration(s.durationSec),
			lines: s.lines,
			start_frame_url: s.startFrameUrl ?? null,
			end_frame_url: s.endFrameUrl ?? null,
			updated_at: now,
		};
		if (s.id) {
			const { error } = await supabase
				.from("storyline_scenes")
				.update(row)
				.eq("id", s.id)
				.eq("storyline_id", opts.storylineId);
			if (error) throw new StorylineAccessError(error.message, 500);
		} else {
			const { error } = await supabase.from("storyline_scenes").insert({
				...row,
				storyline_id: opts.storylineId,
				current_segment_id: s.currentSegmentId || null,
			});
			if (error) throw new StorylineAccessError(error.message, 500);
		}
	}
	await touchStoryline(supabase, opts.storylineId);
	return getHydratedStoryline(supabase, opts.storylineId, opts.userId);
}

export async function deleteStoryline(
	supabase: SupabaseClient,
	opts: { userId: string; storylineId: string },
) {
	await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "owner");
	const { error } = await supabase
		.from("user_storylines")
		.delete()
		.eq("id", opts.storylineId);
	if (error) throw new StorylineAccessError(error.message, 500);
	return { ok: true };
}

export async function forkStoryline(
	supabase: SupabaseClient,
	opts: { userId: string; storylineId: string; pipelineId?: string | null },
): Promise<HydratedStoryline> {
	const source = await getHydratedStoryline(supabase, opts.storylineId, opts.userId);
	const scenes: StorylineSceneDraft[] = source.scenes.map((s) => ({
		sortOrder: s.sortOrder,
		motionPrompt: s.motionPrompt,
		durationSec: s.durationSec,
		lines: s.lines,
		startFrameUrl: s.startFrameUrl,
		endFrameUrl: s.endFrameUrl,
	}));
	return createStoryline(supabase, {
		userId: opts.userId,
		name: `${source.storyline.name} (copy)`,
		layout: source.storyline.layout,
		selectedAvatars: source.storyline.selected_avatars,
		selectedObjects: source.storyline.selected_objects,
		scenes,
		pipelineId: opts.pipelineId,
		forkedFromStorylineId: opts.storylineId,
	});
}

export async function ensureEditableStoryline(
	supabase: SupabaseClient,
	opts: { userId: string; storylineId: string; pipelineId?: string | null },
): Promise<HydratedStoryline> {
	const membership = await assertStorylineAccess(
		supabase,
		opts.storylineId,
		opts.userId,
		"user",
	);
	if (canEditStoryline(membership.role)) {
		return getHydratedStoryline(supabase, opts.storylineId, opts.userId);
	}
	return forkStoryline(supabase, opts);
}

export async function pinStorylineToPipeline(
	supabase: SupabaseClient,
	opts: { userId: string; storylineId: string; pipelineId: string },
) {
	await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "user");
	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	if (!pipeline) throw new StorylineAccessError("Pipeline not found", 404);
	await supabase
		.from("storyline_pipeline_links")
		.delete()
		.eq("pipeline_id", opts.pipelineId);
	const { error } = await supabase.from("storyline_pipeline_links").upsert({
		storyline_id: opts.storylineId,
		pipeline_id: opts.pipelineId,
	});
	if (error) throw new StorylineAccessError(error.message, 500);
	const prev = (pipeline.generation_settings as Record<string, unknown>) ?? {};
	const { error: setErr } = await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: mergeAiContentSettings(prev, {
				storylineId: opts.storylineId,
			}),
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (setErr) throw new StorylineAccessError(setErr.message, 500);
	return { ok: true, storylineId: opts.storylineId, pipelineId: opts.pipelineId };
}

export async function pinnedStorylineIdForPipeline(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<string | null> {
	const { data: link } = await supabase
		.from("storyline_pipeline_links")
		.select("storyline_id")
		.eq("pipeline_id", pipelineId)
		.order("pinned_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (typeof link?.storyline_id === "string") return link.storyline_id;
	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	return pinnedStorylineIdFromSettings(pipeline?.generation_settings);
}

export async function recordStorylineOutput(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		storylineId: string;
		kind?: StorylineOutputKind;
		url?: string | null;
		templateId?: string | null;
		clipId?: string | null;
		clipUrls?: string[];
		generationId?: string | null;
	},
) {
	await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "user");
	const { data, error } = await supabase
		.from("storyline_outputs")
		.insert({
			storyline_id: opts.storylineId,
			kind: opts.kind ?? "joined",
			url: opts.url ?? null,
			template_id: opts.templateId ?? null,
			clip_id: opts.clipId ?? null,
			clip_urls: opts.clipUrls ?? [],
			created_from_generation_id: opts.generationId ?? null,
			created_by: opts.userId,
		})
		.select("*")
		.single();
	if (error || !data) {
		throw new StorylineAccessError(error?.message ?? "Failed to record output", 500);
	}
	await touchStoryline(supabase, opts.storylineId);
	return mapOutput(data as Record<string, unknown>);
}

export async function attachTakeToScene(
	supabase: SupabaseClient,
	opts: { sceneId: string; segmentId: string },
) {
	const { error } = await supabase
		.from("storyline_scenes")
		.update({
			current_segment_id: opts.segmentId,
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.sceneId);
	if (error) {
		console.warn("[storylines] attach take failed", opts.sceneId, error.message);
	}
}

export async function insertScenesAfter(
	supabase: SupabaseClient,
	opts: {
		storylineId: string;
		afterSortOrder: number;
		scenes: StorylineSceneDraft[];
	},
) {
	if (!opts.scenes.length) return;
	const { data: later, error } = await supabase
		.from("storyline_scenes")
		.select("id, sort_order")
		.eq("storyline_id", opts.storylineId)
		.gt("sort_order", opts.afterSortOrder)
		.order("sort_order", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	const park = 10_000;
	for (const row of later ?? []) {
		const { error: parkErr } = await supabase
			.from("storyline_scenes")
			.update({ sort_order: (row.sort_order as number) + park })
			.eq("id", row.id);
		if (parkErr) throw new StorylineAccessError(parkErr.message, 500);
	}
	const { error: insertErr } = await supabase.from("storyline_scenes").insert(
		opts.scenes.map((s, i) => ({
			storyline_id: opts.storylineId,
			sort_order: opts.afterSortOrder + 1 + i,
			motion_prompt: s.motionPrompt || null,
			duration_sec: clampClipDuration(s.durationSec),
			lines: s.lines,
			start_frame_url: s.startFrameUrl ?? null,
			end_frame_url: s.endFrameUrl ?? null,
		})),
	);
	if (insertErr) throw new StorylineAccessError(insertErr.message, 500);
	const parked = later ?? [];
	for (let i = 0; i < parked.length; i++) {
		const { error: restoreErr } = await supabase
			.from("storyline_scenes")
			.update({
				sort_order: opts.afterSortOrder + 1 + opts.scenes.length + i,
			})
			.eq("id", parked[i].id);
		if (restoreErr) throw new StorylineAccessError(restoreErr.message, 500);
	}
	await touchStoryline(supabase, opts.storylineId);
}

/** Persist start/end slots on an existing scene. `""` is a clear; omit a key to leave it. */
export async function writeSceneFrameSlots(
	supabase: SupabaseClient,
	opts: {
		sceneId: string;
		startFrameUrl?: string | null;
		endFrameUrl?: string | null;
	},
) {
	const patch: Record<string, unknown> = {
		updated_at: new Date().toISOString(),
	};
	if (opts.startFrameUrl !== undefined) {
		patch.start_frame_url = opts.startFrameUrl ?? null;
	}
	if (opts.endFrameUrl !== undefined) {
		patch.end_frame_url = opts.endFrameUrl ?? null;
	}
	if (Object.keys(patch).length <= 1) return;
	const { error } = await supabase
		.from("storyline_scenes")
		.update(patch)
		.eq("id", opts.sceneId);
	if (error) throw new StorylineAccessError(error.message, 500);
}

/** First ~5s stays on this scene; leftover words become the next hops. */
export async function writeSceneSpeechAndOverflow(
	supabase: SupabaseClient,
	opts: {
		storylineId: string;
		sceneId: string;
		motionPrompt: string;
		firstLines: SceneLine[];
		firstDurationSec: number;
		overflow: SceneLine[];
	},
) {
	const { data: rows, error } = await supabase
		.from("storyline_scenes")
		.select("id, sort_order, lines, motion_prompt, current_segment_id")
		.eq("storyline_id", opts.storylineId)
		.order("sort_order", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	const current = (rows ?? []).find((r) => r.id === opts.sceneId);
	if (!current) return;
	const now = new Date().toISOString();
	const { error: updateErr } = await supabase
		.from("storyline_scenes")
		.update({
			lines: opts.firstLines.length ? opts.firstLines : [emptyLine()],
			duration_sec: clampClipDuration(opts.firstDurationSec),
			updated_at: now,
		})
		.eq("id", opts.sceneId);
	if (updateErr) throw new StorylineAccessError(updateErr.message, 500);
	if (!opts.overflow.length) {
		await touchStoryline(supabase, opts.storylineId);
		return;
	}
	const later = (rows ?? []).filter(
		(r) => (r.sort_order as number) > (current.sort_order as number),
	);
	let absorbed = 0;
	for (const row of later) {
		if (absorbed >= opts.overflow.length) break;
		const spoken = spokenLines(parseSceneLines(row.lines));
		const line = opts.overflow[absorbed];
		if (spoken[0]?.script.trim() === line.script.trim()) {
			absorbed += 1;
			continue;
		}
		if (spoken.length > 0 || typeof row.current_segment_id === "string") break;
		const { error: fillErr } = await supabase
			.from("storyline_scenes")
			.update({
				lines: [line],
				duration_sec: clipDurationForLine(line.script),
				motion_prompt:
					(typeof row.motion_prompt === "string" && row.motion_prompt.trim()) ||
					opts.motionPrompt,
				updated_at: now,
			})
			.eq("id", row.id);
		if (fillErr) throw new StorylineAccessError(fillErr.message, 500);
		absorbed += 1;
	}
	const remaining = opts.overflow.slice(absorbed);
	if (remaining.length) {
		await insertScenesAfter(supabase, {
			storylineId: opts.storylineId,
			afterSortOrder: (current.sort_order as number) + absorbed,
			scenes: remaining.map((line) => ({
				sortOrder: 0,
				motionPrompt: opts.motionPrompt,
				durationSec: clipDurationForLine(line.script),
				lines: [line],
			})),
		});
		return;
	}
	await touchStoryline(supabase, opts.storylineId);
}

export async function ensureSceneAtSort(
	supabase: SupabaseClient,
	opts: {
		storylineId: string;
		sortOrder: number;
		draft?: Partial<StorylineSceneDraft>;
	},
): Promise<string> {
	const { data: existing } = await supabase
		.from("storyline_scenes")
		.select("id")
		.eq("storyline_id", opts.storylineId)
		.eq("sort_order", opts.sortOrder)
		.maybeSingle();
	if (existing?.id) return existing.id as string;
	const { data, error } = await supabase
		.from("storyline_scenes")
		.insert({
			storyline_id: opts.storylineId,
			sort_order: opts.sortOrder,
			motion_prompt: opts.draft?.motionPrompt ?? null,
			duration_sec: clampClipDuration(opts.draft?.durationSec),
			lines: opts.draft?.lines ?? [emptyLine()],
			start_frame_url: opts.draft?.startFrameUrl ?? null,
			end_frame_url: opts.draft?.endFrameUrl ?? null,
		})
		.select("id")
		.single();
	if (error || !data) {
		throw new StorylineAccessError(error?.message ?? "Failed to create scene", 500);
	}
	return data.id as string;
}

export async function backfillStorylinesFromGenerations(
	supabase: SupabaseClient,
	userId: string,
): Promise<number> {
	const { data: orphan, error } = await supabase
		.from("avatar_generations")
		.select("id, created_at, pipeline_id")
		.eq("user_id", userId)
		.is("storyline_id", null)
		.order("created_at", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	let created = 0;
	for (const gen of orphan ?? []) {
		const { data: segs } = await supabase
			.from("avatar_generation_segments")
			.select("*")
			.eq("generation_id", gen.id)
			.order("sort_order", { ascending: true })
			.order("version", { ascending: true });
		const current = currentSegments(segs ?? []);
		const drafts = scenesFromGenerationSegments(
			current as Array<Record<string, unknown>> as never,
		);
		const firstPrompt = drafts[0]?.motionPrompt;
		const pipelineId = typeof gen.pipeline_id === "string" ? gen.pipeline_id : null;
		const sl = await createStoryline(supabase, {
			userId,
			name: storylineNameFromPrompt(
				firstPrompt,
				typeof gen.created_at === "string" ? gen.created_at : null,
			),
			scenes: drafts.length ? drafts : undefined,
			// A pipeline that is gone, or that they may not edit any more, is left alone.
			pipelineId: pipelineId && (await mayEditPipeline(supabase, pipelineId, userId)) ? pipelineId : null,
		});
		await supabase
			.from("avatar_generations")
			.update({ storyline_id: sl.storyline.id })
			.eq("id", gen.id);
		for (const scene of sl.scenes) {
			const take = drafts.find((d) => d.sortOrder === scene.sortOrder);
			if (!take?.currentSegmentId) continue;
			await supabase
				.from("avatar_generation_segments")
				.update({ storyline_scene_id: scene.id })
				.eq("id", take.currentSegmentId);
			await attachTakeToScene(supabase, {
				sceneId: scene.id,
				segmentId: take.currentSegmentId,
			});
		}
		created += 1;
	}
	return created;
}

export async function listStorylinesForUser(
	supabase: SupabaseClient,
	opts: { userId: string; pipelineId?: string | null },
): Promise<{
	storylines: AccessibleStoryline[];
	pinnedStorylineId: string | null;
}> {
	await resolvePendingStorylineInvites(supabase, opts.userId);
	await backfillStorylinesFromGenerations(supabase, opts.userId);
	const storylines = await listAccessibleStorylines(supabase, opts.userId);
	let pinnedStorylineId: string | null = null;
	if (opts.pipelineId) {
		const pinned = await pinnedStorylineIdForPipeline(supabase, opts.pipelineId);
		if (pinned && storylines.some((s) => s.id === pinned)) {
			pinnedStorylineId = pinned;
		}
	}
	return { storylines, pinnedStorylineId };
}

export async function listUserGenerations(
	supabase: SupabaseClient,
	opts: { userId: string; pipelineId?: string | null; storylineId?: string | null },
) {
	if (opts.storylineId) {
		await assertStorylineAccess(supabase, opts.storylineId, opts.userId, "user");
	}
	let q = supabase
		.from("avatar_generations")
		.select("id, pipeline_id, storyline_id, treat_as, created_at, updated_at")
		.eq("user_id", opts.userId)
		.order("updated_at", { ascending: false });
	if (opts.pipelineId) q = q.eq("pipeline_id", opts.pipelineId);
	if (opts.storylineId) q = q.eq("storyline_id", opts.storylineId);
	const { data, error } = await q;
	if (error) throw new StorylineAccessError(error.message, 500);
	return data ?? [];
}

export function sceneDraftFromGenerate(opts: {
	motionPrompt: string;
	lines?: unknown;
	script?: string;
	durationSec?: number;
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
}): StorylineSceneDraft {
	const lines = parseSceneLines(opts.lines, opts.script);
	const script = lines[0]?.script ?? opts.script;
	return {
		sortOrder: 0,
		motionPrompt: opts.motionPrompt,
		durationSec: clipDurationForLine(script, opts.durationSec),
		lines: lines.length ? lines : [emptyLine()],
		startFrameUrl: opts.startFrameUrl ?? null,
		endFrameUrl: opts.endFrameUrl ?? null,
	};
}

export { canEditStoryline, type StorylineMembership };
