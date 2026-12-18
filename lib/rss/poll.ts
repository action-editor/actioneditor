/**
 * A feed check. Our server never reads a feed: every check, asked for or
 * scheduled, is a job for the owner's own idle tab or desktop app
 * (lib/rss/tab-fetch.ts), which hands the text back to be saved. The
 * scheduled check is `queueDueFeedPolls`. Never uses Clore/Salad.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { WORKER_USER_AGENT } from "@/lib/mcp/editor-session";
import type { ingestFeedDocument } from "./ingest";
import { canScheduledCheck, nextDueAt, scheduleFromFeedRow } from "./schedule";
import { type RssFeedRow, POLL_LEASE_MS, feedMaxBytes } from "./types";

const PRESENCE_WINDOW_MS = 90_000;
/** What waitForJob answers when the wait ran out with the job still the tab's to finish. */
export const JOB_NOT_FINISHED = "local fetch did not finish";

export async function loadFeed(
	supabase: SupabaseClient,
	feedId: string,
): Promise<RssFeedRow | null> {
	const { data, error } = await supabase
		.from("pipeline_rss_feeds")
		.select("*")
		.eq("id", feedId)
		.maybeSingle();
	if (error || !data) return null;
	return data as RssFeedRow;
}

export async function hasIdleOwnerTab(
	supabase: SupabaseClient,
	userId: string,
): Promise<boolean> {
	const since = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
	const { data } = await supabase
		.from("device_sessions")
		.select("id, activity, is_generating, user_agent")
		.eq("user_id", userId)
		.is("disconnected_at", null)
		.gte("last_seen_at", since);
	for (const row of data ?? []) {
		if (row.user_agent === WORKER_USER_AGENT) continue;
		if (row.is_generating) continue;
		if (typeof row.activity === "string" && row.activity.trim()) continue;
		return true;
	}
	return false;
}

export async function enqueueLocalRssPoll(
	supabase: SupabaseClient,
	feed: RssFeedRow,
	opts: { countTowardDaily?: boolean } = {},
): Promise<string | null> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: feed.user_id,
			tool: "rss_poll_feed",
			args: {
				feedId: feed.id,
				url: feed.url,
				etag: feed.etag,
				lastModified: feed.last_modified,
				maxBytes: feedMaxBytes(feed.max_feed_mb),
				countTowardDaily: opts.countTowardDaily === true,
				// The owner's own tab or nothing: no box of ours is shown it.
				__tabOnly: true,
			},
			status: "pending",
		})
		.select("id")
		.single();
	if (error || !data) return null;
	return data.id as string;
}

export async function waitForJob(
	supabase: SupabaseClient,
	jobId: string,
	timeoutMs: number,
): Promise<{
	ok: boolean;
	error?: string;
	result?: Awaited<ReturnType<typeof ingestFeedDocument>>;
}> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const { data } = await supabase
			.from("mcp_jobs")
			.select("status, error, result")
			.eq("id", jobId)
			.maybeSingle();
		if (data?.status === "done") {
			const raw = data.result as
				| { result?: Awaited<ReturnType<typeof ingestFeedDocument>> }
				| Awaited<ReturnType<typeof ingestFeedDocument>>
				| null;
			const result =
				raw && typeof raw === "object" && "result" in raw && raw.result
					? raw.result
					: (raw as Awaited<ReturnType<typeof ingestFeedDocument>> | undefined);
			return { ok: true, result };
		}
		if (data?.status === "error") {
			return { ok: false, error: (data.error as string) ?? "local fetch failed" };
		}
		await new Promise((r) => setTimeout(r, 800));
	}
	return { ok: false, error: JOB_NOT_FINISHED };
}

export async function markPollLease(
	supabase: SupabaseClient,
	feedId: string,
	leased: boolean,
) {
	await supabase
		.from("pipeline_rss_feeds")
		.update({
			polling_at: leased ? new Date().toISOString() : null,
			updated_at: new Date().toISOString(),
		})
		.eq("id", feedId);
}

/**
 * What a person is told when a feed or website was not read. No server of
 * ours reads either, on any plan: their own tab or desktop app does, and for
 * a website their own Hugging Face machine too (lib/website/own-machine.ts).
 */
export function freeFetchError(what: "feed" | "website", tabTried: boolean): string {
	const also = what === "website" ? ", or connect your own Hugging Face machine" : "";
	return tabTried
		? `Your browser tab could not read this ${what}: the site does not allow it. Open Action Editor in the desktop app, which can read any public ${what}${also}.`
		: what === "website"
			? "A website is read by your own open Action Editor tab, the desktop app, or your own Hugging Face machine. Keep one open and try again."
			: "A feed is read by your own open Action Editor tab or the desktop app, when it is idle. Keep one open and check again.";
}

/** The job's own reason when it has one worth showing, else the "use the desktop app" text. */
function tabReadError(reason: string | undefined): string {
	if (!reason || /does not let a browser tab|local fetch failed/i.test(reason)) return freeFetchError("feed", true);
	return reason;
}

/**
 * A check a person asked for (Check now, adding a feed, resuming one) or the
 * pipeline agent's look before it gathers. The feed is queued for the owner's
 * idle tab or desktop app; with `waitForLocalMs` the answer is waited for.
 * `via: "queued"` is a job that is still the tab's to finish.
 */
export async function discoverFeed(
	supabase: SupabaseClient,
	feed: RssFeedRow,
	opts: {
		waitForLocalMs?: number;
		countTowardDaily?: boolean;
		catchUp?: boolean;
	},
): Promise<{
	via: "browser" | "queued";
	result?: Awaited<ReturnType<typeof ingestFeedDocument>>;
	jobId?: string;
	error?: string;
}> {
	const gate = canScheduledCheck(feed, new Date(), { catchUp: opts.catchUp });
	if (!gate.ok) {
		return { via: "browser", error: gate.reason };
	}
	if (!(await hasIdleOwnerTab(supabase, feed.user_id))) {
		return { via: "browser", error: freeFetchError("feed", false) };
	}
	const jobId = await enqueueLocalRssPoll(supabase, feed, {
		countTowardDaily: opts.countTowardDaily,
	});
	if (!jobId) {
		return { via: "browser", error: "The feed check could not be queued. Try again." };
	}
	if (!opts.waitForLocalMs || opts.waitForLocalMs <= 0) {
		return { via: "queued", jobId };
	}
	const waited = await waitForJob(supabase, jobId, opts.waitForLocalMs);
	if (waited.ok) {
		return { via: "browser", jobId, result: waited.result };
	}
	if (waited.error === JOB_NOT_FINISHED) {
		return { via: "queued", jobId };
	}
	const message = tabReadError(waited.error);
	await supabase
		.from("pipeline_rss_feeds")
		.update({
			last_error: message,
			last_fetch_via: "browser",
			updated_at: new Date().toISOString(),
		})
		.eq("id", feed.id);
	return { via: "browser", jobId, error: message };
}

/** Feeds one check-in queues for a person, and how often one process looks for them. */
export const FEEDS_PER_CHECK_IN = 6;
export const FEED_CHECK_IN_EVERY_MS = 5 * 60_000;

export interface QueuedFeedPolls {
	due: number;
	queued: number;
	/** Feeds whose last queued read never came back: given their error and their next time. */
	unread: number;
}

/**
 * The scheduled check, without a schedule and without our server reading
 * anyone's feed: when a person's own page checks in (app/api/presence), their
 * feeds that are due are queued for that page to read (`rss_poll_feed`, a tab
 * job: lib/rss/tab-fetch.ts reads through the desktop app, else a plain
 * fetch). With no page open nothing is checked, and the first check-in after
 * catches up.
 *
 * A feed is taken by moving `polling_at` to now only while it is still free,
 * so two server processes never queue the same feed twice. A feed whose lease
 * ran out was queued and never read (the site refused the browser, or the
 * page closed first): it gets that error and its next time, and is not queued
 * again until then. Our server reads it at no point.
 */
export async function queueDueFeedPolls(
	supabase: SupabaseClient,
	userId: string,
	opts: { now?: Date; limit?: number } = {},
): Promise<QueuedFeedPolls> {
	const now = opts.now ?? new Date();
	const nowIso = now.toISOString();
	const leaseCutoff = new Date(now.getTime() - POLL_LEASE_MS).toISOString();
	const free = `polling_at.is.null,polling_at.lt.${leaseCutoff}`;
	const { data, error } = await supabase
		.from("pipeline_rss_feeds")
		.select("*")
		.eq("user_id", userId)
		.is("paused_at", null)
		.or(`next_due_at.lte.${nowIso},catch_up_requested_at.not.is.null`)
		.or(free)
		.order("next_due_at", { ascending: true, nullsFirst: true })
		.limit(opts.limit ?? FEEDS_PER_CHECK_IN);
	if (error) throw new Error(`pipeline_rss_feeds: ${error.message}`);
	const feeds = (data ?? []) as RssFeedRow[];
	const out: QueuedFeedPolls = { due: feeds.length, queued: 0, unread: 0 };
	for (const feed of feeds) {
		if (feed.polling_at) {
			// Queued before and never read.
			const next = nextDueAt({ ...scheduleFromFeedRow(feed), pausedAt: null }, now);
			await supabase
				.from("pipeline_rss_feeds")
				.update({
					last_error: freeFetchError("feed", true),
					last_fetch_via: "browser",
					polling_at: null,
					catch_up_requested_at: null,
					next_due_at: next?.toISOString() ?? feed.next_due_at,
					updated_at: nowIso,
				})
				.eq("id", feed.id)
				.eq("polling_at", feed.polling_at);
			out.unread++;
			continue;
		}
		const catchUp = !!feed.catch_up_requested_at;
		if (!canScheduledCheck(feed, now, { catchUp }).ok) continue;
		const { data: taken, error: takeError } = await supabase
			.from("pipeline_rss_feeds")
			.update({ polling_at: nowIso, updated_at: nowIso })
			.eq("id", feed.id)
			.is("polling_at", null)
			.select("id");
		if (takeError || !Array.isArray(taken) || taken.length === 0) continue;
		const jobId = await enqueueLocalRssPoll(supabase, feed, { countTowardDaily: !catchUp });
		if (jobId) out.queued++;
		else await markPollLease(supabase, feed.id, false);
	}
	return out;
}

const lastCheckIn = new Map<string, number>();

/** Whether this process should look for the person's due feeds now: at most once per FEED_CHECK_IN_EVERY_MS each. */
export function feedCheckInDue(userId: string, now: number, seen: Map<string, number> = lastCheckIn): boolean {
	const last = seen.get(userId);
	if (last != null && now - last < FEED_CHECK_IN_EVERY_MS) return false;
	// Bounded: a busy process forgets everyone and each looks once more.
	if (seen.size > 5000) seen.clear();
	seen.set(userId, now);
	return true;
}
