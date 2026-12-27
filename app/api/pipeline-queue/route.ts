import { copyIsCurrent, type PostCopy, preferChangedCopy, settleCopy, writeCopy } from "@/lib/posting/copy";
import { applyRulesToCopy } from "@/lib/posting/copy-rules";
import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { scheduleRefusal } from "@/lib/posting/schedule-check";
import { CLAIM_LEASE_MS } from "@/lib/clip/claim";
import { clipHasGoneOut, GONE_OUT_MESSAGE } from "@/lib/posting/receipts";
import { assertPipelineAccess, resolvePipelineQueueActor, getPipelineMembership, PipelineAccessError } from "@/lib/pipeline/access";
import { loadRulesForQueueItem } from "@/lib/clip/copy-context-db";
import { applyRulesToSocialMeta, readdedNote } from "@/lib/posting/required-text-rules";
import { queuePauseOf, resumeTimeOf, withQueuePause, withoutQueuePause } from "@/lib/pipeline/queue-pause";
import { followUpUnattendedRender } from "@/lib/pipeline/agent/finish-render";

/**
 * Pipeline Queue API
 *
 * Manages the clip pipeline queue: analysis → review → schedule → post.
 *
 * GET    /api/pipeline-queue?status=reviewing[&pipelineId=...]
 *        optional sourceFileId=id or comma-separated ids (source_ref.providerFileId)
 *        Rows are the caller's own, or the owner's for a pipeline shared with
 *        them (pipeline_shares). An `experienceId` a stale client sends is ignored.
 * POST   /api/pipeline-queue  (create new queue item)
 *        `followUp: true` on a video a press of Generate made: where After videos approves by
 *        itself, its text and its check start now.
 * PATCH  /api/pipeline-queue  (update status, social_meta, etc.)
 * DELETE /api/pipeline-queue?id=...
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

/**
 * How long a clip claim stays valid without a heartbeat before another device
 * may reclaim it. Generous enough to cover a slow export on a weak machine.
 * Imported from lib/clip/claim so the client pre-check and server agree.
 */

/** Statuses that mean a clip is already done (or actively being posted) — not reclaimable. */
const CLAIM_TERMINAL_STATUSES = new Set([
	"reviewing",
	"approved",
	"scheduled",
	"posting",
	"posted",
]);
/** Statuses that mean a clip is mid-generation (claimed) — reclaimable only once stale. */
const CLAIM_IN_PROGRESS_STATUSES = new Set(["pending", "trimming"]);

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const pipelineId = searchParams.get("pipelineId");
	const status = searchParams.get("status");
	const id = searchParams.get("id");
	const clipKey = searchParams.get("clipKey");
	const templateId = searchParams.get("templateId");
	const sourceFileId = searchParams.get("sourceFileId");
	const parsedLimit = parseInt(searchParams.get("limit") || "50", 10);
	const maxLimit = sourceFileId ? 500 : 200;
	const limit = Math.min(Number.isFinite(parsedLimit) ? parsedLimit : 50, maxLimit);

	const supabase = getServiceSupabase();

	// ── Owner-agnostic template resolution ────────────────────────────────
	// A collaborator opening a shared pipeline's template needs that template's
	// pipeline_id, but the queue row lives under the *owner* (not the caller).
	// Without a pipelineId we can't use the normal owner-scoped path, so look
	// the row up across owners, then authorize each match via pipeline
	// membership so we only return rows the caller may actually access.
	if (templateId && !pipelineId) {
		let lookup = supabase
			.from("pipeline_queue")
			.select("*")
			.eq("template_id", templateId)
			.order("created_at", { ascending: false })
			.limit(10);

		if (status) {
			const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
			if (statuses.length === 1) lookup = lookup.eq("status", statuses[0]);
			else if (statuses.length > 1) lookup = lookup.in("status", statuses);
		}

		const { data: rows, error: lookupErr } = await lookup;
		if (lookupErr) {
			return Response.json({ error: lookupErr.message }, { status: 500 });
		}

		const authorized: NonNullable<typeof rows> = [];
		const membershipCache = new Map<string, boolean>();
		for (const row of rows ?? []) {
			// Own row — always accessible.
			if (row.user_id === userId) {
				authorized.push(row);
				continue;
			}
			// Otherwise require viewer+ membership on the row's pipeline.
			const pid = row.pipeline_id as string | null;
			if (!pid) continue;
			let ok = membershipCache.get(pid);
			if (ok === undefined) {
				const membership = await getPipelineMembership(supabase, pid, userId);
				ok = !!membership;
				membershipCache.set(pid, ok);
			}
			if (ok) authorized.push(row);
		}

		return Response.json({ items: authorized });
	}

	// Share-aware scope: when a specific pipeline is requested, rows live under
	// the pipeline owner — a viewer/editor collaborator reads the owner's queue.
	let effectiveUserId = userId;
	if (pipelineId) {
		try {
			const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "viewer");
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	// Use queue_position ordering for approved items (supports drag-reorder),
	// otherwise use created_at desc as default
	const useQueueOrder = status === "approved" || status?.includes("approved");

	let query = supabase
		.from("pipeline_queue")
		.select("*")
		.eq("user_id", effectiveUserId);

	if (useQueueOrder) {
		query = query
			.order("queue_position", { ascending: true, nullsFirst: false })
			.order("created_at", { ascending: true });
	} else {
		query = query.order("created_at", { ascending: false });
	}

	query = query.limit(limit);

	if (pipelineId) {
		query = query.eq("pipeline_id", pipelineId);
	}

	// Past generations of a source file (clip-ideas "Generated (N)"). Filter
	// by social_meta.source_ref.providerFileId so the recent-row window is
	// this video, not every pipeline the owner has.
	if (sourceFileId) {
		const ids = sourceFileId
			.split(",")
			.map((id) => id.trim())
			.filter((id) => id.length > 0 && !/[,"()]/.test(id))
			.slice(0, 50);
		if (ids.length === 1) {
			query = query.filter(
				"social_meta->source_ref->>providerFileId",
				"eq",
				ids[0],
			);
		} else if (ids.length > 1) {
			query = query.filter(
				"social_meta->source_ref->>providerFileId",
				"in",
				`(${ids.join(",")})`,
			);
		} else {
			return Response.json({ items: [] });
		}
	}

	// Exact clip_key lookup powers the manual "recreate" pre-check: callers pass
	// one or more computed clip_keys (comma-separated, e.g. one per reframe ratio
	// variant) to find any existing row(s) and decide whether to warn (already
	// produced / in-flight on another device).
	if (clipKey) {
		const keys = clipKey.split(",").map((k) => k.trim()).filter(Boolean);
		if (keys.length === 1) {
			query = query.eq("clip_key", keys[0]);
		} else if (keys.length > 1) {
			query = query.in("clip_key", keys);
		}
	}

	// Exact template lookup: resolve the queue row that produced a given editor
	// template, regardless of how old it is (avoids relying on the recent-rows
	// window). Powers the editor's "which pipeline does this template belong to"
	// resolution.
	if (templateId) {
		query = query.eq("template_id", templateId);
	}

	// Exact row lookup by id (e.g. QC frame extraction resolving one clip's
	// produced video URL). Still scoped by the effective owner above.
	if (id) {
		query = query.eq("id", id);
	}

	if (status) {
		// Support comma-separated statuses: "reviewing,approved"
		const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
		if (statuses.length === 1) {
			query = query.eq("status", statuses[0]);
		} else if (statuses.length > 1) {
			query = query.in("status", statuses);
		}
	}

	const { data, error } = await query;
	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ items: data ?? [] });
}

// ─── POST (create) ──────────────────────────────────────────────────────────

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	// A text-only post (Publish → New post) has no media: the column is NOT
	// NULL, so it stores "" and social_meta.post_kind says "text".
	const postKind = (body.socialMeta as Record<string, unknown> | undefined)?.post_kind;
	const sourceVideoUrl = typeof body.sourceVideoUrl === "string" ? body.sourceVideoUrl.trim() : "";

	if (!sourceVideoUrl && postKind !== "text") {
		return Response.json({ error: "sourceVideoUrl required" }, { status: 400 });
	}
	if (sourceVideoUrl && !/^https:\/\//i.test(sourceVideoUrl) && postKind && postKind !== "video") {
		return Response.json({ error: "The image address must start with https://" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Share-aware scope: an editor collaborator generates into the owner's queue.
	const pipelineId = (body.pipelineId as string) || null;
	let effectiveUserId = userId;
	if (pipelineId) {
		try {
			const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "editor");
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	const clipKey = (body.clipKey as string) || null;

	// ── Claim mode: atomically reserve a clip before rendering it ──────────
	// Multiple devices can generate from the same source video; the per-clip
	// unique index (user_id, clip_key) guarantees only one wins each clip.
	if (body.claim === true && clipKey) {
		return handleClaim(supabase, effectiveUserId, clipKey, {
			sourceVideoUrl,
			body,
		});
	}

	const row = {
		user_id: effectiveUserId,
		status: (body.status as string) || "pending",
		source_video_url: sourceVideoUrl,
		source_video_name: (body.sourceVideoName as string) || null,
		start_sec: (body.startSec as number | undefined) ?? 0,
		end_sec: (body.endSec as number | undefined) ?? 0,
		clip_title: (body.clipTitle as string) || null,
		clip_score: (body.clipScore as number) || null,
		clip_reason: (body.clipReason as string) || null,
		suggested_platform: (body.suggestedPlatform as string) || "all",
		trimmed_video_url: (body.trimmedVideoUrl as string) || null,
		template_id: (body.templateId as string) || null,
		social_meta: settleCopy((body.socialMeta || {}) as Record<string, unknown>, (body.clipTitle as string | undefined) ?? null),
		selected_account_ids: (body.selectedAccountIds as string[]) || [],
		scheduled_for: (body.scheduledFor as string) || null,
		pipeline_id: (body.pipelineId as string) || null,
		clip_key: clipKey,
	};

	const { data, error } = await supabase
		.from("pipeline_queue")
		.insert(row)
		.select()
		.single();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	if (body.followUp === true && pipelineId && row.status === "reviewing" && row.trimmed_video_url) {
		await followUpUnattendedRender({ supabase, userId, pipelineId, queueItemId: String(data.id) });
	}

	return Response.json({ item: data }, { status: 201 });
}

/**
 * Atomically claim a clip for generation. Returns `{ claimed: true, item,
 * claimToken }` to exactly one caller per clip; everyone else gets
 * `{ claimed: false, item }` and is expected to skip rendering that clip.
 *
 * Claim states use the existing pipeline_queue.status:
 *   - pending/trimming + fresh claimed_at  → owned by another device (skip)
 *   - pending/trimming + stale claimed_at  → crashed/abandoned (reclaim)
 *   - failed                               → previous attempt failed (reclaim)
 *   - reviewing/approved/scheduled/...     → already produced (skip)
 */
async function handleClaim(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	clipKey: string,
	ctx: {
		sourceVideoUrl: string;
		body: Record<string, unknown>;
	},
): Promise<Response> {
	const { sourceVideoUrl, body } = ctx;
	const claimToken = crypto.randomUUID();
	const nowIso = new Date().toISOString();

	const row = {
		user_id: userId,
		status: "trimming",
		source_video_url: sourceVideoUrl,
		source_video_name: (body.sourceVideoName as string) || null,
		start_sec: body.startSec as number,
		end_sec: body.endSec as number,
		clip_title: (body.clipTitle as string) || null,
		clip_score: (body.clipScore as number) || null,
		clip_reason: (body.clipReason as string) || null,
		suggested_platform: (body.suggestedPlatform as string) || "all",
		social_meta: settleCopy((body.socialMeta || {}) as Record<string, unknown>, (body.clipTitle as string | undefined) ?? null),
		pipeline_id: (body.pipelineId as string) || null,
		clip_key: clipKey,
		claim_token: claimToken,
		claimed_at: nowIso,
		claimed_by: (body.claimedBy as string) || null,
	};

	// Try to insert; on (user_id, clip_key) conflict do nothing.
	const { data: inserted, error: insertErr } = await supabase
		.from("pipeline_queue")
		.upsert(row, { onConflict: "user_id,clip_key", ignoreDuplicates: true })
		.select()
		.maybeSingle();

	if (insertErr) {
		return Response.json({ error: insertErr.message }, { status: 500 });
	}

	if (inserted) {
		// We won the clip outright.
		return Response.json({ claimed: true, item: inserted, claimToken }, { status: 201 });
	}

	// Conflict: a row already exists. Decide whether it's reclaimable.
	const { data: existing, error: selErr } = await supabase
		.from("pipeline_queue")
		.select("id, status, claim_token, claimed_at")
		.eq("user_id", userId)
		.eq("clip_key", clipKey)
		.maybeSingle();

	if (selErr) {
		return Response.json({ error: selErr.message }, { status: 500 });
	}
	if (!existing) {
		// Raced with a delete — tell caller to skip; a retry will re-create.
		return Response.json({ claimed: false }, { status: 200 });
	}

	const status = existing.status as string;
	if (CLAIM_TERMINAL_STATUSES.has(status)) {
		return Response.json({ claimed: false, item: existing }, { status: 200 });
	}

	const claimedAtMs = existing.claimed_at
		? new Date(existing.claimed_at as string).getTime()
		: 0;
	const isStale = Date.now() - claimedAtMs > CLAIM_LEASE_MS;
	const reclaimable = status === "failed" || (CLAIM_IN_PROGRESS_STATUSES.has(status) && isStale);

	if (!reclaimable) {
		// Actively owned by another device with a fresh lease.
		return Response.json({ claimed: false, item: existing }, { status: 200 });
	}

	// Compare-and-set reclaim: only succeeds if the previous claim_token still
	// matches, so two devices reclaiming the same stale clip can't both win.
	let reclaimQuery = supabase
		.from("pipeline_queue")
		.update({
			status: "trimming",
			claim_token: claimToken,
			claimed_at: nowIso,
			claimed_by: (body.claimedBy as string) || null,
			updated_at: nowIso,
		})
		.eq("id", existing.id)
		.eq("user_id", userId);
	reclaimQuery = existing.claim_token
		? reclaimQuery.eq("claim_token", existing.claim_token)
		: reclaimQuery.is("claim_token", null);

	const { data: reclaimed, error: reclaimErr } = await reclaimQuery.select().maybeSingle();

	if (reclaimErr) {
		return Response.json({ error: reclaimErr.message }, { status: 500 });
	}
	if (!reclaimed) {
		// Lost the reclaim race.
		return Response.json({ claimed: false, item: existing }, { status: 200 });
	}

	return Response.json({ claimed: true, item: reclaimed, claimToken }, { status: 200 });
}

// ─── PATCH (update) ──────────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const id = body.id as string;
	if (!id) {
		return Response.json({ error: "id required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Share-aware scope: resolve which user owns this row. For owned rows this is
	// the caller (unchanged behavior). For a shared pipeline, an editor
	// collaborator acts against the owner's row, so every owner-scoped query and
	// GHL sync below uses `effectiveUserId`.
	let effectiveUserId = userId;
	let rowPipelineId: string | null = null;
	{
		const { data: rowMeta } = await supabase
			.from("pipeline_queue")
			.select("user_id, pipeline_id")
			.eq("id", id)
			.maybeSingle();
		if (!rowMeta) {
			return Response.json({ error: "Not found" }, { status: 404 });
		}
		rowPipelineId = (rowMeta.pipeline_id as string | null) ?? null;
		if (rowMeta.user_id !== userId) {
			try {
				const actor = await resolvePipelineQueueActor(
					supabase,
					rowMeta.pipeline_id as string | null,
					userId,
					"editor",
				);
				if (actor.effectiveUserId !== rowMeta.user_id) {
					return Response.json({ error: "Not found" }, { status: 404 });
				}
				effectiveUserId = actor.effectiveUserId;
			} catch (e) {
				if (e instanceof PipelineAccessError) {
					return Response.json({ error: e.message }, { status: e.status });
				}
				throw e;
			}
		}
	}

	// ── Heartbeat: keep a clip claim alive during a long export ────────────
	// Only the device holding the matching claim_token may refresh the lease.
	if (body.heartbeat === true) {
		const claimToken = body.claimToken as string;
		if (!claimToken) {
			return Response.json({ error: "claimToken required for heartbeat" }, { status: 400 });
		}
		const { data: hb, error: hbErr } = await supabase
			.from("pipeline_queue")
			.update({ claimed_at: new Date().toISOString() })
			.eq("id", id)
			.eq("user_id", effectiveUserId)
			.eq("claim_token", claimToken)
			.select("id")
			.maybeSingle();
		if (hbErr) {
			return Response.json({ error: hbErr.message }, { status: 500 });
		}
		// 409 tells the client its claim was taken over — it should stop work.
		if (!hb) {
			return Response.json({ ok: false, claimLost: true }, { status: 409 });
		}
		return Response.json({ ok: true });
	}

	// Optional claim verification: when finalizing a claimed clip, the client
	// passes its claim_token so a stale device can't overwrite a row another
	// device has since reclaimed.
	const claimToken = (body.claimToken as string) || null;

	// Build update object from allowed fields
	const update: Record<string, unknown> = {
		updated_at: new Date().toISOString(),
	};

	const allowedFields = [
		"status", "trimmed_video_url", "template_id", "social_meta",
		"selected_account_ids", "scheduled_for", "post_result", "error",
		"clip_title", "source_video_name", "ghl_post_id", "ghl_scheduled_post_id",
		"pipeline_id", "queue_position",
		// Part B: transcript-based regeneration updates clip boundaries
		"start_sec", "end_sec",
	];

	for (const field of allowedFields) {
		const camelKey = field.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
		if (camelKey in body) {
			update[field] = body[camelKey];
		}
		// Also accept snake_case directly
		if (field in body) {
			update[field] = body[field];
		}
	}

	// Moving the row to another pipeline: the caller must be an editor there,
	// and it must belong to the same owner the row does.
	if ("pipeline_id" in update && update.pipeline_id !== rowPipelineId && update.pipeline_id != null) {
		if (typeof update.pipeline_id !== "string") {
			return Response.json({ error: "Invalid pipeline_id" }, { status: 400 });
		}
		try {
			const target = await assertPipelineAccess(supabase, update.pipeline_id, userId, "editor");
			if (target.ownerId !== effectiveUserId) {
				return Response.json({ error: "Pipeline not found" }, { status: 404 });
			}
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	// Pause / resume from Upcoming (lib/pipeline/queue-pause.ts). `paused: true`
	// takes a post off the calendar and notes when it was due; `paused: false`
	// puts it back at that time (or the `scheduled_for` sent with it). Any other
	// status change ends a pause, and a copy save on a paused post keeps the note.
	const pauseAction: "pause" | "resume" | null =
		body.paused === true ? "pause" : body.paused === false ? "resume" : null;
	const goesOutAgain = () => update.status === "approved" || update.status === "scheduled";
	// A page left open while its clip went out still offers Approve, Change time, Unschedule and Pause.
	const goneOut = async (row: { status?: unknown; scheduled_for?: unknown; selected_account_ids?: unknown } | null) => {
		if (!row) return null;
		const accounts = update.selected_account_ids ?? row.selected_account_ids;
		return (await clipHasGoneOut(supabase, { ...row, selected_account_ids: accounts, id, user_id: effectiveUserId }))
			? Response.json({ error: GONE_OUT_MESSAGE, code: "gone_out" }, { status: 409 })
			: null;
	};
	if (pauseAction || typeof update.status === "string" || update.social_meta) {
		const { data: current } = await supabase
			.from("pipeline_queue")
			.select("status, scheduled_for, social_meta, selected_account_ids")
			.eq("id", id)
			.eq("user_id", effectiveUserId)
			.maybeSingle();
		if (pauseAction === "pause" || (!pauseAction && goesOutAgain())) {
			const refused = await goneOut(current);
			if (refused) return refused;
		}
		const pause = queuePauseOf(current?.social_meta);
		if (pauseAction === "pause") {
			if (!current || (current.status !== "scheduled" && current.status !== "approved")) {
				return Response.json({ error: "Only a post that has not gone out can be paused." }, { status: 409 });
			}
			update.status = "approved";
			update.scheduled_for = null;
			update.social_meta = withQueuePause(
				update.social_meta ?? current.social_meta,
				(current.scheduled_for as string | null) ?? pause?.at ?? null,
			);
		} else if (pauseAction === "resume") {
			if (!current || !pause || current.status !== "approved") {
				return Response.json({ error: "This post is not paused." }, { status: 409 });
			}
			const asked = typeof update.scheduled_for === "string" && update.scheduled_for ? update.scheduled_for : null;
			const at = asked ?? resumeTimeOf(pause);
			if (!at || !Number.isFinite(Date.parse(at))) {
				return Response.json(
					{ error: "Its time passed while it was paused. Pick a time for it.", needsTime: true },
					{ status: 409 },
				);
			}
			update.status = "scheduled";
			update.scheduled_for = new Date(at).toISOString();
			update.social_meta = withoutQueuePause(update.social_meta ?? current.social_meta);
		} else if (pause) {
			if (typeof update.status === "string") {
				update.social_meta = withoutQueuePause(update.social_meta ?? current?.social_meta);
			} else if (update.social_meta && typeof update.social_meta === "object" && !Array.isArray(update.social_meta)) {
				update.social_meta = { ...(update.social_meta as Record<string, unknown>), paused: pause };
			}
		}
	}

	// A new time alone on a scheduled post (an agent tool, an older page) moves it
	// at the publisher too, as Upcoming does by sending the status with the time.
	// Without this the row would show the new time while the post kept the old one.
	if (!pauseAction && update.status === undefined && typeof update.scheduled_for === "string" && update.scheduled_for) {
		const { data: current } = await supabase
			.from("pipeline_queue")
			.select("status, scheduled_for, selected_account_ids")
			.eq("id", id)
			.eq("user_id", effectiveUserId)
			.maybeSingle();
		const refused = await goneOut(current);
		if (refused) return refused;
		if (current?.status === "scheduled") update.status = "scheduled";
	}

	// Log what the frontend actually sent for debugging
	if (update.status === "approved" || update.selected_account_ids) {
		console.log(`[pipeline-queue] PATCH ${id} received:`, {
			bodyStatus: body.status,
			bodyAccountIds: body.selected_account_ids || body.selectedAccountIds,
			updateAccountIds: update.selected_account_ids,
		});
	}

	// Strip known mock IDs from incoming selected_account_ids
	if (Array.isArray(update.selected_account_ids) && update.selected_account_ids.length > 0) {
		const MOCK = new Set(["s1", "s2", "p1", "p2"]);
		const before = (update.selected_account_ids as string[]).length;
		update.selected_account_ids = (update.selected_account_ids as string[]).filter((id) => !MOCK.has(id));
		if ((update.selected_account_ids as string[]).length < before) {
			console.warn(`[pipeline-queue] Stripped ${before - (update.selected_account_ids as string[]).length} mock account IDs from PATCH input`);
		}
	}

	// A later time is refused when an account's publisher only posts now
	// (lib/posting/schedule-check.ts), before anything is written.
	if (update.status !== undefined || update.scheduled_for !== undefined || update.selected_account_ids !== undefined) {
		const { data: current } = await supabase
			.from("pipeline_queue")
			.select("status, scheduled_for, selected_account_ids")
			.eq("id", id)
			.eq("user_id", effectiveUserId)
			.maybeSingle();
		const status = update.status !== undefined ? update.status : current?.status;
		const at = update.scheduled_for !== undefined ? update.scheduled_for : current?.scheduled_for;
		const accounts = Array.isArray(update.selected_account_ids) ? update.selected_account_ids : current?.selected_account_ids;
		if (status === "scheduled" && typeof at === "string" && at && Array.isArray(accounts) && accounts.length > 0) {
			const refusal = await scheduleRefusal(supabase, effectiveUserId, accounts as string[], at);
			if (refusal) return Response.json({ error: refusal, code: "cannot_schedule" }, { status: 409 });
		}
	}

	// A save that changed the layers but sent the old keys back unchanged means
	// the layers; rebuild the old keys from them before
	// the required-text pass and settleCopy below read them.
	if (
		update.social_meta &&
		typeof update.social_meta === "object" &&
		!Array.isArray(update.social_meta) &&
		(update.social_meta as Record<string, unknown>).copy
	) {
		const { data: stored } = await supabase
			.from("pipeline_queue")
			.select("social_meta")
			.eq("id", id)
			.eq("user_id", effectiveUserId)
			.maybeSingle();
		update.social_meta = preferChangedCopy(
			update.social_meta as Record<string, unknown>,
			stored?.social_meta as Record<string, unknown> | null | undefined,
		);
	}

	// A review save never drops the clip's required text: re-apply the clip's
	// rules (once each, in their own field) to the copy being written, and say
	// what was put back. Posting applies them again as the final guarantee.
	let requiredTextNote = "";
	let requiredTextReadded: Array<{ where: string; text: string }> = [];
	if (update.social_meta && typeof update.social_meta === "object" && !Array.isArray(update.social_meta)) {
		const nextMeta = update.social_meta as Record<string, unknown>;
		const carriesCopy = Boolean(nextMeta.copy) || Array.isArray(nextMeta.platforms) || (nextMeta.per_account && typeof nextMeta.per_account === "object") || (nextMeta.account_variants && typeof nextMeta.account_variants === "object");
		if (carriesCopy) {
			try {
				const { data: current } = await supabase
					.from("pipeline_queue")
					.select("id, pipeline_id, source_spans, social_meta")
					.eq("id", id)
					.eq("user_id", effectiveUserId)
					.maybeSingle();
				const rules = current
					? await loadRulesForQueueItem(supabase, {
							...current,
							pipeline_id: (update.pipeline_id as string | undefined) ?? current.pipeline_id,
							social_meta: { ...((current.social_meta as Record<string, unknown>) ?? {}), ...nextMeta },
						})
					: [];
				if (rules.length > 0) {
					const accountIds = [
						...new Set([
							...Object.keys((nextMeta.per_account as Record<string, unknown>) ?? {}),
							...Object.keys((nextMeta.copy as PostCopy | undefined)?.accounts ?? {}),
						]),
					];
					const accountPlatforms: Record<string, string> = {};
					if (accountIds.length > 0) {
						const { data: conns } = await supabase
							.from("user_social_connections")
							.select("id, platform")
							.in("id", accountIds);
						for (const c of conns ?? []) accountPlatforms[c.id as string] = String(c.platform ?? "");
					}
					// A save that carries layered copy: the
					// rules go into each layer and the old keys are mirrored from it.
					const applied = copyIsCurrent(nextMeta)
						? (() => {
								const onCopy = applyRulesToCopy(nextMeta.copy as PostCopy, rules, accountPlatforms);
								return { meta: writeCopy(nextMeta, onCopy.copy), readded: onCopy.readded };
							})()
						: applyRulesToSocialMeta(nextMeta, rules, accountPlatforms);
					update.social_meta = applied.meta;
					requiredTextReadded = applied.readded;
					requiredTextNote = readdedNote(applied.readded);
				}
			} catch (err) {
				console.warn(`[pipeline-queue] required text re-apply skipped for ${id}:`, err);
			}
		}
	}

	// Old-key writes (older clients, AI copy saved from the browser) store the layers they say.
	if (update.social_meta && typeof update.social_meta === "object" && !Array.isArray(update.social_meta)) {
		update.social_meta = settleCopy(update.social_meta as Record<string, unknown>);
	}

	let updateQuery = supabase
		.from("pipeline_queue")
		.update(update)
		.eq("id", id)
		.eq("user_id", effectiveUserId);
	if (claimToken) {
		updateQuery = updateQuery.eq("claim_token", claimToken);
	}
	// It can go out while this request reads the post's rules.
	if (goesOutAgain()) updateQuery = updateQuery.neq("status", "posted").neq("status", "posting");

	const { data, error } = await updateQuery.select().maybeSingle();

	if (error) {
		// uq_pipeline_queue_scheduled_slot: another post of the pipeline has that time.
		if ((error as { code?: string }).code === "23505" && update.status === "scheduled") {
			return Response.json(
				{ error: "Another post already has that time. Pick a different time.", needsTime: true },
				{ status: 409 },
			);
		}
		return Response.json({ error: error.message }, { status: 500 });
	}

	if (!data) {
		// With a claim_token filter, a missing row means the claim was lost.
		if (claimToken) {
			return Response.json({ error: "Claim lost", claimLost: true }, { status: 409 });
		}
		if (goesOutAgain()) {
			const { data: now } = await supabase
				.from("pipeline_queue")
				.select("status, scheduled_for, selected_account_ids")
				.eq("id", id)
				.eq("user_id", effectiveUserId)
				.maybeSingle();
			const refused = await goneOut(now);
			if (refused) return refused;
		}
		return Response.json({ error: "Not found" }, { status: 404 });
	}

	// Strip known mock account IDs (from MOCK_CONNECTED_ACCOUNTS in dev) — targeted cleanup
	const MOCK_IDS = new Set(["s1", "s2", "p1", "p2"]);
	if (Array.isArray(data.selected_account_ids) && data.selected_account_ids.length > 0) {
		const hasMocks = data.selected_account_ids.some((aid: string) => MOCK_IDS.has(aid));
		if (hasMocks) {
			const cleaned = data.selected_account_ids.filter((aid: string) => !MOCK_IDS.has(aid));
			const removed = data.selected_account_ids.filter((aid: string) => MOCK_IDS.has(aid));
			console.warn(`[pipeline-queue] Stripping mock account IDs from ${id}:`, removed);
			data.selected_account_ids = cleaned;
			await supabase
				.from("pipeline_queue")
				.update({ selected_account_ids: cleaned })
				.eq("id", id);
		}
	}

	let ghlSync: { ok: boolean; error?: string; ghlPostId?: string; postedImmediately?: boolean } | undefined;

	// ── Auto-schedule: when status becomes "approved", assign the next posting slot ──
	// If posting rules exist and the item has accounts, automatically upgrade
	// to "scheduled" with the next available time slot. This triggers GHL sync below.
	// A paused post, and one unscheduled from Upcoming (`autoSchedule: false`),
	// wait without a time: neither is handed the next posting time here.
	const holdWithoutTime = pauseAction === "pause" || body.autoSchedule === false;
	if (update.status === "approved" && !holdWithoutTime) {
		const canAutoSchedule = data.selected_account_ids?.length > 0 && data.pipeline_id;
		console.log(`[pipeline-queue] Auto-schedule check for ${id}:`, {
			hasAccounts: data.selected_account_ids?.length ?? 0,
			pipelineId: data.pipeline_id || "(none)",
			canAutoSchedule: !!canAutoSchedule,
		});

		if (canAutoSchedule) {
			try {
				// The pipeline's Auto post times (Publish settings), else the
				// legacy posting_rules rows (lib/posting/schedule.ts).
				const { readPostingSchedule } = await import("@/lib/posting/schedule");
				const rules = await readPostingSchedule(supabase, effectiveUserId, data.pipeline_id);

				console.log(`[pipeline-queue] Posting schedule for ${id}:`, {
					source: rules?.source ?? "(none)",
					timeSlots: rules?.time_slots,
					activeDays: rules?.active_days,
					timezone: rules?.timezone,
				});

				if (rules && rules.time_slots?.length > 0 && rules.active_days?.length > 0) {
					// Get already-scheduled times to avoid double-booking
					const { data: scheduledItems } = await supabase
						.from("pipeline_queue")
						.select("scheduled_for")
						.eq("user_id", effectiveUserId)
						.eq("pipeline_id", data.pipeline_id)
						.eq("status", "scheduled")
						.not("scheduled_for", "is", null);

					const takenTimes = (scheduledItems || [])
						.map((s) => s.scheduled_for)
						.filter(Boolean)
						.map((t) => new Date(t as string));
					// The same video does not go out twice at one time on one platform.
					const { loadDuplicateTimes } = await import("@/lib/posting/duplicate-times");
					const copies = await loadDuplicateTimes(supabase, effectiveUserId, [data]);
					takenTimes.push(...(copies.get(id) ?? []).map((t) => new Date(t)));

					// Compute several candidate slots so we can retry if another
					// device grabs the same slot first (the partial unique index
					// uq_pipeline_queue_scheduled_slot enforces no double-booking).
					const { getNextAvailableSlots } = await import("@/lib/posting/schedule-utils");
					const candidates = getNextAvailableSlots(rules as Parameters<typeof getNextAvailableSlots>[0], takenTimes, 5);

					console.log(`[pipeline-queue] Slot calculation for ${id}:`, {
						takenSlotCount: takenTimes.length,
						foundSlots: candidates.length,
						nextSlot: candidates[0]?.toISOString() || "(none)",
					});

					let scheduledData: typeof data | null = null;
					let scheduleErr: { message: string } | null = null;
					const localTaken = [...takenTimes];

					for (const candidate of candidates) {
						const scheduledFor = candidate.toISOString();
						console.log(`[pipeline-queue] Trying to reserve slot ${scheduledFor} for ${id}`);

						const { data: attempt, error: attemptErr } = await supabase
							.from("pipeline_queue")
							.update({
								status: "scheduled",
								scheduled_for: scheduledFor,
								updated_at: new Date().toISOString(),
							})
							.eq("id", id)
							.eq("user_id", effectiveUserId)
							.select()
							.maybeSingle();

						// 23505 = unique_violation: another device took this slot. Try next.
						if (attemptErr) {
							if ((attemptErr as { code?: string }).code === "23505") {
								console.warn(`[pipeline-queue] Slot ${scheduledFor} taken by another device — trying next`);
								localTaken.push(candidate);
								continue;
							}
							scheduleErr = attemptErr;
							break;
						}
						scheduledData = attempt;
						break;
					}

					if (!scheduledData && !scheduleErr) {
						// Exhausted candidates: recompute once excluding the slots we
						// just lost, in case the rules can produce more.
						const more = getNextAvailableSlots(rules as Parameters<typeof getNextAvailableSlots>[0], localTaken, 1);
						if (more.length > 0) {
							const scheduledFor = more[0].toISOString();
							const { data: attempt, error: attemptErr } = await supabase
								.from("pipeline_queue")
								.update({
									status: "scheduled",
									scheduled_for: scheduledFor,
									updated_at: new Date().toISOString(),
								})
								.eq("id", id)
								.eq("user_id", effectiveUserId)
								.select()
								.maybeSingle();
							if (!attemptErr) scheduledData = attempt;
						}
					}

					if (scheduledData) {
						// Cancel old GHL posts before re-syncing with new time.
						// When moving from scheduled→approved→auto-scheduled, the old
						// GHL posts must be removed so fresh ones are created at the new time.
						// Check both cached IDs and the post history (cached IDs can be null).
						let hadGhlPosts = !!(data.ghl_scheduled_post_id || data.ghl_post_id);
						if (!hadGhlPosts) {
							// The post history says so even when the cached ids are null.
							const { itemHasLivePosts } = await import("@/lib/posting/receipts");
							hadGhlPosts = await itemHasLivePosts(supabase, id, effectiveUserId);
						}
						if (hadGhlPosts) {
							try {
								const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
								const preCancel = await cancelAllGhlPostsForItem(id, effectiveUserId);
								if (preCancel.failed > 0) {
									console.error(`[pipeline-queue] Cancel before auto-reschedule failed for ${id}`);
									ghlSync = {
										ok: false,
										error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
									};
								} else {
									console.log(`[pipeline-queue] Cancelled old GHL posts before auto-reschedule for ${id}`);
								}
							} catch (cancelErr) {
								console.error(`[pipeline-queue] Failed to cancel old GHL posts before auto-reschedule:`, cancelErr);
								ghlSync = {
									ok: false,
									error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
								};
							}
						}
						Object.assign(data, scheduledData);
						update.status = "scheduled"; // So the sync check below fires
					} else if (scheduleErr) {
						console.error(`[pipeline-queue] Auto-schedule DB update failed for ${id}:`, scheduleErr);
					}
				} else {
					console.log(`[pipeline-queue] No valid posting rules found for ${id} — item stays approved`);
				}
			} catch (autoScheduleErr) {
				console.error("[pipeline-queue] Auto-schedule failed (item stays approved):", autoScheduleErr);
				// Don't fail the approve — item stays approved and can be manually scheduled
			}
		}
	}

	// When status becomes "scheduled", sync to GHL's Social Planner
	// Also trigger when accounts are added to an already-scheduled item (UI sends accounts in a separate PATCH)
	const isBecomingScheduled = update.status === "scheduled" && data.scheduled_for && data.selected_account_ids?.length > 0;
	const isAddingAccountsToScheduled = !update.status && data.status === "scheduled" && data.scheduled_for && update.selected_account_ids && data.selected_account_ids?.length > 0;
	// Also trigger when social_meta changes on a scheduled item (content/hashtags/settings update)
	const isUpdatingScheduledContent = !update.status && data.status === "scheduled" && data.scheduled_for && update.social_meta && data.selected_account_ids?.length > 0;
	const shouldSync = isBecomingScheduled || isAddingAccountsToScheduled || isUpdatingScheduledContent;
	// When status moves AWAY from "scheduled", cancel any GHL posts.
	// Check both the cached IDs on pipeline_queue AND the post history
	// (the cached IDs may be null due to a previous response-parsing bug).
	let hasGhlPosts = !!(data.ghl_scheduled_post_id || data.ghl_post_id);
	if (!hasGhlPosts && (shouldSync || (update.status && update.status !== "scheduled"))) {
		// Quick check: does the post history (publish_receipts) hold a post a publisher may still have?
		const { itemHasLivePosts } = await import("@/lib/posting/receipts");
		hasGhlPosts = await itemHasLivePosts(supabase, id, effectiveUserId);
	}
	const shouldCancel = update.status && update.status !== "scheduled" && hasGhlPosts;
	// Reschedule via PUT shortcut: ONLY when just the time changed (no account/content changes)
	// If accounts or content changed, we need a full cancel+recreate to push all changes to GHL
	const isTimeOnlyReschedule = shouldSync && hasGhlPosts && update.status === "scheduled" && !update.selected_account_ids && !update.social_meta;
	// Full content update: cancel existing GHL posts and recreate with new data
	const isContentUpdate = shouldSync && hasGhlPosts && !isTimeOnlyReschedule;

	console.log(`[pipeline-queue] PATCH complete for ${id}:`, {
		updatedStatus: update.status,
		scheduledFor: data.scheduled_for,
		accountIdCount: data.selected_account_ids?.length ?? 0,
		willSyncToGhl: !!shouldSync,
		willCancelGhl: !!shouldCancel,
		isTimeOnlyReschedule: !!isTimeOnlyReschedule,
		isContentUpdate: !!isContentUpdate,
	});

	let ghlCancel: { cancelled: number; failed: number } | undefined;
	let ghlReschedule: { rescheduled: number; failed: number } | undefined;

	// Time-only reschedule: use PUT to edit existing GHL posts in-place (more efficient)
	if (isTimeOnlyReschedule && data.scheduled_for) {
		try {
			const { rescheduleGhlPosts } = await import("@/lib/pipeline/ghl-sync");
			ghlReschedule = await rescheduleGhlPosts(id, effectiveUserId, data.scheduled_for);
			console.log(`[pipeline-queue] Reschedule via PUT:`, ghlReschedule);

			// If all rescheduled successfully, skip the full sync
			if (ghlReschedule.rescheduled > 0 && ghlReschedule.failed === 0) {
				console.log(`[pipeline-queue] ✅ All GHL posts rescheduled via edit`);
				return Response.json({
					item: data,
					ghlReschedule,
					...(requiredTextNote ? { requiredTextNote, requiredTextReadded } : {}),
				});
			}

			// If some failed (e.g., no ghl_post_id from old response parsing), fall back to delete+create
			if (ghlReschedule.failed > 0) {
				console.warn(`[pipeline-queue] Some reschedules failed — falling back to cancel+recreate`);
				const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
				ghlCancel = await cancelAllGhlPostsForItem(id, effectiveUserId);
				if (ghlCancel.failed > 0) {
					ghlSync = {
						ok: false,
						error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
					};
				}
			}
		} catch (rescheduleErr) {
			console.error("[pipeline-queue] Reschedule failed, falling back to cancel+recreate:", rescheduleErr);
			try {
				const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
				ghlCancel = await cancelAllGhlPostsForItem(id, effectiveUserId);
				if (ghlCancel.failed > 0) {
					ghlSync = {
						ok: false,
						error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
					};
				}
			} catch (cancelErr) {
				console.error("[pipeline-queue] Fallback cancel also failed:", cancelErr);
				ghlSync = {
					ok: false,
					error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
				};
			}
		}
	}

	// Content/account update: cancel existing GHL posts, then recreate with new data below
	if (isContentUpdate) {
		try {
			console.log(`[pipeline-queue] Content/account update — cancelling existing GHL posts before recreate`);
			const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
			ghlCancel = await cancelAllGhlPostsForItem(id, effectiveUserId);
			console.log(`[pipeline-queue] Cancelled GHL posts:`, ghlCancel);
			if (ghlCancel.failed > 0) {
				ghlSync = {
					ok: false,
					error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
				};
			}
		} catch (cancelErr) {
			console.error("[pipeline-queue] Cancel for content update failed:", cancelErr);
			ghlSync = {
				ok: false,
				error: "Could not cancel the existing HighLevel post, so a replacement was not created.",
			};
		}
	}

	if (!ghlSync && shouldSync && (!isTimeOnlyReschedule || (ghlReschedule && (ghlReschedule.failed > 0 || ghlReschedule.rescheduled === 0)))) {
		try {
			const { syncScheduleToGhl } = await import("@/lib/pipeline/ghl-sync");
			const syncResult = await syncScheduleToGhl(data);
			if (syncResult.item) {
				data.status = syncResult.item.status;
				data.scheduled_for = syncResult.item.scheduled_for;
				data.error = syncResult.item.error;
			}
			if (syncResult.error) {
				console.warn(`[pipeline-queue] GHL sync warning: ${syncResult.error}`);
				ghlSync = { ok: false, error: syncResult.error, postedImmediately: syncResult.postedImmediately };
			} else {
				console.log(`[pipeline-queue] ✅ GHL sync succeeded:`, syncResult);
				ghlSync = { ok: true, ghlPostId: syncResult.ghlPostId, postedImmediately: syncResult.postedImmediately };
			}
		} catch (syncErr) {
			const errMsg = syncErr instanceof Error ? syncErr.message : "Unknown GHL sync error";
			console.error("[pipeline-queue] GHL sync failed:", errMsg);
			ghlSync = { ok: false, error: errMsg };
		}
	}

	if (shouldCancel) {
		try {
			const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
			ghlCancel = await cancelAllGhlPostsForItem(id, effectiveUserId);
			console.log(`[pipeline-queue] GHL cancel result:`, ghlCancel);
		} catch (cancelErr) {
			console.error("[pipeline-queue] GHL cancel failed:", cancelErr);
			if (holdWithoutTime) ghlCancel = { cancelled: 0, failed: 1 };
		}
		// A pause or unschedule that could not take the post off HighLevel's
		// calendar must say so: HighLevel would still publish it at its time.
		if (holdWithoutTime && ghlCancel && ghlCancel.failed > 0 && !ghlSync) {
			ghlSync = {
				ok: false,
				error: "Could not cancel the post in HighLevel, so it may still go out at its time. Try again, or remove it in HighLevel's Social Planner.",
			};
		}
	}

	return Response.json({
		item: data,
		...(ghlSync ? { ghlSync } : {}),
		...(ghlCancel ? { ghlCancel } : {}),
		...(requiredTextNote ? { requiredTextNote, requiredTextReadded } : {}),
	});
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

export async function DELETE(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const id = searchParams.get("id");

	if (!id) {
		return Response.json({ error: "id required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Share-aware scope: editors of a shared pipeline may delete the owner's
	// queue items; resolve the effective owner from the target row.
	let effectiveUserId = userId;
	const { data: delMeta } = await supabase
		.from("pipeline_queue")
		.select("user_id, pipeline_id")
		.eq("id", id)
		.maybeSingle();
	if (delMeta && delMeta.user_id !== userId) {
		try {
			const actor = await resolvePipelineQueueActor(
				supabase,
				delMeta.pipeline_id as string | null,
				userId,
				"editor",
			);
			if (actor.effectiveUserId !== delMeta.user_id) {
				return Response.json({ error: "Not found" }, { status: 404 });
			}
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	// Before deleting, check if item has GHL posts that need cancelling
	const { data: item } = await supabase
		.from("pipeline_queue")
		.select("status, ghl_scheduled_post_id, ghl_post_id, clip_title, pipeline_id")
		.eq("id", id)
		.eq("user_id", effectiveUserId)
		.maybeSingle();

	// A HighLevel workflow listening for rejections hears it before the row is gone.
	if (item) {
		await import("@/integrations/highlevel-workflows").then((m) =>
			m.noteQueueItemRemoved(
				supabase,
				{
					id,
					user_id: effectiveUserId,
					status: item.status as string,
					clip_title: (item.clip_title as string | null) ?? null,
					pipeline_id: (item.pipeline_id as string | null) ?? null,
				},
				userId,
			),
		);
	}

	// Before deleting, cancel any GHL posts.
	// Check status OR cached IDs — the cached IDs may be null from old response-parsing bug.
	if (item && (item.ghl_scheduled_post_id || item.ghl_post_id || item.status === "scheduled")) {
		try {
			const { cancelAllGhlPostsForItem } = await import("@/lib/pipeline/ghl-sync");
			const result = await cancelAllGhlPostsForItem(id, effectiveUserId);
			console.log(`[pipeline-queue] Cancelled GHL posts before delete:`, result);
		} catch (err) {
			console.error("[pipeline-queue] Failed to cancel GHL posts before delete:", err);
			// Continue with delete anyway
		}
	}

	const { error } = await supabase
		.from("pipeline_queue")
		.delete()
		.eq("id", id)
		.eq("user_id", effectiveUserId);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}
