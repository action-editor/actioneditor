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
	DefaultPublishingProfile,
	RequiredTextRuleLite,
} from "@/app/(workspace)/workspace/media/components/review-card";
import type { ClipWord } from "@/app/(workspace)/workspace/media/components/clip-transcript-editor";
import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";
import type { Said } from "@/lib/pages/plan-items";
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";
import type { PipelineRole } from "@/lib/pipeline/access";
import { approvedState, type PostedTo, postedTo } from "@/lib/pipeline/approved-list";
import { postsChanged } from "@/lib/pipeline/posts-changed";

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

/**
 * What a change to a queue row came to. `item` is the row as it is now, where the server gave it back.
 * `error` is the server's own sentence, or empty when it gave none; `refused` the posting service's,
 * for a change that was kept here and not taken there.
 */
export type QueueChange =
	| { ok: true; item?: ReviewQueueItem; refused?: string }
	| { ok: false; error: string; item?: ReviewQueueItem };

async function patchQueue(id: string, updates: Record<string, unknown>): Promise<QueueChange> {
	const res = await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ id, ...updates }),
	});
	const body = (await res.json().catch(() => null)) as {
		error?: string;
		item?: ReviewQueueItem;
		ghlSync?: { ok?: boolean; error?: string };
	} | null;
	if (!res.ok) return { ok: false, error: body?.error ?? "" };
	return {
		ok: true,
		...(body?.item ? { item: body.item } : {}),
		...(body?.ghlSync?.ok === false ? { refused: body.ghlSync.error ?? "" } : {}),
	};
}

/** The text a card holds, as it is stored on the row: in layers when given, else per account. */
function writtenMeta(item: ReviewQueueItem, copy?: PostCopy, perAccountContent?: PerAccountContent): Record<string, unknown> | null {
	if (copy) return writeCopy(item.social_meta as Record<string, unknown> | undefined, copy);
	return perAccountContent ? { ...(item.social_meta || {}), per_account: perAccountContent } : null;
}

/**
 * Approve a clip: persist selected accounts + per-account content, set status. It gets the pipeline's
 * next free posting time where it has posting times, unless `hold` says to leave it without one.
 */
export async function approvePost(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	perAccountContent?: PerAccountContent;
	/** The text in layers. Stored instead of perAccountContent when given. */
	copy?: PostCopy;
	hold?: boolean;
}): Promise<QueueChange> {
	const social_meta = writtenMeta(opts.item, opts.copy, opts.perAccountContent);
	const done = await patchQueue(opts.item.id, {
		status: "approved",
		selected_account_ids: opts.accountIds,
		...(social_meta ? { social_meta } : {}),
		...(opts.hold ? { autoSchedule: false, scheduled_for: null } : {}),
	});
	if (done.ok) postsChanged();
	return done;
}

/**
 * Save the text and the chosen accounts and nothing else: a post in To review stays there, and an
 * approved one keeps its time (its posting service gets the new text).
 */
export async function saveReviewText(opts: { item: ReviewQueueItem; accountIds: string[]; copy: PostCopy }): Promise<QueueChange> {
	const social_meta = writeCopy(opts.item.social_meta as Record<string, unknown> | undefined, opts.copy);
	const done = await patchQueue(opts.item.id, { social_meta, selected_account_ids: opts.accountIds });
	if (!done.ok) return done;
	postsChanged();
	return { ...done, item: done.item ?? { ...opts.item, social_meta, selected_account_ids: opts.accountIds } };
}

/** Give an approved post its time. The queue route hands it to the posting service. */
export async function setPostTime(id: string, at: Date): Promise<QueueChange> {
	const done = await patchQueue(id, { status: "scheduled", scheduled_for: at.toISOString(), queue_position: null });
	postsChanged();
	if (!done.ok) return { ok: false, error: done.error || "Approved, but the time was not set." };
	if (done.refused !== undefined) {
		return { ok: false, error: done.refused || "The posting service did not accept this time.", item: done.item };
	}
	return done;
}

/**
 * Post later: approve with the chosen accounts and copy, then pin the post to `at` (the same two
 * writes as Schedule in the Publish column). Resolves with the server's message on failure, and with
 * the row as it was left.
 */
export async function postLaterPost(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	perAccountContent?: PerAccountContent;
	copy?: PostCopy;
	at: Date;
}): Promise<QueueChange> {
	const { at, ...post } = opts;
	const approved = await approvePost({ ...post, hold: true });
	if (!approved.ok) return { ok: false, error: approved.error || "Could not save the accounts and copy." };
	const timed = await setPostTime(opts.item.id, at);
	return timed.item ? timed : { ...timed, item: approved.item };
}

/** What Post now came to: who has the post, who does not and why. */
export interface PostNowOutcome extends PostedTo {
	/** Nothing was sent, in the server's own words ("" when it gave none). */
	refused?: string;
	/** No answer came back, so nobody knows whether it went out. */
	noAnswer?: true;
}

/** Send an approved post to its accounts now. `row` is what is known of its queue row after it. */
export async function sendPostNow(id: string): Promise<{ outcome: PostNowOutcome; row: Partial<ReviewQueueItem> }> {
	const none = { sent: [], failed: [] };
	const body = await fetch("/api/pipeline-queue/post", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ id }),
	})
		.then(async (res) => ({ ok: res.ok, json: (await res.json()) as { status?: string; results?: unknown; error?: string } }))
		// No connection, or the host's own error page: the post may have gone out all the same.
		.catch(() => null);
	postsChanged();
	if (!body) return { outcome: { ...none, noAnswer: true }, row: {} };
	if (!body.ok) return { outcome: { ...none, refused: body.json.error ?? "" }, row: {} };
	const outcome = postedTo(body.json);
	return {
		outcome,
		row: {
			status: body.json.status,
			post_result: { results: body.json.results },
			error: outcome.failed.map((f) => f.error).join("; ") || null,
			updated_at: new Date().toISOString(),
		},
	};
}

/**
 * Post now from the review card: approve what the card shows, without a time, and send it. A post that
 * is approved already and was not changed goes straight out, so when it is refused it keeps its time.
 * `saved`: the row has the text and accounts the card shows.
 */
export async function postNowPost(opts: {
	item: ReviewQueueItem;
	accountIds: string[];
	copy: PostCopy;
	/** The person changed something in the card and did not save it. */
	changed: boolean;
}): Promise<{ outcome: PostNowOutcome; item: ReviewQueueItem; saved: boolean }> {
	const { changed: edited, ...post } = opts;
	let item = opts.item;
	// The card picks an account for a post that has none, or whose account is gone: that is not on the row yet.
	const stored = item.selected_account_ids ?? [];
	const changed = edited || stored.length !== opts.accountIds.length || opts.accountIds.some((id) => !stored.includes(id));
	const ready =
		approvedState(item) === "stuck" || (!changed && (item.status === "scheduled" || (item.status === "approved" && !item.scheduled_for)));
	if (!ready) {
		const approved = await approvePost({ ...post, hold: true });
		if (!approved.ok) return { outcome: { sent: [], failed: [], refused: approved.error }, item, saved: false };
		item = { ...item, ...(approved.item ?? { status: "approved", scheduled_for: null }) };
		// Its scheduled post could not be taken back: sending it again would post it twice.
		if (approved.refused !== undefined) return { outcome: { sent: [], failed: [], refused: approved.refused }, item, saved: true };
	}
	const { outcome, row } = await sendPostNow(item.id);
	return { outcome, item: { ...item, ...row }, saved: !ready || !changed };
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
	if (res.ok) {
		postsChanged();
		return { ok: true };
	}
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

/** An account a post can go to, as the review screens carry it. */
export interface SocialAccount {
	id: string;
	name: string;
	platform: string;
	avatarUrl?: string;
	/** False: its service only posts now (`can_schedule` from /api/social-connections); the schedule controls turn off. */
	canSchedule?: boolean;
	/** Its service can post Instagram trial reels (`trial_reels` from /api/social-connections). */
	trialReels?: boolean;
}

/** Fetch the pipeline owner's connected social accounts, mapped for ReviewCard. */
export async function fetchSocialAccounts(pipelineId?: string | null): Promise<SocialAccount[]> {
	try {
		const url = pipelineId
			? `/api/social-connections?pipelineId=${encodeURIComponent(pipelineId)}`
			: "/api/social-connections";
		const res = await fetch(url, { credentials: "include" });
		if (!res.ok) return [];
		const data = (await res.json()) as {
			connections?: Array<{ id: string; platform: string; display_name: string | null; avatar_url: string | null; can_schedule?: boolean; trial_reels?: boolean }>;
		};
		return (data.connections ?? []).map((a) => ({
			id: a.id,
			name: a.display_name || `${a.platform} account`,
			platform: a.platform,
			avatarUrl: a.avatar_url ?? undefined,
			canSchedule: canScheduleFlag(a),
			trialReels: a.trial_reels === true,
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
	/** What the person may do there: only its owner posts now. The server has the last word. */
	role: PipelineRole;
}

export const NO_PIPELINE_SETTINGS: ReviewPipelineSettings = { profiles: [], publishSettings: null, requiredTextRules: [], writing: {}, role: "owner" };

/** The settings of the post's own pipeline. Never another one's: they decide where and how a post goes out. */
export async function fetchReviewPipelineSettings(pipelineId?: string | null): Promise<ReviewPipelineSettings> {
	if (!pipelineId) return NO_PIPELINE_SETTINGS;
	try {
		const res = await fetch("/api/pipeline-configs", { credentials: "include" });
		if (!res.ok) return NO_PIPELINE_SETTINGS;
		const { configs } = (await res.json()) as {
			configs: Array<{ id: string; generation_settings?: Record<string, unknown>; shared_role?: PipelineRole }>;
		};
		const config = configs.find((c) => c.id === pipelineId);
		const role = config?.shared_role ?? "owner";
		const settings = config?.generation_settings;
		if (!settings) return { ...NO_PIPELINE_SETTINGS, role };
		const profiles = settings.defaultPublishingProfiles;
		const rules = (settings.requiredText as { rules?: unknown } | undefined)?.rules;
		const writing = pipelineWriting(settings);
		return {
			profiles: Array.isArray(profiles) ? (profiles as DefaultPublishingProfile[]) : [],
			publishSettings: settings as PublishSettings,
			requiredTextRules: Array.isArray(rules) ? (rules as RequiredTextRuleLite[]) : [],
			writing: { ...writing, brandCopy: await brandWithPlan(writing.brandCopy, settings, (id) => planLineFor(id, planPostsLine)) },
			role,
		};
	} catch (err) {
		console.warn("[review-actions] Failed to load the pipeline's settings:", err);
		return NO_PIPELINE_SETTINGS;
	}
}
