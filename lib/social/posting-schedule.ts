/**
 * posting-schedule.ts — the one posting schedule.
 *
 * A pipeline's posting times are `generation_settings.agent.posting` (Publish →
 * Publish settings → Auto post). Manual approve, queue reorder and
 * queue_auto_schedule read them here, in the `PostingRules` shape
 * `getNextAvailableSlots` takes.
 *
 * While a pipeline has no Auto post times, the legacy `posting_rules` row (the
 * pipeline's, then the owner's default) still answers, so nothing changes for a
 * pipeline until its Auto post is saved. Auto post pre-fills from that row.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	formatSlotTime,
	normalizeActiveDays,
	normalizeSlots,
	sanitizeTimezone,
} from "@/lib/pipeline/agent/settings";
import type { PipelineAgentSlot } from "@/lib/pipeline/agent/types";
import { readOwnerRules } from "@/lib/social/posting-rules-save";
import type { PostingRules } from "@/lib/social/schedule-utils";

export type PostingScheduleSource = "pipeline" | "legacy_pipeline" | "legacy_default";

export interface PostingSchedule extends PostingRules {
	source: PostingScheduleSource;
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

/** Auto post settings (raw `agent.posting`) as PostingRules, or null when it has no times. */
export function postingRulesFromAgentPosting(rawPosting: unknown): PostingRules | null {
	const p = rawPosting && typeof rawPosting === "object" ? (rawPosting as Record<string, unknown>) : {};
	const slots = normalizeSlots(p.slots);
	if (slots.length === 0) return null;
	return {
		posts_per_day: slots.length,
		time_slots: slots.map(formatSlotTime),
		timezone: sanitizeTimezone(p.timezone),
		active_days: normalizeActiveDays(p.activeDays),
	};
}

/** A legacy posting_rules row as PostingRules: the earliest `posts_per_day` times. */
export function postingRulesFromLegacyRow(row: {
	posts_per_day?: unknown;
	time_slots?: unknown;
	timezone?: unknown;
	active_days?: unknown;
}): PostingRules | null {
	const times = (Array.isArray(row.time_slots) ? row.time_slots : [])
		.filter((s): s is string => typeof s === "string" && /^\d{2}:\d{2}$/.test(s))
		.sort();
	const cap = typeof row.posts_per_day === "number" && row.posts_per_day > 0 ? row.posts_per_day : times.length;
	const time_slots = times.slice(0, cap);
	const days = Array.isArray(row.active_days)
		? row.active_days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
		: ALL_DAYS;
	if (time_slots.length === 0 || days.length === 0) return null;
	return {
		posts_per_day: time_slots.length,
		time_slots,
		timezone: sanitizeTimezone(row.timezone),
		active_days: [...new Set(days)].sort((a, b) => a - b),
	};
}

/**
 * Auto post slots for a legacy schedule. Auto post times are whole hours at
 * least an hour apart, so minutes are dropped and a time that lands on an
 * hour already taken is skipped.
 */
export function agentSlotsFromRules(rules: PostingRules, now = new Date()): PipelineAgentSlot[] {
	const claimedAt = now.toISOString();
	const hours = [...new Set(rules.time_slots.map((t) => Number(t.slice(0, 2))))]
		.filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
		.sort((a, b) => a - b);
	return hours.map((hour) => ({ hour, minute: 0, claimedAt }));
}

/**
 * The posting schedule for one owner and pipeline (null pipeline: the owner's
 * default row only). Null when none is set.
 */
export async function readPostingSchedule(
	supabase: SupabaseClient,
	ownerUserId: string,
	pipelineId: string | null,
): Promise<PostingSchedule | null> {
	if (pipelineId) {
		const { data: cfg } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", pipelineId)
			.maybeSingle();
		const gen = (cfg?.generation_settings ?? {}) as { agent?: { posting?: unknown } };
		const own = postingRulesFromAgentPosting(gen.agent?.posting);
		if (own) return { ...own, source: "pipeline" };
	}

	const columns = "posts_per_day, time_slots, timezone, active_days";
	if (pipelineId) {
		const { data } = await readOwnerRules(supabase, ownerUserId, pipelineId, columns);
		const legacy = data ? postingRulesFromLegacyRow(data) : null;
		if (legacy) return { ...legacy, source: "legacy_pipeline" };
	}
	const { data: fallback } = await readOwnerRules(supabase, ownerUserId, null, columns);
	const legacyDefault = fallback ? postingRulesFromLegacyRow(fallback) : null;
	return legacyDefault ? { ...legacyDefault, source: "legacy_default" } : null;
}

export class PostingScheduleError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

/**
 * Save a pipeline's Auto post times, days and timezone into
 * `agent.posting`. Only the fields given change. Times are whole hours at
 * least an hour apart, as the Auto post picker allows. Returns the saved
 * schedule; the caller broadcasts the settings change.
 */
export async function savePipelinePostingSchedule(
	supabase: SupabaseClient,
	pipelineId: string,
	patch: { timeSlots?: string[]; timezone?: string; activeDays?: number[] },
): Promise<PostingRules> {
	const { data: cfg, error: readErr } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	if (readErr) throw new PostingScheduleError(readErr.message, 500);
	if (!cfg) throw new PostingScheduleError("Pipeline not found", 404);
	const { mergeSlotClaims, normalizePipelineAgent, slotsFarEnough } = await import(
		"@/lib/pipeline/agent/settings"
	);
	const gen = (cfg.generation_settings ?? {}) as Record<string, unknown>;
	const prev = normalizePipelineAgent(gen.agent);

	let slots = prev.posting.slots;
	if (patch.timeSlots) {
		const minutes = patch.timeSlots.filter((t) => !t.endsWith(":00"));
		if (minutes.length > 0) {
			throw new PostingScheduleError(
				`Auto post times are whole hours (got ${minutes.join(", ")}).`,
			);
		}
		slots = mergeSlotClaims(prev.posting.slots, patch.timeSlots);
		if (slots.length === 0) throw new PostingScheduleError("Give at least one time.");
		if (!slotsFarEnough(slots)) {
			throw new PostingScheduleError("Auto post times must be at least an hour apart.");
		}
	}
	const posting = {
		...prev.posting,
		slots,
		timezone: patch.timezone ? sanitizeTimezone(patch.timezone) : prev.posting.timezone,
		activeDays: patch.activeDays?.length ? normalizeActiveDays(patch.activeDays) : prev.posting.activeDays,
	};
	const next = normalizePipelineAgent({ ...prev, posting });
	const { error } = await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, agent: next },
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) throw new PostingScheduleError(error.message, 500);
	const saved = postingRulesFromAgentPosting(next.posting);
	if (!saved) throw new PostingScheduleError("Could not save the posting times", 500);
	return saved;
}
