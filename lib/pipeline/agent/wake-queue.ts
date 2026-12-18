/**
 * FCFS LLM wake queue: same hour is allowed; first claimedAt pins first;
 * next starts as soon as that pin drops.
 */

import {
	clockInTimezone,
	matchingSlot,
	minutesOfDay,
	sanitizeTimezone,
	wokeWithinHour,
} from "./settings";
import type {
	PipelineAgentSchedule,
	PipelineAgentSettings,
	PipelineAgentSlot,
} from "./types";
import { DEFAULT_GENERATE_LEAD_MINUTES } from "./types";

export type PipelineWakeKind = "generate" | "post";

export interface PipelineWakeToken {
	pipelineId: string;
	userId: string;
	kind?: PipelineWakeKind;
	slotHour: number;
	slotMinute?: number;
	claimedAt: string;
	agent: PipelineAgentSettings;
}

export interface PipelineWakeRow {
	pipelineId: string;
	userId: string;
	agent: PipelineAgentSettings;
}

/** Stamp queuedSlot the first time a booked hour is due. Do not overwrite leftovers. */
export function mintQueuedSlot<T extends PipelineAgentSchedule>(
	agent: T,
	now = new Date(),
): T {
	if (!agent.enabled || wokeWithinHour(agent.lastWakeAt, now)) return agent;
	if (agent.queuedSlot) return agent;
	const slot = matchingSlot(agent, now);
	if (!slot) return agent;
	const clock = clockInTimezone(now, agent.timezone);
	return {
		...agent,
		queuedSlot: {
			hour: slot.hour,
			minute: slot.minute,
			dayKey: clock.dayKey,
			claimedAt: slot.claimedAt,
		},
	};
}

export function mintAgentWakes(
	agent: PipelineAgentSettings,
	now = new Date(),
): PipelineAgentSettings {
	// A wake skipped from Upcoming is not minted, nor one of a kind that is
	// paused. A lead wake is a generate wake on the posting clock, so a generate
	// skip at that hour (or a generate pause) covers it.
	const holdGenerate = agent.pausedWakes?.generate === true;
	const holdPost = agent.pausedWakes?.post === true;
	const generate = holdGenerate || isWakeSkipped(agent, "generate", agent.timezone, now)
		? agent
		: mintQueuedSlot(agent, now);
	const withLead = holdGenerate || isWakeSkipped(agent, "generate", agent.posting.timezone, now)
		? generate
		: mintLeadGenerateWake(generate, now);
	return {
		...withLead,
		posting: holdPost || isWakeSkipped(agent, "post", agent.posting.timezone, now)
			? generate.posting
			: mintQueuedSlot(generate.posting, now),
	};
}

/** Start of `now`'s hour on the `timezone` clock (an instant: zones with 30-minute offsets differ from UTC hours). */
export function wakeHourStart(now: Date, timezone: string): Date {
	const clock = clockInTimezone(now, timezone);
	const minute = Math.floor(now.getTime() / 60_000) * 60_000;
	return new Date(minute - clock.minute * 60_000);
}

/** True when the owner skipped the `kind` wake whose hour `now` falls in. */
export function isWakeSkipped(
	agent: Pick<PipelineAgentSettings, "skipWakes">,
	kind: PipelineWakeKind,
	timezone: string,
	now = new Date(),
): boolean {
	const skips = agent.skipWakes;
	if (!skips?.length) return false;
	const at = wakeHourStart(now, timezone).getTime();
	return skips.some((s) => s.kind === kind && Math.abs(Date.parse(s.at) - at) < 60_000);
}

export function leadGenerateHour(
	postingHour: number,
	leadMinutes: number,
): { hour: number; dayOffset: number } {
	const lead = Number.isFinite(leadMinutes) ? leadMinutes : DEFAULT_GENERATE_LEAD_MINUTES;
	const mins = postingHour * 60 - lead;
	if (mins >= 0) return { hour: Math.floor(mins / 60) % 24, dayOffset: 0 };
	const wrapped = mins + 24 * 60;
	return { hour: Math.floor(wrapped / 60) % 24, dayOffset: -1 };
}

/** When After videos is not review, mint a generate wake at posting.slot − lead. */
export function mintLeadGenerateWake(
	agent: PipelineAgentSettings,
	now = new Date(),
): PipelineAgentSettings {
	if (!agent.enabled) return agent;
	if (agent.queuedSlot) return agent;
	if (wokeWithinHour(agent.lastWakeAt, now)) return agent;
	if (agent.posting.publish === "review") return agent;
	if (agent.posting.slots.length === 0) return agent;
	const lead = agent.generateLeadMinutes ?? DEFAULT_GENERATE_LEAD_MINUTES;
	const tz = sanitizeTimezone(agent.posting.timezone);
	const clock = clockInTimezone(now, tz);
	for (const slot of agent.posting.slots) {
		const { hour, dayOffset } = leadGenerateHour(slot.hour, lead);
		if (hour !== clock.hour) continue;
		// dayOffset -1 is the calendar day before the posting weekday (00:00 − 60m → 23:00).
		const postingWeekday =
			dayOffset === 0 ? clock.weekday : (clock.weekday + 1) % 7;
		if (!agent.posting.activeDays.includes(postingWeekday)) continue;
		return {
			...agent,
			queuedSlot: {
				hour,
				minute: 0,
				dayKey: clock.dayKey,
				claimedAt: slot.claimedAt,
			},
		};
	}
	return agent;
}

export function dueWakeTokens(
	rows: PipelineWakeRow[],
	now = new Date(),
	kind: PipelineWakeKind = "generate",
): PipelineWakeToken[] {
	const tokens: PipelineWakeToken[] = [];
	for (const row of rows) {
		const schedule = kind === "post" ? row.agent.posting : row.agent;
		const queued = schedule.queuedSlot;
		if (!queued) continue;
		if (wokeWithinHour(schedule.lastWakeAt, now)) continue;
		tokens.push({
			pipelineId: row.pipelineId,
			userId: row.userId,
			kind,
			slotHour: queued.hour,
			slotMinute: queued.minute,
			claimedAt: queued.claimedAt,
			agent: row.agent,
		});
	}
	return sortWakeTokens(tokens);
}

export function sortWakeTokens(tokens: PipelineWakeToken[]): PipelineWakeToken[] {
	return [...tokens].sort((a, b) => {
		const aMin = minutesOfDay({
			hour: a.slotHour,
			minute: a.slotMinute ?? 0,
		});
		const bMin = minutesOfDay({
			hour: b.slotHour,
			minute: b.slotMinute ?? 0,
		});
		if (aMin !== bMin) return aMin - bMin;
		const ta = Date.parse(a.claimedAt) || 0;
		const tb = Date.parse(b.claimedAt) || 0;
		if (ta !== tb) return ta - tb;
		return a.pipelineId.localeCompare(b.pipelineId);
	});
}

export function slotClaimedAt(slot: PipelineAgentSlot): number {
	return Date.parse(slot.claimedAt) || 0;
}
