import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { resolvePipelineQueueActor, PipelineAccessError } from "@/lib/pipeline/access";
import { readPostingSchedule } from "@/lib/posting/schedule";
import { clipHasGoneOut, GONE_OUT_MESSAGE } from "@/lib/posting/receipts";
import { IN_REVIEW_MESSAGE, wasApproved } from "@/lib/pipeline/approval";
import { isQueueItemPaused } from "@/lib/pipeline/queue-pause";
import { waitingOrderToWrite } from "@/lib/pipeline/waiting-order";

/**
 * Pipeline Queue Reorder API
 *
 * POST /api/pipeline-queue/reorder
 *
 * When the user reorders queue items via drag-and-drop, this endpoint:
 * 1. Accepts the new ordered list of item IDs
 * 2. Recomputes scheduled_for times from the posting schedule + new positions
 * 3. Cancels stale GHL posts and re-syncs new times to HighLevel
 *
 * Body: { orderedIds: string[], pipelineId: string, positionsOnly?: boolean }
 *
 * With `positionsOnly` no time is given or moved: only the order of the
 * pipeline's approved posts that have no time yet is saved (the bar's
 * "Waiting for a time" list, lib/pipeline/waiting-order.ts). The first of
 * them takes the next free posting time.
 * (an `experienceId` a stale client still sends is ignored)
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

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

	const requestedIds = body.orderedIds as string[];
	const pipelineId = body.pipelineId as string;

	if (!requestedIds?.length || !pipelineId) {
		return Response.json({ error: "orderedIds and pipelineId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	let effectiveUserId = userId;
	try {
		const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "editor");
		effectiveUserId = actor.effectiveUserId;
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	if (body.positionsOnly === true) {
		const { data: waitingRows, error: waitingErr } = await supabase
			.from("pipeline_queue")
			.select("id")
			.eq("user_id", effectiveUserId)
			.eq("pipeline_id", pipelineId)
			.eq("status", "approved")
			.is("scheduled_for", null)
			.order("queue_position", { ascending: true, nullsFirst: false })
			.order("created_at", { ascending: true });
		if (waitingErr) return Response.json({ error: waitingErr.message }, { status: 500 });
		const order = waitingOrderToWrite(
			requestedIds.filter((id): id is string => typeof id === "string"),
			(waitingRows ?? []).map((r) => r.id as string),
		);
		const stamp = new Date().toISOString();
		for (let i = 0; i < order.length; i++) {
			const { error: posErr } = await supabase
				.from("pipeline_queue")
				.update({ queue_position: i, updated_at: stamp })
				.eq("id", order[i])
				.eq("user_id", effectiveUserId)
				.eq("status", "approved")
				.is("scheduled_for", null);
			if (posErr) return Response.json({ error: posErr.message }, { status: 500 });
		}
		return Response.json({ ok: true, order });
	}

	const heldSet = new Set<string>();
	const results: Array<{ id: string; scheduledFor: string | null; ghlSynced: boolean; error?: string }> = [];
	// A paused post waits until it is resumed (lib/pipeline/queue-pause.ts), one that went out has had its time,
	// and one in review gets none before it is approved.
	const { data: metaRows } = await supabase
		.from("pipeline_queue")
		.select("id, status, scheduled_for, social_meta, trimmed_video_url, selected_account_ids, post_result")
		.in("id", requestedIds);
	for (const row of metaRows ?? []) {
		if (isQueueItemPaused(row)) heldSet.add(row.id as string);
		else if (await clipHasGoneOut(supabase, { ...row, id: row.id as string, user_id: effectiveUserId })) {
			results.push({ id: row.id as string, scheduledFor: null, ghlSynced: false, error: GONE_OUT_MESSAGE });
		} else if (!wasApproved(row)) results.push({ id: row.id as string, scheduledFor: null, ghlSynced: false, error: IN_REVIEW_MESSAGE });
	}
	const orderedIds = requestedIds.filter((id) => !heldSet.has(id) && !results.some((r) => r.id === id));
	if (orderedIds.length === 0) {
		return Response.json({
			ok: results.length === 0,
			results,
			summary: { succeeded: 0, failed: results.length, total: results.length },
			held: heldSet.size,
		});
	}

	// ── 1. The posting schedule (Auto post, else legacy posting_rules) ───────
	const rules = await readPostingSchedule(supabase, effectiveUserId, pipelineId);
	if (!rules) {
		return Response.json(
			{ error: "No posting times set. Add them under Publish → Publish settings → Auto post." },
			{ status: 400 },
		);
	}

	// ── 2. Get already-pinned scheduled items that are NOT in the reorder set ──
	// These are items with manually-set times that shouldn't move
	const { data: existingScheduled } = await supabase
		.from("pipeline_queue")
		.select("id, scheduled_for")
		.eq("user_id", effectiveUserId)
		.eq("pipeline_id", pipelineId)
		.eq("status", "scheduled")
		.not("scheduled_for", "is", null);

	const fixedTimes = (existingScheduled || [])
		.filter((s) => !orderedIds.includes(s.id))
		.map((s) => new Date(s.scheduled_for as string));

	// ── 3. Compute new slot times for the reordered items ────────────────────
	// The same video does not go out twice at one time on one platform.
	const { loadDuplicateTimes, slotsForClips } = await import("@/lib/posting/duplicate-times");
	const duplicateTimes = await loadDuplicateTimes(
		supabase,
		effectiveUserId,
		(metaRows ?? []).filter((r) => orderedIds.includes(r.id as string)),
	);
	const newSlots = slotsForClips(rules, fixedTimes, orderedIds, duplicateTimes);

	const without = newSlots.filter((slot) => !slot).length;
	if (without > 0) {
		console.warn(`[pipeline-queue/reorder] No slot for ${without} of ${orderedIds.length} items`);
	}

	// ── 4. Update each item's scheduled_for + queue_position ─────────────────
	const { cancelAllGhlPostsForItem, syncScheduleToGhl, rescheduleGhlPosts } = await import("@/lib/pipeline/ghl-sync");

	for (let i = 0; i < orderedIds.length; i++) {
		const itemId = orderedIds[i];
		const newTime = newSlots[i]?.toISOString() || null;

		try {
			// Update the item with new position and time
			const { data: updatedItem, error: updateErr } = await supabase
				.from("pipeline_queue")
				.update({
					queue_position: i,
					status: newTime ? "scheduled" : "approved",
					scheduled_for: newTime,
					updated_at: new Date().toISOString(),
				})
				.eq("id", itemId)
				.eq("user_id", effectiveUserId)
				.neq("status", "posted")
				.neq("status", "posting")
				.select()
				.single();

			if (updateErr || !updatedItem) {
				results.push({ id: itemId, scheduledFor: newTime, ghlSynced: false, error: updateErr?.message || "Update failed" });
				continue;
			}

			let ghlSynced = false;
			let scheduledForOut: string | null = newTime;
			let syncError: string | undefined;
			if (newTime && updatedItem.selected_account_ids?.length > 0) {
				// Try to reschedule in-place via PUT (edit post) first
				const rescheduleResult = await rescheduleGhlPosts(itemId, effectiveUserId, newTime);

				if (rescheduleResult.rescheduled > 0 && rescheduleResult.failed === 0) {
					ghlSynced = true;
				} else {
					// Takes the earlier posts back itself: an account whose post stays is left out, the others get theirs.
					const syncResult = await syncScheduleToGhl(updatedItem);
					ghlSynced = !syncResult.error;
					if (syncResult.item) scheduledForOut = syncResult.item.scheduled_for;
					if (syncResult.error) {
						syncError = syncResult.error;
						console.warn(`[pipeline-queue/reorder] GHL sync failed for ${itemId}:`, syncResult.error);
					}
				}
			} else if (!newTime) {
				const preCancel = await cancelAllGhlPostsForItem(itemId, effectiveUserId);
				if (preCancel.failed > 0) {
					syncError = "Could not cancel the existing HighLevel post.";
				}
			}

			results.push({
				id: itemId,
				scheduledFor: scheduledForOut,
				ghlSynced,
				...(syncError ? { error: syncError } : {}),
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Unknown error";
			console.error(`[pipeline-queue/reorder] Failed to reorder item ${itemId}:`, msg);
			results.push({ id: itemId, scheduledFor: newTime, ghlSynced: false, error: msg });
		}
	}

	const succeeded = results.filter((r) => !r.error).length;
	const failed = results.filter((r) => r.error).length;

	console.log(`[pipeline-queue/reorder] Reorder complete: ${succeeded} succeeded, ${failed} failed`);

	return Response.json({
		ok: failed === 0,
		results,
		summary: { succeeded, failed, total: results.length },
	});
}
