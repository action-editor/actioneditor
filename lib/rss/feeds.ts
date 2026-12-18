import type { SupabaseClient } from "@supabase/supabase-js";
import {
	DEFAULT_HISTORY_LIMIT,
	DEFAULT_TIME_SLOT,
	DEFAULT_TIMEZONE,
	MAX_FEEDS_PER_PIPELINE,
	MAX_FEEDS_PER_USER,
	MAX_HISTORY_LIMIT,
	parseFeedMaxMb,
	type RssCadence,
	type RssFeedRow,
} from "./types";
import { nextDueAt, validateRssSchedule } from "./schedule";
import { unselectRssFeedFromKits } from "./kit";

export class RssFeedError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "RssFeedError";
		this.status = status;
	}
}

export function parseHistoryLimit(raw: unknown, fallback = DEFAULT_HISTORY_LIMIT): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.min(MAX_HISTORY_LIMIT, Math.floor(n)));
}

export async function assertFeedCaps(
	supabase: SupabaseClient,
	opts: { pipelineId: string; userId: string },
) {
	const [{ count: pipelineCount }, { count: userCount }] = await Promise.all([
		supabase
			.from("pipeline_rss_feeds")
			.select("id", { count: "exact", head: true })
			.eq("pipeline_id", opts.pipelineId),
		supabase
			.from("pipeline_rss_feeds")
			.select("id", { count: "exact", head: true })
			.eq("user_id", opts.userId),
	]);
	if ((pipelineCount ?? 0) >= MAX_FEEDS_PER_PIPELINE) {
		throw new RssFeedError(
			`This pipeline already has ${MAX_FEEDS_PER_PIPELINE} RSS feeds`,
			400,
		);
	}
	if ((userCount ?? 0) >= MAX_FEEDS_PER_USER) {
		throw new RssFeedError(
			`You already have ${MAX_FEEDS_PER_USER} RSS feeds`,
			400,
		);
	}
}

export function scheduleFieldsFromBody(body: Record<string, unknown>, existing?: RssFeedRow) {
	const cadence = (body.cadence as RssCadence) ?? existing?.cadence ?? "daily";
	const timeSlots = Array.isArray(body.timeSlots)
		? (body.timeSlots as string[])
		: existing?.time_slots ?? [DEFAULT_TIME_SLOT];
	const timezone =
		typeof body.timezone === "string" && body.timezone.trim()
			? body.timezone.trim()
			: existing?.timezone ?? DEFAULT_TIMEZONE;
	const activeDays = Array.isArray(body.activeDays)
		? (body.activeDays as number[])
		: existing?.active_days ?? [];
	const monthDay =
		typeof body.monthDay === "number" ? body.monthDay : existing?.month_day ?? null;
	const anchorAt =
		typeof body.anchorAt === "string" ? body.anchorAt : existing?.anchor_at ?? null;
	return validateRssSchedule({
		cadence,
		timeSlots,
		timezone,
		activeDays,
		monthDay,
		anchorAt,
		pausedAt: existing?.paused_at ?? null,
	});
}

export async function createRssFeed(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		userId: string;
		url: string;
		title?: string | null;
		body: Record<string, unknown>;
	},
): Promise<RssFeedRow> {
	await assertFeedCaps(supabase, {
		pipelineId: opts.pipelineId,
		userId: opts.userId,
	});
	const schedule = scheduleFieldsFromBody(opts.body);
	const now = new Date();
	const row = {
		pipeline_id: opts.pipelineId,
		user_id: opts.userId,
		url: opts.url,
		title: opts.title ?? null,
		timezone: schedule.timezone,
		cadence: schedule.cadence,
		time_slots: schedule.timeSlots,
		active_days: schedule.activeDays,
		month_day: schedule.monthDay,
		anchor_at: schedule.anchorAt,
		history_limit: parseHistoryLimit(opts.body.historyLimit),
		kit_scope: "pipeline",
		// Only when the caller chose one: the column's default covers the rest.
		...(opts.body.maxFeedMb != null ? { max_feed_mb: parseFeedMaxMb(opts.body.maxFeedMb) } : {}),
		next_due_at: now.toISOString(),
		catch_up_requested_at: now.toISOString(),
	};
	const { data, error } = await supabase
		.from("pipeline_rss_feeds")
		.insert(row)
		.select("*")
		.single();
	if (error) {
		if (error.code === "23505") {
			throw new RssFeedError("This feed is already on the pipeline", 409);
		}
		throw new RssFeedError(error.message, 500);
	}
	return data as RssFeedRow;
}

export async function updateRssFeed(
	supabase: SupabaseClient,
	feed: RssFeedRow,
	body: Record<string, unknown>,
): Promise<RssFeedRow> {
	const patch: Record<string, unknown> = {
		updated_at: new Date().toISOString(),
	};
	if (typeof body.title === "string") patch.title = body.title.trim() || null;
	if (body.cadence || body.timeSlots || body.timezone || body.activeDays || body.monthDay || body.anchorAt) {
		const schedule = scheduleFieldsFromBody(body, feed);
		patch.cadence = schedule.cadence;
		patch.time_slots = schedule.timeSlots;
		patch.timezone = schedule.timezone;
		patch.active_days = schedule.activeDays;
		patch.month_day = schedule.monthDay;
		patch.anchor_at = schedule.anchorAt;
		const next = nextDueAt({ ...schedule, pausedAt: null }, new Date());
		if (feed.paused_at == null && body.paused !== true) {
			patch.next_due_at = next?.toISOString() ?? null;
		}
	}
	if (typeof body.historyLimit === "number") {
		patch.history_limit = parseHistoryLimit(body.historyLimit);
	}
	if (typeof body.maxFeedMb === "number") {
		patch.max_feed_mb = parseFeedMaxMb(body.maxFeedMb);
	}
	if (body.paused === true && !feed.paused_at) {
		patch.paused_at = new Date().toISOString();
		patch.catch_up_requested_at = null;
		patch.next_due_at = null;
	}
	if (body.paused === false && feed.paused_at) {
		const schedule = scheduleFieldsFromBody(body, {
			...feed,
			...patch,
			paused_at: null,
		} as RssFeedRow);
		patch.paused_at = null;
		patch.catch_up_requested_at = new Date().toISOString();
		patch.next_due_at = nextDueAt(
			{ ...schedule, pausedAt: null },
			new Date(),
		)?.toISOString() ?? null;
	}

	const { data, error } = await supabase
		.from("pipeline_rss_feeds")
		.update(patch)
		.eq("id", feed.id)
		.select("*")
		.single();
	if (error) throw new RssFeedError(error.message, 500);
	return data as RssFeedRow;
}

export async function deleteRssFeed(
	supabase: SupabaseClient,
	feed: RssFeedRow,
): Promise<void> {
	await unselectRssFeedFromKits(supabase, {
		pipelineId: feed.pipeline_id,
		feedId: feed.id,
	});
	const { error } = await supabase
		.from("pipeline_rss_feeds")
		.delete()
		.eq("id", feed.id);
	if (error) throw new RssFeedError(error.message, 500);
}

export function serializeFeed(
	feed: RssFeedRow,
	extra?: { pendingCount?: number; itemCount?: number },
) {
	return {
		id: feed.id,
		pipelineId: feed.pipeline_id,
		url: feed.url,
		title: feed.title,
		timezone: feed.timezone,
		cadence: feed.cadence,
		timeSlots: feed.time_slots,
		activeDays: feed.active_days,
		monthDay: feed.month_day,
		anchorAt: feed.anchor_at,
		historyLimit: feed.history_limit,
		maxFeedMb: parseFeedMaxMb(feed.max_feed_mb),
		paused: !!feed.paused_at,
		pausedAt: feed.paused_at,
		catchUpRequestedAt: feed.catch_up_requested_at,
		firstSyncAt: feed.first_sync_at,
		lastCheckedAt: feed.last_checked_at,
		nextDueAt: feed.next_due_at,
		lastFetchVia: feed.last_fetch_via,
		lastError: feed.last_error,
		pendingCount: extra?.pendingCount ?? 0,
		itemCount: extra?.itemCount ?? 0,
	};
}
