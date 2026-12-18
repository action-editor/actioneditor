/**
 * Finding out what became of posts a publisher took but had not finished: a
 * background upload, a scheduled job whose time has passed, a request that
 * got no answer. Only publishers that report status are asked (Upload-Post);
 * HighLevel reports nothing, so its posts are read as posted once their time
 * passes. Nothing is ever sent again from here.
 *
 * Server only. Run when a person opens their post history
 * (app/api/posting/history), for their posts only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { postingContext } from "./connections";
import { activePublishers } from "./publishers";
import { settleReceipt, toReceipt } from "./receipts";
import type { Publisher } from "./types";

/** Asked about for this long after a post was made or, when scheduled, after its time. */
const LOOK_BACK_MS = 30 * 24 * 3_600_000;
/** A post asked about this recently is not asked about again. */
const ASK_AGAIN_MS = 30_000;

export interface SettleRun {
	asked: number;
	published: number;
	failed: number;
	waiting: number;
}

export async function settleOpenReceipts(
	supabase: SupabaseClient,
	userId: string,
	opts: { limit?: number; publishers?: readonly Publisher[]; now?: number } = {},
): Promise<SettleRun> {
	const run: SettleRun = { asked: 0, published: 0, failed: 0, waiting: 0 };
	const reporting = (opts.publishers ?? activePublishers()).filter((p) => p.reportsStatus && p.status);
	if (reporting.length === 0) return run;
	const now = opts.now ?? Date.now();
	const nowIso = new Date(now).toISOString();
	const since = new Date(now - LOOK_BACK_MS).toISOString();

	const { data, error } = await supabase
		.from("publish_receipts")
		.select(
			"id, user_id, pipeline_queue_id, connection_id, publisher, platform, account_label, source, idempotency_key, mode, scheduled_for, status, external_post_id, external_request_id, external_workspace_id, external_account_id, post_url, payload, error_code, last_error, created_at, updated_at",
		)
		.eq("user_id", userId)
		.in("status", ["accepted", "unknown"])
		.in(
			"publisher",
			reporting.map((p) => p.id),
		)
		.or(`created_at.gt.${since},scheduled_for.gt.${since}`)
		.lt("updated_at", new Date(now - ASK_AGAIN_MS).toISOString())
		.or(`scheduled_for.is.null,scheduled_for.lte.${nowIso}`)
		// Least recently looked at first, so a stuck one does not starve the rest.
		.order("updated_at", { ascending: true })
		.limit(opts.limit ?? 20);
	if (error) throw new Error(error.message);

	const ctx = postingContext(supabase, userId);
	for (const raw of data ?? []) {
		const receipt = toReceipt(raw as Record<string, unknown>);
		const publisher = reporting.find((p) => p.id === receipt.publisher);
		if (!publisher?.status || (!receipt.externalPostId && !receipt.externalRequestId)) continue;
		run.asked++;
		const outcome = await publisher.status(receipt, ctx).catch(() => null);
		if (outcome?.state === "published") {
			await settleReceipt(supabase, receipt.id, outcome);
			run.published++;
		} else if (outcome?.state === "failed") {
			await settleReceipt(supabase, receipt.id, outcome);
			run.failed++;
			if (receipt.pipelineQueueId) {
				// The clip said posted or scheduled; one of its accounts did not make it.
				const label = receipt.accountLabel || receipt.platform || publisher.label;
				await supabase
					.from("pipeline_queue")
					.update({ status: "failed", error: `${label}: ${outcome.message}`.slice(0, 1000), updated_at: nowIso })
					.eq("id", receipt.pipelineQueueId)
					.in("status", ["posted", "scheduled"]);
			}
		} else {
			// Still in flight, or no word: note that it was looked at.
			await supabase.from("publish_receipts").update({ updated_at: nowIso }).eq("id", receipt.id);
			run.waiting++;
		}
	}
	return run;
}
