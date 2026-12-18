/**
 * The Auto generation and Auto post wakes a pipeline will have over the next
 * days, for the bottom bar's Upcoming list.
 *
 * Nothing exists for a wake until the sweep mints it, so these are projected
 * from the same rules mintAgentWakes uses: a generate wake at each Auto
 * generation hour on its active days; when After videos is not Leave in
 * review, a post wake at each Auto post hour and a generate wake
 * generateLeadMinutes before it (floored to the hour); one generate wake per
 * hour. The sweep runs every few minutes, so a wake starts within its hour.
 */

import { zonedDateTime } from "@/lib/rss/schedule";
import { clockInTimezone, formatSlotTime, sanitizeTimezone } from "./settings";
import type { PipelineAgentSettings } from "./types";
import { DEFAULT_GENERATE_LEAD_MINUTES } from "./types";
import { isWakeSkipped, leadGenerateHour } from "./wake-queue";

export type UpcomingWakeReason = "auto_generation" | "before_post" | "auto_post";

export interface UpcomingWake {
	kind: "generate" | "post";
	reason: UpcomingWakeReason;
	/** Start of the wake's hour. */
	at: string;
	skipped: boolean;
}

function dayKeys(now: Date, timezone: string, days: number): { dateKey: string; weekday: number }[] {
	const start = clockInTimezone(now, timezone).dayKey;
	const [y, m, d] = start.split("-").map(Number);
	const out: { dateKey: string; weekday: number }[] = [];
	// One day back too: a lead wake for an early-morning post is the evening before.
	for (let offset = -1; offset <= days; offset++) {
		const noon = new Date(Date.UTC(y, (m ?? 1) - 1, (d ?? 1) + offset, 12));
		out.push({ dateKey: noon.toISOString().slice(0, 10), weekday: noon.getUTCDay() });
	}
	return out;
}

/** Wakes from `now` (exclusive) through the next `days` days, soonest first. */
export function projectUpcomingWakes(
	agent: PipelineAgentSettings,
	now = new Date(),
	days = 7,
): UpcomingWake[] {
	const until = now.getTime() + days * 24 * 60 * 60_000;
	const out: UpcomingWake[] = [];
	const generateAt = new Set<number>();
	const push = (kind: UpcomingWake["kind"], reason: UpcomingWakeReason, at: Date, timezone: string) => {
		const t = at.getTime();
		if (!Number.isFinite(t) || t <= now.getTime() || t > until) return;
		if (kind === "generate") {
			if (generateAt.has(t)) return;
			generateAt.add(t);
		}
		out.push({ kind, reason, at: at.toISOString(), skipped: isWakeSkipped(agent, kind, timezone, at) });
	};

	// A paused kind has no wakes to list; pausedWakeKinds says which are held.
	const holdGenerate = agent.pausedWakes?.generate === true;
	const holdPost = agent.pausedWakes?.post === true;

	if (agent.enabled && agent.slots.length > 0 && !holdGenerate) {
		const tz = sanitizeTimezone(agent.timezone);
		for (const day of dayKeys(now, tz, days)) {
			if (!agent.activeDays.includes(day.weekday)) continue;
			for (const slot of agent.slots) {
				push("generate", "auto_generation", zonedDateTime(day.dateKey, formatSlotTime({ hour: slot.hour, minute: 0 }), tz), tz);
			}
		}
	}

	const posting = agent.posting;
	if (posting.publish !== "review" && posting.slots.length > 0) {
		const tz = sanitizeTimezone(posting.timezone);
		const lead = agent.generateLeadMinutes ?? DEFAULT_GENERATE_LEAD_MINUTES;
		const keys = dayKeys(now, tz, days);
		for (let i = 0; i < keys.length; i++) {
			const day = keys[i];
			if (!posting.activeDays.includes(day.weekday)) continue;
			for (const slot of posting.slots) {
				if (!holdPost) {
					push("post", "auto_post", zonedDateTime(day.dateKey, formatSlotTime({ hour: slot.hour, minute: 0 }), tz), tz);
				}
				if (!agent.enabled || holdGenerate) continue;
				const { hour, dayOffset } = leadGenerateHour(slot.hour, lead);
				const leadDay = dayOffset === 0 ? day : keys[i - 1];
				if (!leadDay) continue;
				push("generate", "before_post", zonedDateTime(leadDay.dateKey, formatSlotTime({ hour, minute: 0 }), tz), tz);
			}
		}
	}

	return out.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === "generate" ? -1 : 1));
}

/**
 * The kinds of wake that are paused and would otherwise run: Auto generation
 * when it is on with times (or generates before posts), Auto post when After
 * videos is not Leave in review and it has times. A pause on a schedule that
 * is off anyway is not listed.
 */
export function pausedWakeKinds(agent: PipelineAgentSettings): Array<"generate" | "post"> {
	const out: Array<"generate" | "post"> = [];
	const posts = agent.posting.publish !== "review" && agent.posting.slots.length > 0;
	if (agent.pausedWakes?.generate && agent.enabled && (agent.slots.length > 0 || posts)) out.push("generate");
	if (agent.pausedWakes?.post && posts) out.push("post");
	return out;
}
