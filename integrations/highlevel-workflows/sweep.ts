/**
 * The trigger sweep: what changed for accounts with a subscribed workflow,
 * turned into events and fired once per subscription. Server only.
 *
 * It runs on traffic with the job upkeep (lib/fleet/upkeep.ts), never on a
 * schedule of its own. Each source keeps how far it has been read
 * (ghl_workflow_sweeps), so a quiet spell is caught up after it, up to a day.
 * A fire is recorded before it is sent (ghl_workflow_runs, unique per
 * subscription and event), so two servers sweeping at once fire it once.
 * Reading a source twice is harmless for the same reason.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getStorageUsage } from "@/lib/storage/usage";
import { postToHighLevel } from "./fire";
import {
	EVENT_JOB_TOOLS,
	feedItemEvent,
	jobEvent,
	type JobRow,
	matchesFilters,
	type PlanRow,
	planEvents,
	type QueueRow,
	queueRowEvents,
	type RssItemRow,
	storageEvent,
	upcomingEvent,
	type WorkflowEvent,
} from "./logic";
import { type LocationAccounts, loadLocationAccounts, loadSubscriptions, sharedLocationAllowed, type SubscriptionRow } from "./store";

/** How far back a source is read the first time, and at most after a quiet spell. */
const FIRST_LOOKBACK_MS = 10 * 60_000;
const MAX_LOOKBACK_MS = 24 * 60 * 60_000;
/** Re-read this much before the mark: a row written just before it can commit after. */
const OVERLAP_MS = 2 * 60_000;
/** Storage is measured at most this often. */
const STORAGE_EVERY_MS = 30 * 60_000;
const ROWS_PER_SOURCE = 500;
const RETRY_AFTER_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;

type Source = "queue" | "jobs" | "rss" | "plans" | "storage" | "upcoming";

const SOURCE_TRIGGERS: Record<Source, readonly string[]> = {
	queue: ["video_ready_for_review", "video_reviewed", "post_published", "post_failed"],
	upcoming: ["post_upcoming"],
	jobs: ["render_finished", "clip_ideas_ready", "source_transcribed"],
	rss: ["feed_item_new"],
	plans: ["plan_changed"],
	storage: ["storage_threshold"],
};

async function readMark(supabase: SupabaseClient, source: Source, now: number): Promise<number> {
	const { data } = await supabase.from("ghl_workflow_sweeps").select("swept_until").eq("source", source).maybeSingle();
	const at = data ? Date.parse((data as { swept_until: string }).swept_until) : Number.NaN;
	if (!Number.isFinite(at)) return now - FIRST_LOOKBACK_MS;
	return Math.max(at, now - MAX_LOOKBACK_MS);
}

async function writeMark(supabase: SupabaseClient, source: Source, at: number): Promise<void> {
	await supabase
		.from("ghl_workflow_sweeps")
		.upsert({ source, swept_until: new Date(at).toISOString(), updated_at: new Date().toISOString() }, { onConflict: "source" });
}

/** The accounts whose events matter, or "all" when the site's shared location listens. */
function watchedUsers(subs: readonly SubscriptionRow[], locations: Map<string, LocationAccounts>): Set<string> | "all" {
	const users = new Set<string>();
	for (const s of subs) {
		const loc = locations.get(s.location_id);
		if (!loc) continue;
		if (loc.shared) {
			if (sharedLocationAllowed()) return "all";
			continue;
		}
		for (const u of loc.userIds) users.add(u);
	}
	return users;
}

/** Narrow a query to the watched accounts (Supabase's builder types are too deep to name here). */
function forUsers<Q>(q: Q, col: string, users: Set<string> | "all"): Q {
	return users === "all" ? q : (q as unknown as { in: (c: string, v: string[]) => Q }).in(col, [...users]);
}

async function queueEvents(supabase: SupabaseClient, users: Set<string> | "all", since: string): Promise<WorkflowEvent[]> {
	const q = supabase
		.from("pipeline_queue")
		.select(
			"id, user_id, status, pipeline_id, template_id, clip_title, start_sec, end_sec, preview_link, trimmed_video_url, scheduled_for, social_meta, post_result, error, updated_at",
		)
		.gt("updated_at", since)
		.in("status", ["reviewing", "approved", "posted", "failed"])
		.order("updated_at", { ascending: true })
		.limit(ROWS_PER_SOURCE);
	const { data, error } = await forUsers(q, "user_id", users);
	if (error) throw new Error(`pipeline_queue read failed: ${error.message}`);
	const rows = (data ?? []) as QueueRow[];
	const events = rows.flatMap(queueRowEvents);
	// Pipeline names for the review event.
	const pipelineIds = [...new Set(rows.map((r) => r.pipeline_id).filter((x): x is string => !!x))];
	if (pipelineIds.length) {
		const { data: pipes } = await supabase.from("pipeline_configs").select("id, name").in("id", pipelineIds);
		const names = new Map(((pipes ?? []) as Array<{ id: string; name: string }>).map((p) => [p.id, p.name]));
		for (const e of events) {
			if (e.trigger === "video_ready_for_review") e.payload.pipelineName = names.get(String(e.payload.pipelineId)) ?? "";
		}
	}
	await fillAccountNames(supabase, events);
	return events;
}

/** Social account names for post events (post results carry only the connection id). */
async function fillAccountNames(supabase: SupabaseClient, events: WorkflowEvent[]): Promise<void> {
	const ids = [...new Set(events.map((e) => String(e.payload.accountId ?? "")).filter(Boolean))];
	if (ids.length === 0) return;
	const { data } = await supabase.from("user_social_connections").select("id, display_name").in("id", ids);
	const names = new Map(((data ?? []) as Array<{ id: string; display_name: string | null }>).map((c) => [c.id, c.display_name ?? ""]));
	for (const e of events) {
		const id = String(e.payload.accountId ?? "");
		if (id && "accountName" in e.payload) e.payload.accountName = names.get(id) ?? "";
	}
}

async function upcomingEvents(supabase: SupabaseClient, users: Set<string> | "all", now: Date): Promise<WorkflowEvent[]> {
	const until = new Date(now.getTime() + 1441 * 60_000).toISOString();
	const q = supabase
		.from("pipeline_queue")
		.select("id, user_id, status, scheduled_for, clip_title, preview_link, selected_account_ids")
		.eq("status", "scheduled")
		.gt("scheduled_for", now.toISOString())
		.lte("scheduled_for", until)
		.limit(ROWS_PER_SOURCE);
	const { data, error } = await forUsers(q, "user_id", users);
	if (error) throw new Error(`scheduled posts read failed: ${error.message}`);
	const rows = (data ?? []) as Array<
		Pick<QueueRow, "id" | "user_id" | "status" | "scheduled_for" | "clip_title" | "preview_link"> & { selected_account_ids: string[] | null }
	>;
	const accountIds = [...new Set(rows.flatMap((r) => r.selected_account_ids ?? []))];
	const platforms = new Map<string, string>();
	if (accountIds.length) {
		const { data: conns } = await supabase.from("user_social_connections").select("id, platform").in("id", accountIds);
		for (const c of (conns ?? []) as Array<{ id: string; platform: string }>) platforms.set(c.id, c.platform);
	}
	const out: WorkflowEvent[] = [];
	for (const r of rows) {
		const e = upcomingEvent({ ...r, platforms: (r.selected_account_ids ?? []).map((id) => platforms.get(id) ?? "").filter(Boolean) }, now);
		if (e) out.push(e);
	}
	return out;
}

async function jobEvents(supabase: SupabaseClient, users: Set<string> | "all", since: string): Promise<WorkflowEvent[]> {
	// created_at bounds the read on the (user_id, created_at) index; jobs run for hours at most.
	const createdSince = new Date(Date.parse(since) - 2 * MAX_LOOKBACK_MS).toISOString();
	const q = supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, status, args, result, error, finished_at, updated_at")
		.gte("created_at", createdSince)
		.gt("finished_at", since)
		.in("status", ["done", "error"])
		.in("tool", [...EVENT_JOB_TOOLS])
		.order("finished_at", { ascending: true })
		.limit(ROWS_PER_SOURCE);
	const { data, error } = await forUsers(q, "user_id", users);
	if (error) throw new Error(`mcp_jobs read failed: ${error.message}`);
	return ((data ?? []) as JobRow[]).map(jobEvent).filter((e): e is WorkflowEvent => e !== null);
}

async function rssEvents(supabase: SupabaseClient, users: Set<string> | "all", since: string): Promise<WorkflowEvent[]> {
	const fq = supabase.from("pipeline_rss_feeds").select("id, user_id, title, url").limit(ROWS_PER_SOURCE);
	const { data: feeds, error: fe } = await forUsers(fq, "user_id", users);
	if (fe) throw new Error(`rss feeds read failed: ${fe.message}`);
	const byId = new Map(((feeds ?? []) as Array<{ id: string; user_id: string; title: string | null; url: string }>).map((f) => [f.id, f]));
	if (byId.size === 0) return [];
	const { data: items, error } = await supabase
		.from("pipeline_rss_items")
		.select("id, feed_id, title, item_url, published_at, body_text, created_at")
		.in("feed_id", [...byId.keys()])
		.gt("created_at", since)
		// The first read of a feed only records its history; those are not new.
		.not("status", "in", "(skipped_history)")
		.order("created_at", { ascending: true })
		.limit(ROWS_PER_SOURCE);
	if (error) throw new Error(`rss items read failed: ${error.message}`);
	return ((items ?? []) as RssItemRow[]).flatMap((i) => {
		const feed = byId.get(i.feed_id);
		return feed ? [feedItemEvent(i, feed)] : [];
	});
}

async function planEventsSince(supabase: SupabaseClient, users: Set<string> | "all", since: string): Promise<WorkflowEvent[]> {
	const q = supabase
		.from("payment_subscriptions")
		.select("id, user_id, product_id, status, current_period_end, started_at, cancelled_at, reminder_period_end, reminder_days, updated_at")
		.gt("updated_at", since)
		.order("updated_at", { ascending: true })
		.limit(ROWS_PER_SOURCE);
	const { data, error } = await forUsers(q, "user_id", users);
	if (error) throw new Error(`payment_subscriptions read failed: ${error.message}`);
	return ((data ?? []) as PlanRow[]).flatMap(planEvents);
}

async function storageEvents(supabase: SupabaseClient, users: Set<string>, now: Date): Promise<WorkflowEvent[]> {
	const out: WorkflowEvent[] = [];
	for (const userId of [...users].slice(0, 200)) {
		try {
			const usage = await getStorageUsage(userId, supabase);
			const e = storageEvent(userId, usage.usedBytes, usage.maxBytes, now);
			if (e) out.push(e);
		} catch (e) {
			console.warn("[highlevel-workflows] storage read failed:", e instanceof Error ? e.message : e);
		}
	}
	return out;
}

/** Fill the account's email on each event, for HighLevel's Find Contact step. */
async function fillEmails(supabase: SupabaseClient, events: WorkflowEvent[]): Promise<void> {
	const ids = [...new Set(events.map((e) => e.userId))];
	if (ids.length === 0) return;
	const { data } = await supabase.from("users").select("id, email").in("id", ids);
	const emails = new Map(((data ?? []) as Array<{ id: string; email: string | null }>).map((u) => [u.id, u.email ?? ""]));
	for (const e of events) e.payload.accountEmail = emails.get(e.userId) ?? "";
}

/** The subscriptions an event goes to. */
export function subscriptionsFor(
	event: WorkflowEvent,
	subs: readonly SubscriptionRow[],
	locations: Map<string, LocationAccounts>,
): SubscriptionRow[] {
	return subs.filter((s) => {
		if (s.trigger_key !== event.trigger) return false;
		const loc = locations.get(s.location_id);
		if (!loc) return false;
		const listens = loc.shared ? sharedLocationAllowed() : loc.userIds.has(event.userId);
		return listens && matchesFilters(Array.isArray(s.filters) ? s.filters : [], event.payload);
	});
}

/** Record and send one fire. Returns false when it was already made. */
async function fireOnce(
	supabase: SupabaseClient,
	event: WorkflowEvent,
	sub: SubscriptionRow,
	loc: LocationAccounts,
): Promise<boolean> {
	const { data: inserted, error } = await supabase
		.from("ghl_workflow_runs")
		.upsert(
			{
				kind: "trigger",
				key: event.trigger,
				location_id: sub.location_id,
				company_id: sub.company_id,
				user_id: event.userId,
				workflow_id: sub.workflow_id,
				subscription_id: sub.subscription_id,
				dedupe: event.dedupe,
				status: "retry",
				extras: event.payload,
			},
			{ onConflict: "subscription_id,dedupe", ignoreDuplicates: true },
		)
		.select("id");
	if (error) throw new Error(`fire record failed: ${error.message}`);
	const runId = (inserted as Array<{ id: string }> | null)?.[0]?.id;
	if (!runId) return false;
	await sendFire(supabase, runId, sub.target_url, event.payload, loc.locationRowId, 0);
	return true;
}

async function sendFire(
	supabase: SupabaseClient,
	runId: string,
	targetUrl: string,
	payload: Record<string, unknown>,
	locationRowId: string | null,
	attempts: number,
): Promise<void> {
	const outcome = await postToHighLevel(targetUrl, payload, locationRowId);
	const tries = attempts + 1;
	// 404/410: the trigger is gone from the workflow; trying again will not help.
	const gone = outcome.status === 404 || outcome.status === 410;
	const status = outcome.ok ? "done" : gone || tries >= MAX_ATTEMPTS ? "failed" : "retry";
	await supabase
		.from("ghl_workflow_runs")
		.update({ status, attempts: tries, error: outcome.ok ? null : outcome.error, updated_at: new Date().toISOString() })
		.eq("id", runId);
}

/** Send again the fires that failed a moment ago (3 tries in all). */
async function retryFires(supabase: SupabaseClient, subs: readonly SubscriptionRow[], locations: Map<string, LocationAccounts>, now: number) {
	const { data } = await supabase
		.from("ghl_workflow_runs")
		.select("id, subscription_id, location_id, extras, attempts")
		.eq("status", "retry")
		.eq("kind", "trigger")
		.lt("updated_at", new Date(now - RETRY_AFTER_MS).toISOString())
		.gt("created_at", new Date(now - 60 * 60_000).toISOString())
		.limit(50);
	const bySub = new Map(subs.map((s) => [s.subscription_id, s]));
	for (const r of (data ?? []) as Array<{ id: string; subscription_id: string; location_id: string; extras: Record<string, unknown>; attempts: number }>) {
		const sub = bySub.get(r.subscription_id);
		if (!sub) {
			await supabase.from("ghl_workflow_runs").update({ status: "failed", error: "The trigger was removed from the workflow." }).eq("id", r.id);
			continue;
		}
		await sendFire(supabase, r.id, sub.target_url, r.extras ?? {}, locations.get(r.location_id)?.locationRowId ?? null, r.attempts);
	}
}

/** One pass. Returns how many fires it sent. */
export async function sweepWorkflowTriggers(supabase: SupabaseClient, nowDate = new Date()): Promise<number> {
	const subs = await loadSubscriptions(supabase);
	if (subs.length === 0) return 0;
	const now = nowDate.getTime();
	const locations = await loadLocationAccounts(
		supabase,
		subs.map((s) => s.location_id),
		{ people: true },
	);
	const users = watchedUsers(subs, locations);
	if (users !== "all" && users.size === 0) return 0;
	const wanted = new Set(subs.map((s) => s.trigger_key));

	const events: WorkflowEvent[] = [];
	const marks: Array<[Source, number]> = [];
	const read = async (source: Source, fn: (since: string) => Promise<WorkflowEvent[]>) => {
		if (!SOURCE_TRIGGERS[source].some((t) => wanted.has(t))) return;
		const mark = await readMark(supabase, source, now);
		try {
			events.push(...(await fn(new Date(mark - OVERLAP_MS).toISOString())));
			marks.push([source, now]);
		} catch (e) {
			console.warn(`[highlevel-workflows] ${source} sweep failed:`, e instanceof Error ? e.message : e);
		}
	};
	await read("queue", (since) => queueEvents(supabase, users, since));
	await read("jobs", (since) => jobEvents(supabase, users, since));
	await read("rss", (since) => rssEvents(supabase, users, since));
	await read("plans", (since) => planEventsSince(supabase, users, since));
	if (wanted.has("post_upcoming")) {
		try {
			events.push(...(await upcomingEvents(supabase, users, nowDate)));
		} catch (e) {
			console.warn("[highlevel-workflows] upcoming sweep failed:", e instanceof Error ? e.message : e);
		}
	}
	if (wanted.has("storage_threshold") && users !== "all") {
		const mark = await readMark(supabase, "storage", now - STORAGE_EVERY_MS - 1);
		if (now - mark >= STORAGE_EVERY_MS) {
			const storageUsers = new Set<string>();
			for (const s of subs) if (s.trigger_key === "storage_threshold") for (const u of locations.get(s.location_id)?.userIds ?? []) storageUsers.add(u);
			events.push(...(await storageEvents(supabase, storageUsers, nowDate)));
			marks.push(["storage", now]);
		}
	}

	await fillEmails(supabase, events);
	let sent = 0;
	for (const e of events) {
		for (const sub of subscriptionsFor(e, subs, locations)) {
			const loc = locations.get(sub.location_id);
			if (loc && (await fireOnce(supabase, e, sub, loc))) sent += 1;
		}
	}
	await retryFires(supabase, subs, locations, now);
	for (const [source, at] of marks) await writeMark(supabase, source, at);
	return sent;
}

/** Fire one event now, outside the sweep (a rejection: the row is deleted, so no sweep sees it). */
export async function fireEventNow(supabase: SupabaseClient, event: WorkflowEvent): Promise<number> {
	const subs = (await loadSubscriptions(supabase)).filter((s) => s.trigger_key === event.trigger);
	if (subs.length === 0) return 0;
	const locations = await loadLocationAccounts(
		supabase,
		subs.map((s) => s.location_id),
		{ people: true },
	);
	await fillEmails(supabase, [event]);
	let sent = 0;
	for (const sub of subscriptionsFor(event, subs, locations)) {
		const loc = locations.get(sub.location_id);
		if (loc && (await fireOnce(supabase, event, sub, loc))) sent += 1;
	}
	return sent;
}
