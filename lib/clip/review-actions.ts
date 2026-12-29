/**
 * review-actions.ts — Shared, context-parameterized helpers for the clip Review
 * card in the editor.
 *
 * All functions are client-side (fetch + dynamic imports of browser-only libs).
 */

import { type PostCopy, writeCopy } from "@/lib/posting/copy";
import { canScheduleFlag } from "@/lib/posting/can-schedule";
import { POST_STILL_LIVE } from "@/lib/posting/held-post";
import type { PublishSettings } from "@/lib/posting/pipeline-settings";
import { planLineFor } from "@/lib/business/client";
import { planPostsLine } from "@/lib/business/plan";
import { brandWithPlan, type PipelineWriting, pipelineWriting } from "@/lib/social/pipeline-writing";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type {
	EditablePost,
	SocialAccount,
	DefaultPublishingProfile,
	RequiredTextRuleLite,
} from "@/app/(workspace)/workspace/media/components/review-card";
import type { ClipWord } from "@/app/(workspace)/workspace/media/components/clip-transcript-editor";
import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";
import type { Said } from "@/lib/pages/plan-items";
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";

/** The subset of a pipeline_queue row the Review card + actions rely on. */
export interface ReviewQueueItem {
	id: string;
	status?: string;
	source_video_url: string;
	source_video_name?: string | null;
	start_sec: number;
	end_sec: number;
	clip_title?: string | null;
	clip_score?: number | null;
	clip_reason?: string | null;
	suggested_platform?: string;
	trimmed_video_url?: string | null;
	template_id?: string | null;
	social_meta?: Record<string, unknown>;
	selected_account_ids?: string[];
	pipeline_id?: string | null;
	/** The last queue_qc_render verdict (lib/pipeline/queue-qc.ts QueueQcRecord), null until one ran. */
	qc?: Record<string, unknown> | null;
	/** What people with the plan's link said of it (lib/pages/plan-answers.ts). */
	plan_answer?: Said;
	created_at?: string;
	updated_at?: string;
	[key: string]: unknown;
}

type PerAccountContent = Record<
	string,
	{ content: string; hashtags: string; settings: Record<string, unknown> }
>;

/* ------------------------------------------------------------------ */
/*  Mappers / context                                                  */
/* ------------------------------------------------------------------ */

/** Map a pipeline_queue row to the EditablePost shape the Review card expects. */
export function queueItemToEditablePost(item: ReviewQueueItem): EditablePost {
	const meta = (item.social_meta || {}) as Record<string, unknown>;
	const platforms = (meta.platforms || []) as Array<{
		platform: string;
		title?: string;
		description?: string;
		tags?: string[];
		versions?: Array<{ title?: string; description?: string; tags?: string[]; call_to_action?: string }>;
	}>;
	const firstPlatform = platforms[0];
	const firstVersion = firstPlatform?.versions?.[0];
	return {
		id: item.id,
		title:
			firstPlatform?.title ||
			firstVersion?.title ||
			item.clip_title ||
			`Clip ${item.start_sec.toFixed(0)}s - ${item.end_sec.toFixed(0)}s`,
		content: firstPlatform?.description || firstVersion?.description || item.clip_reason || "",
		mediaUrl: item.trimmed_video_url || item.source_video_url || "",
		hashtags:
			(firstPlatform?.tags || firstVersion?.tags)
				?.map((t) => `#${t.replace(/^#/, "")}`)
				.join(" ") || "",
		_queueItem: item as Record<string, unknown>,
	};
}

/**
 * Build the MediaEditorContext used by the regenerate/export helpers.
 */
export function buildEditorContext(): MediaEditorContext {
	return {
		templatesApiBase: "/api/editor/shotstack-templates",
		templatesApiQuery: "",
		browserRenderUrl: "/api/editor/shotstack/browser-render",
		browserRenderFields: {},
		editorUrlPrefix: `/app/media/editor`,
		backUrl: `/app/media`,
		imageUploadUrl: "/api/editor/shotstack-templates/upload-image",
		videoUploadUrl: "/api/editor/shotstack-templates/upload-video",
		presignedUploadUrl: "/api/editor/shotstack/presigned-upload",
		confirmUploadUrl: "/api/editor/shotstack/confirm-upload",
		resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
	};
}

/* ------------------------------------------------------------------ */
/*  Queue mutations                                                    */
/* ------------------------------------------------------------------ */

/** What a change to a queue row came to; `error` is the server's own sentence, or empty when it gave none. */
type QueueChange = { ok: true } | { ok: false; error: string };

async function patchQueue(id: string, updates: Record<string, unknown>): Promise<QueueChange> {
	const res = await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ id, ...updates }),
	});
	if (res.ok) return { ok: true };
	const body = (await res.json().catch(() => null)) as { error?: string } | null;
	return { ok: false, error: body?.error ?? "" };
}

/** Approve a clip: persist selected accounts + per-account content, set status. */
export async function approvePost(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	perAccountContent?: PerAccountContent;
	/** The text in layers. Stored instead of perAccountContent when given. */
	copy?: PostCopy;
}): Promise<QueueChange> {
	const updates: Record<string, unknown> = {
		status: "approved",
		selected_account_ids: opts.accountIds,
	};
	if (opts.copy) {
		updates.social_meta = writeCopy(opts.item.social_meta as Record<string, unknown> | undefined, opts.copy);
	} else if (opts.perAccountContent) {
		const meta = { ...(opts.item.social_meta || {}) } as Record<string, unknown>;
		meta.per_account = opts.perAccountContent;
		updates.social_meta = meta;
	}
	return patchQueue(opts.item.id, updates);
}

/**
 * Save the text and the chosen accounts without approving: the post stays in
 * To review. Resolves with the stored social_meta, or null when the save failed.
 */
export async function saveReviewText(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	copy: PostCopy;
}): Promise<Record<string, unknown> | null> {
	const social_meta = writeCopy(opts.item.social_meta as Record<string, unknown> | undefined, opts.copy);
	const res = await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ id: opts.item.id, social_meta, selected_account_ids: opts.accountIds }),
	});
	if (!res.ok) return null;
	const body = (await res.json().catch(() => null)) as { item?: { social_meta?: Record<string, unknown> } } | null;
	return body?.item?.social_meta ?? social_meta;
}

/**
 * Post later: approve with the chosen accounts and copy, then pin the post to
 * `at` (the same two writes as Schedule in the Publish column). The queue route
 * syncs the time to the posting service. Resolves with the server's message on failure.
 */
export async function postLaterPost(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	perAccountContent?: PerAccountContent;
	copy?: PostCopy;
	at: Date;
}): Promise<{ ok: true } | { ok: false; error: string }> {
	const approved = await approvePost(opts);
	if (!approved.ok) return { ok: false, error: approved.error || "Could not save the accounts and copy." };
	const res = await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			id: opts.item.id,
			status: "scheduled",
			scheduled_for: opts.at.toISOString(),
			queue_position: null,
		}),
	});
	const body = (await res.json().catch(() => null)) as { error?: string; ghlSync?: { ok?: boolean; error?: string } } | null;
	if (!res.ok) return { ok: false, error: body?.error || "Approved, but the time was not set." };
	if (body?.ghlSync?.ok === false) return { ok: false, error: body.ghlSync.error || "The posting service did not accept this time." };
	if (typeof window !== "undefined") window.dispatchEvent(new Event("ae:upcoming-changed"));
	return { ok: true };
}

/**
 * Reject a clip: delete the queue row. `heldBy` is set when the clip was kept because its post could not be taken
 * back from that service ("" when it is not known which), with the number of accounts whose post was;
 * `anyway` deletes it all the same.
 */
export async function rejectPost(id: string, anyway = false): Promise<QueueChange & { heldBy?: string; takenBack?: number }> {
	const res = await fetch(`/api/pipeline-queue?id=${encodeURIComponent(id)}${anyway ? "&anyway=1" : ""}`, {
		method: "DELETE",
		credentials: "include",
	});
	if (res.ok) return { ok: true };
	const body = (await res.json().catch(() => null)) as { error?: string; code?: string; heldBy?: string; takenBack?: number } | null;
	return { ok: false, error: body?.error ?? "", ...(body?.code === POST_STILL_LIVE ? { heldBy: body.heldBy ?? "", takenBack: body.takenBack ?? 0 } : {}) };
}

/**
 * Re-export the video from the saved template (no re-trim). Returns the new
 * video URL and persists it onto the row.
 */
export async function regeneratePost(opts: {
	id: string;
	templateId: string;
}): Promise<string> {
	const context = buildEditorContext();
	const { regenerateClipVideo } = await import("@/lib/clip/regenerate-video");
	const newUrl = await regenerateClipVideo({
		templateId: opts.templateId,
		context,
		onProgress: (p) => {
			console.log(`[Regenerate] ${p.phase}: ${p.message} (${p.progress}%)`);
		},
	});
	await patchQueue(opts.id, { trimmed_video_url: newUrl });
	return newUrl;
}

/**
 * Duplicate a generated clip into a separate, independently-editable copy:
 * clone the template, then insert a fresh "reviewing" row with no clip_key
 * (sidestepping the (user_id, clip_key) unique index) detached from any reframe
 * variant group. Lets the same video be scheduled/posted more than once.
 */
export async function duplicatePost(opts: {
	pipelineId?: string | null;
	item: ReviewQueueItem;
}): Promise<boolean> {
	const { pipelineId, item } = opts;

	let newTemplateId: string | null = item.template_id ?? null;
	if (item.template_id) {
		try {
			const tRes = await fetch(`/api/editor/shotstack-templates/${item.template_id}`, {
				credentials: "include",
			});
			if (tRes.ok) {
				const tData = await tRes.json();
				if (tData.edit) {
					const createRes = await fetch("/api/editor/shotstack-templates", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "include",
						body: JSON.stringify({
							name: `${tData.name || item.clip_title || "Clip"} (copy)`,
							edit: tData.edit,
						}),
					});
					if (createRes.ok) {
						const cData = await createRes.json();
						newTemplateId = cData.id || cData.templateId || newTemplateId;
					}
				}
			}
		} catch (err) {
			console.warn("[Duplicate] Template clone failed; copy will reference the original template:", err);
		}
	}

	const meta = { ...((item.social_meta as Record<string, unknown>) ?? {}) };
	delete meta.clip_group_id;
	delete meta.reframe_ratio;

	try {
		const res = await fetch("/api/pipeline-queue", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				pipelineId: pipelineId ?? null,
				status: "reviewing",
				sourceVideoUrl: item.source_video_url,
				sourceVideoName: item.source_video_name,
				startSec: item.start_sec,
				endSec: item.end_sec,
				clipTitle: `${item.clip_title || "Clip"} (copy)`,
				clipScore: item.clip_score,
				clipReason: item.clip_reason,
				suggestedPlatform: item.suggested_platform,
				trimmedVideoUrl: item.trimmed_video_url,
				templateId: newTemplateId,
				socialMeta: meta,
			}),
		});
		if (!res.ok) {
			console.error("[Duplicate] Failed to create copy:", await res.text());
			return false;
		}
	} catch (err) {
		console.error("[Duplicate] Failed to create copy:", err);
		return false;
	}
	return true;
}

/**
 * Transcript-aware regeneration: re-trim + re-caption the clip from edited
 * word-level transcript, then persist the new video/template/bounds/baseline.
 */
export async function regeneratePostFromTranscript(opts: {
	pipelineId?: string | null;
	item: ReviewQueueItem;
	words: ClipWord[];
	bounds: { start_sec?: number; end_sec?: number };
}): Promise<void> {
	const { pipelineId, item, words, bounds } = opts;
	const context = buildEditorContext();

	// Read generation settings LIVE from the pipeline config (subtitles + reframe).
	let subtitleSettings: SubtitleSettings | undefined;
	let reframeSettings: ReframeSettings | undefined;
	try {
		const cfgRes = await fetch("/api/pipeline-configs", { credentials: "include" });
		if (cfgRes.ok) {
			const { configs } = (await cfgRes.json()) as {
				configs: Array<{ id: string; generation_settings?: Record<string, unknown> }>;
			};
			const cfg = configs.find((c) => c.id === pipelineId) ?? configs[0];
			const gen = cfg?.generation_settings ?? {};
			subtitleSettings = gen.subtitles as SubtitleSettings | undefined;
			reframeSettings = gen.reframe as ReframeSettings | undefined;
		}
	} catch (err) {
		console.warn("[Regenerate] Failed to load live generation settings, using defaults:", err);
	}

	const meta = (item.social_meta ?? {}) as Record<string, unknown>;
	const startSec = bounds.start_sec ?? item.start_sec;
	const endSec = bounds.end_sec ?? item.end_sec;

	const { regenerateClipFromTranscript } = await import("@/lib/clip/regenerate-from-transcript");

	const sourceRef = meta.source_ref as { provider?: string; providerFileId?: string } | undefined;
	const result = await regenerateClipFromTranscript({
		queueItemId: item.id,
		sourceVideoUrl: item.source_video_url,
		sourceVideoName: item.source_video_name ?? undefined,
		clipTitle: item.clip_title ?? undefined,
		words,
		startSec,
		endSec,
		reframeRatio: meta.reframe_ratio as string | undefined,
		subtitleSettings,
		reframeSettings,
		context,
		sourceProvider: sourceRef?.provider,
		sourceFileId: sourceRef?.providerFileId,
		onProgress: (p) => {
			console.log(`[RegenerateTranscript] ${p.phase}: ${p.message} (${p.progress}%)`);
		},
	});

	const mergedMeta = {
		...meta,
		generation_words: result.generationWords,
		gen_start_sec: result.startSec,
		gen_end_sec: result.endSec,
	};
	await patchQueue(item.id, {
		trimmed_video_url: result.trimmedVideoUrl,
		template_id: result.templateId,
		start_sec: result.startSec,
		end_sec: result.endSec,
		social_meta: mergedMeta,
	});
}

/* ------------------------------------------------------------------ */
/*  Data fetchers                                                      */
/* ------------------------------------------------------------------ */

/** Fetch the pipeline owner's connected social accounts, mapped for ReviewCard. */
export async function fetchSocialAccounts(pipelineId?: string | null): Promise<SocialAccount[]> {
	try {
		const url = pipelineId
			? `/api/social-connections?pipelineId=${encodeURIComponent(pipelineId)}`
			: "/api/social-connections";
		const res = await fetch(url, { credentials: "include" });
		if (!res.ok) return [];
		const data = (await res.json()) as {
			connections?: Array<{ id: string; platform: string; display_name: string | null; avatar_url: string | null; can_schedule?: boolean }>;
		};
		return (data.connections ?? []).map((a) => ({
			id: a.id,
			name: a.display_name || `${a.platform} account`,
			platform: a.platform,
			avatarUrl: a.avatar_url ?? undefined,
			canSchedule: canScheduleFlag(a),
		}));
	} catch (err) {
		console.warn("[review-actions] Failed to load social accounts:", err);
		return [];
	}
}

/** What the review card needs from the pipeline a post belongs to. */
export interface ReviewPipelineSettings {
	/** The accounts to pick for a post that has none saved. */
	profiles: DefaultPublishingProfile[];
	/** What its accounts post with unless the post says otherwise. */
	publishSettings: PublishSettings | null;
	/** To warn, without blocking, when someone edits out text that is required. */
	requiredTextRules: RequiredTextRuleLite[];
	/** What Regenerate writes with: the pipeline's tone, brand, call to action and claim strength. */
	writing: PipelineWriting;
}

export const NO_PIPELINE_SETTINGS: ReviewPipelineSettings = { profiles: [], publishSettings: null, requiredTextRules: [], writing: {} };

/** The settings of the post's own pipeline. Never another one's: they decide where and how a post goes out. */
export async function fetchReviewPipelineSettings(pipelineId?: string | null): Promise<ReviewPipelineSettings> {
	if (!pipelineId) return NO_PIPELINE_SETTINGS;
	try {
		const res = await fetch("/api/pipeline-configs", { credentials: "include" });
		if (!res.ok) return NO_PIPELINE_SETTINGS;
		const { configs } = (await res.json()) as {
			configs: Array<{ id: string; generation_settings?: Record<string, unknown> }>;
		};
		const settings = configs.find((c) => c.id === pipelineId)?.generation_settings;
		if (!settings) return NO_PIPELINE_SETTINGS;
		const profiles = settings.defaultPublishingProfiles;
		const rules = (settings.requiredText as { rules?: unknown } | undefined)?.rules;
		const writing = pipelineWriting(settings);
		return {
			profiles: Array.isArray(profiles) ? (profiles as DefaultPublishingProfile[]) : [],
			publishSettings: settings as PublishSettings,
			requiredTextRules: Array.isArray(rules) ? (rules as RequiredTextRuleLite[]) : [],
			writing: { ...writing, brandCopy: await brandWithPlan(writing.brandCopy, settings, (id) => planLineFor(id, planPostsLine)) },
		};
	} catch (err) {
		console.warn("[review-actions] Failed to load the pipeline's settings:", err);
		return NO_PIPELINE_SETTINGS;
	}
}
