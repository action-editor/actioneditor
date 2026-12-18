/**
 * Normalize / validate generation_settings.agent.
 * Slots are HH:MM in the pipeline timezone; min 60 minutes apart on one pipeline.
 */

import { parseSteerChoice } from "@/lib/inspiration/clip-steer";
import { savedRecipesFromSetting } from "@/lib/ai-director/style-recipes";
import { normalizeClaimStrength } from "./claim-strength";
import { zonedDateTime } from "@/lib/rss/schedule";
import {
	DEFAULT_AGENT_TIMEZONE,
	DEFAULT_DOCUMENT_TREATMENT,
	DEFAULT_GENERATE_LEAD_MINUTES,
	DEFAULT_IDEAS_PER_RUN,
	EMPTY_PIPELINE_AGENT,
	EMPTY_PIPELINE_POSTING,
	MAX_GENERATE_LEAD_MINUTES,
	MAX_IDEAS_PER_RUN,
	MAX_SPLIT_IDEAS_PER_RUN,
	MIN_GENERATE_LEAD_MINUTES,
	MIN_IDEAS_PER_RUN,
	MIN_SPLIT_IDEAS_PER_RUN,
	type PipelineAgentCta,
	type PipelineAgentCtaKind,
	type PipelineAgentPostingSettings,
	type PipelineAgentPublish,
	type PipelineAgentSchedule,
	type PipelineAgentSettings,
	type PipelineAgentSlot,
	type PipelineAgentQueuedSlot,
	type PipelineAgentWorkGraph,
	type PipelineDocumentTreatment,
	type PipelineAgentPausedWakes,
	type PipelineAgentSkippedWake,
} from "./types";
import {
	DEFAULT_SUBTITLE_SETTINGS,
	normalizeKaraokeSettings,
} from "@/lib/caption/subtitle-builder";
import { karaokeCaptionsEnabled } from "./karaoke";

const PUBLISH: readonly PipelineAgentPublish[] = [
	"review",
	"post_now",
	"next_slot",
	"scheduled_for",
];

export const MIN_SLOT_GAP_MINUTES = 60;

function clampInt(
	raw: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Absolute ISO time for `publish: scheduled_for`, always at least one hour out. */
export function scheduleAtFromDelay(
	agent: Pick<PipelineAgentPostingSettings, "delayDays" | "delayHours">,
	now = new Date(),
): string {
	const days = Number.isFinite(agent.delayDays) ? Math.max(0, agent.delayDays) : 0;
	const hours = Number.isFinite(agent.delayHours) ? Math.max(0, agent.delayHours) : 0;
	const ms = (days * 24 + hours) * 3600_000;
	const wait = ms > 0 ? ms : 3600_000;
	return new Date(now.getTime() + wait).toISOString();
}

function asRecord(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function normalizeAccountIds(raw: unknown): string[] {
	return Array.isArray(raw)
		? raw.filter((id): id is string => typeof id === "string" && !!id.trim())
		: [];
}

function pickPublish(
	primary: unknown,
	fallback: unknown,
): PipelineAgentPublish {
	if (PUBLISH.includes(primary as PipelineAgentPublish)) {
		return primary as PipelineAgentPublish;
	}
	if (PUBLISH.includes(fallback as PipelineAgentPublish)) {
		return fallback as PipelineAgentPublish;
	}
	return "review";
}

export function normalizePipelinePosting(
	raw: unknown,
	legacy: Record<string, unknown> = {},
	migrateFromGenerate?: {
		timezone: string;
		slots: PipelineAgentSlot[];
		activeDays: number[];
	},
): PipelineAgentPostingSettings {
	const p = asRecord(raw);
	const hasPosting = raw && typeof raw === "object";
	const publish = pickPublish(legacy.publish, p.publish);
	const autoApprove =
		(legacy.autoApprove === true || p.autoApprove === true) && publish !== "review";
	const enabled = postingEnabledFromAfterVideos(publish);
	return {
		enabled,
		timezone: sanitizeTimezone(
			p.timezone ?? (hasPosting ? undefined : migrateFromGenerate?.timezone),
		),
		slots: hasPosting
			? normalizeSlots(p.slots)
			: (migrateFromGenerate?.slots ?? []),
		activeDays: normalizeActiveDays(
			p.activeDays ?? (hasPosting ? undefined : migrateFromGenerate?.activeDays),
		),
		lastWakeAt:
			typeof p.lastWakeAt === "string" && p.lastWakeAt ? p.lastWakeAt : null,
		queuedSlot: normalizeQueuedSlot(p.queuedSlot),
		publish,
		autoApprove,
		accountIds: normalizeAccountIds(
			Array.isArray(legacy.accountIds) ? legacy.accountIds : p.accountIds,
		),
		delayDays: clampInt(
			legacy.delayDays !== undefined ? legacy.delayDays : p.delayDays,
			0,
			90,
			EMPTY_PIPELINE_POSTING.delayDays,
		),
		delayHours: clampInt(
			legacy.delayHours !== undefined ? legacy.delayHours : p.delayHours,
			0,
			23,
			EMPTY_PIPELINE_POSTING.delayHours,
		),
	};
}

/** After videos is the Auto-post switch — not “has an Auto-post account”. */
export function postingEnabledFromAfterVideos(
	publish: PipelineAgentPublish,
): boolean {
	return publish !== "review";
}

function isFiniteNumber(raw: unknown): boolean {
	return typeof raw === "number" && Number.isFinite(raw);
}

export function clampSplitIdeas(raw: unknown, fallback = 0): number {
	return clampInt(raw, MIN_SPLIT_IDEAS_PER_RUN, MAX_SPLIT_IDEAS_PER_RUN, fallback);
}

/**
 * Ideas per run. A saved `brandIdeasPerRun` wins; an agent saved before the
 * campaign/brand split (or before campaigns were removed, 2026-12-02) falls
 * back to `ideasPerRun`. Zero means the default.
 */
export function normalizeClipIdeaMix(raw: unknown): { brandIdeasPerRun: number; ideasPerRun: number } {
	const r = asRecord(raw);
	const legacy = clampInt(r.ideasPerRun, MIN_IDEAS_PER_RUN, MAX_IDEAS_PER_RUN, DEFAULT_IDEAS_PER_RUN);
	let brand = isFiniteNumber(r.brandIdeasPerRun) ? clampSplitIdeas(r.brandIdeasPerRun, 0) : legacy;
	if (brand <= 0) brand = DEFAULT_IDEAS_PER_RUN;
	return { brandIdeasPerRun: brand, ideasPerRun: clampInt(brand, MIN_IDEAS_PER_RUN, MAX_IDEAS_PER_RUN, DEFAULT_IDEAS_PER_RUN) };
}

export function normalizePipelineAgent(raw: unknown): PipelineAgentSettings {
	const r = asRecord(raw);
	const slots = normalizeSlots(r.slots);
	const timezone = sanitizeTimezone(r.timezone);
	const activeDays = normalizeActiveDays(r.activeDays);
	const posting = normalizePipelinePosting(r.posting, r, {
		timezone,
		slots,
		activeDays,
	});
	const mix = normalizeClipIdeaMix(r);
	return {
		enabled: r.enabled === true,
		timezone,
		slots,
		activeDays,
		ideasPerRun: mix.ideasPerRun,
		brandIdeasPerRun: mix.brandIdeasPerRun,
		lastWakeAt: typeof r.lastWakeAt === "string" && r.lastWakeAt ? r.lastWakeAt : null,
		lastPhase:
			r.lastPhase === "plan" || r.lastPhase === "harvest" ? r.lastPhase : null,
		publish: posting.publish,
		autoApprove: posting.autoApprove,
		accountIds: posting.accountIds,
		delayDays: posting.delayDays,
		delayHours: posting.delayHours,
		workGraph: normalizeWorkGraph(r.workGraph),
		queuedSlot: normalizeQueuedSlot(r.queuedSlot),
		notes: typeof r.notes === "string" ? r.notes : undefined,
		steerList: parseSteerChoice(r.steerList),
		plannedItemIds: Array.isArray(r.plannedItemIds)
			? r.plannedItemIds.filter((id): id is string => typeof id === "string")
			: [],
		posting,
		documentTreatment: normalizeDocumentTreatment(r.documentTreatment),
		cta: normalizeAgentCta(r.cta),
		narrateSlides: r.narrateSlides === true,
		musicBed: r.musicBed === "none" ? "none" : "auto",
		claimStrength: normalizeClaimStrength(r.claimStrength),
		joinedClipIdeas: r.joinedClipIdeas === true,
		cardIdeas: r.cardIdeas === true,
		style: typeof r.style === "string" ? r.style.trim().toLowerCase().slice(0, 60) : "",
		savedStyles: savedRecipesFromSetting(r.savedStyles),
		karaokeCaptions: karaokeCaptionsEnabled(r),
		karaoke: {
			...DEFAULT_SUBTITLE_SETTINGS,
			...normalizeKaraokeSettings(r.karaoke),
			enabled: karaokeCaptionsEnabled(r),
		},
		generateLeadMinutes: clampInt(
			r.generateLeadMinutes,
			MIN_GENERATE_LEAD_MINUTES,
			MAX_GENERATE_LEAD_MINUTES,
			DEFAULT_GENERATE_LEAD_MINUTES,
		),
		avatarLooks: normalizeAvatarLooks(r.avatarLooks),
		photoTimeOfDay: normalizePhotoTimeOfDay(r.photoTimeOfDay),
		skipWakes: normalizeSkipWakes(r.skipWakes),
		...(normalizePausedWakes(r.pausedWakes) ? { pausedWakes: normalizePausedWakes(r.pausedWakes) } : {}),
	};
}

/** The kinds of wake held until resumed, or undefined when none is. */
export function normalizePausedWakes(raw: unknown): PipelineAgentPausedWakes | undefined {
	const r = asRecord(raw);
	const out: PipelineAgentPausedWakes = {};
	if (r.generate === true) out.generate = true;
	if (r.post === true) out.post = true;
	return out.generate || out.post ? out : undefined;
}

/** Skips older than this are dropped: the hour they name has passed. */
const SKIP_WAKE_KEEP_MS = 2 * 60 * 60_000;
const MAX_SKIP_WAKES = 100;

/** Valid, de-duplicated, still-relevant skipped wakes, oldest first. */
export function normalizeSkipWakes(
	raw: unknown,
	now = new Date(),
): PipelineAgentSkippedWake[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: PipelineAgentSkippedWake[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const kind = r.kind === "post" ? "post" : r.kind === "generate" ? "generate" : null;
		const t = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
		if (!kind || !Number.isFinite(t)) continue;
		if (t < now.getTime() - SKIP_WAKE_KEEP_MS) continue;
		const at = new Date(t).toISOString();
		const key = `${kind}:${at}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ kind, at });
	}
	out.sort((a, b) => a.at.localeCompare(b.at));
	return out.slice(-MAX_SKIP_WAKES);
}

const PHOTO_TIMES = new Set([
	"sunrise",
	"morning",
	"midday",
	"afternoon",
	"evening",
	"sunset",
	"night",
]);

export function normalizePhotoTimeOfDay(
	raw: unknown,
): NonNullable<PipelineAgentSettings["photoTimeOfDay"]> {
	const r = asRecord(raw);
	const value = typeof r.value === "string" && PHOTO_TIMES.has(r.value) ? r.value : "morning";
	return {
		enabled: r.enabled === true,
		source: r.source === "set" ? "set" : "generated",
		value: value as NonNullable<PipelineAgentSettings["photoTimeOfDay"]>["value"],
	};
}

export function normalizeAvatarLooks(raw: unknown): NonNullable<PipelineAgentSettings["avatarLooks"]> {
	const r = asRecord(raw);
	let images = clampInt(r.imagesPerRun, 0, 10, 0);
	let videos = clampInt(r.videosPerRun, 0, 10, 0);
	if (images + videos > 10) videos = Math.max(0, 10 - images);
	return {
		enabled: r.enabled === true,
		imagesPerRun: images,
		videosPerRun: videos,
		videoMode: r.videoMode === "talking" ? "talking" : "i2v",
		talkingPoints: typeof r.talkingPoints === "string" ? r.talkingPoints : "",
		varyClothes: r.varyClothes === true,
	};
}

const CTA_KINDS: readonly PipelineAgentCtaKind[] = [
	"visit_website",
	"comment",
	"like",
	"share",
	"buy",
	"subscribe",
	"join",
	"follow",
	"save",
	"custom",
];

export function normalizeDocumentTreatment(raw: unknown): PipelineDocumentTreatment {
	return raw === "storyline" ? "storyline" : DEFAULT_DOCUMENT_TREATMENT;
}

export function normalizeAgentCta(raw: unknown): PipelineAgentCta {
	const r = asRecord(raw);
	const kind = CTA_KINDS.includes(r.kind as PipelineAgentCtaKind)
		? (r.kind as PipelineAgentCtaKind)
		: undefined;
	const affiliateLinkId =
		typeof r.affiliateLinkId === "string" && r.affiliateLinkId.trim()
			? r.affiliateLinkId.trim()
			: undefined;
	const affiliateTargetId =
		typeof r.affiliateTargetId === "string" && r.affiliateTargetId.trim()
			? r.affiliateTargetId.trim()
			: undefined;
	return {
		kind,
		url: typeof r.url === "string" && r.url.trim() ? r.url.trim() : undefined,
		affiliateLinkId,
		affiliateTargetId,
		// Keep trailing spaces while typing — trim() on every keystroke
		// made it impossible to type a space in the Generate CTA fields.
		message:
			typeof r.message === "string" && r.message.trim() ? r.message : undefined,
		commentWord:
			typeof r.commentWord === "string" && r.commentWord.trim()
				? r.commentWord
				: undefined,
	};
}

export function sanitizeTimezone(raw: unknown): string {
	const tz = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_AGENT_TIMEZONE;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
		return tz;
	} catch {
		return DEFAULT_AGENT_TIMEZONE;
	}
}

export function slotKey(slot: { hour: number; minute: number }): string {
	return `${slot.hour}:${slot.minute}`;
}

export function minutesOfDay(slot: { hour: number; minute: number }): number {
	return slot.hour * 60 + slot.minute;
}

/** Pipeline wakes are hour-granularity. Posting rules stay on 15-minute slots. */
export function parseSlotTime(raw: unknown): { hour: number; minute: number } | null {
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 23) {
		return { hour: raw, minute: 0 };
	}
	if (typeof raw === "string") {
		const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(raw.trim());
		if (!m) return null;
		const hour = Number(m[1]);
		if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
		return { hour, minute: 0 };
	}
	if (raw && typeof raw === "object") {
		const hour = Number((raw as { hour?: unknown }).hour);
		if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
		return { hour, minute: 0 };
	}
	return null;
}

export function formatSlotTime(slot: { hour: number; minute: number }): string {
	return `${String(slot.hour).padStart(2, "0")}:${String(slot.minute).padStart(2, "0")}`;
}

export function normalizeActiveDays(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [0, 1, 2, 3, 4, 5, 6];
	const days = [
		...new Set(
			raw
				.map((d) => Number(d))
				.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
		),
	].sort((a, b) => a - b);
	return days.length > 0 ? days : [0, 1, 2, 3, 4, 5, 6];
}

export function normalizeSlots(raw: unknown): PipelineAgentSlot[] {
	if (!Array.isArray(raw)) return [];
	const out: PipelineAgentSlot[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const time = parseSlotTime(item);
		if (!time) continue;
		const key = slotKey(time);
		if (seen.has(key)) continue;
		seen.add(key);
		const claimedAt = String(
			item && typeof item === "object"
				? ((item as { claimedAt?: unknown }).claimedAt ?? "")
				: "",
		).trim();
		out.push({
			...time,
			claimedAt: claimedAt || new Date(0).toISOString(),
		});
	}
	out.sort((a, b) => minutesOfDay(a) - minutesOfDay(b));
	if (!slotsFarEnough(out)) return [];
	return out;
}

export function slotsFarEnough(slots: PipelineAgentSlot[]): boolean {
	if (slots.length <= 1) return true;
	const mins = slots.map(minutesOfDay).sort((a, b) => a - b);
	for (let i = 1; i < mins.length; i++) {
		if (mins[i]! - mins[i - 1]! < MIN_SLOT_GAP_MINUTES) return false;
	}
	const wrap = mins[0]! + 24 * 60 - mins[mins.length - 1]!;
	return wrap >= MIN_SLOT_GAP_MINUTES;
}

/** Merge incoming HH:MM times with previous claims so unchanged times keep seniority. */
export function mergeSlotClaims(
	prev: PipelineAgentSlot[],
	times: unknown[],
	now = new Date(),
): PipelineAgentSlot[] {
	const prevByKey = new Map(prev.map((s) => [slotKey(s), s]));
	const claimedAt = now.toISOString();
	const seen = new Set<string>();
	const out: PipelineAgentSlot[] = [];
	for (const raw of times) {
		const time = parseSlotTime(raw);
		if (!time) continue;
		const key = slotKey(time);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			...time,
			claimedAt: prevByKey.get(key)?.claimedAt ?? claimedAt,
		});
	}
	out.sort((a, b) => minutesOfDay(a) - minutesOfDay(b));
	return out;
}

export function clockInTimezone(
	now: Date,
	timezone: string,
): { hour: number; minute: number; weekday: number; dayKey: string } {
	const tz = sanitizeTimezone(timezone);
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(now);
	const num = (type: string) =>
		Number(parts.find((p) => p.type === type)?.value ?? 0);
	const hour = num("hour");
	const minute = num("minute");
	const year = num("year");
	const month = num("month");
	const day = num("day");
	const dayKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
	const weekday = new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
	return { hour, minute, weekday, dayKey };
}

export function matchingSlot(
	agent: PipelineAgentSchedule,
	now = new Date(),
): PipelineAgentSlot | null {
	if (!agent.enabled || agent.slots.length === 0) return null;
	const clock = clockInTimezone(now, agent.timezone);
	if (!agent.activeDays.includes(clock.weekday)) return null;
	return agent.slots.find((s) => s.hour === clock.hour) ?? null;
}

export function wokeWithinHour(lastWakeAt: string | null, now: Date): boolean {
	if (!lastWakeAt) return false;
	const t = Date.parse(lastWakeAt);
	if (!Number.isFinite(t)) return false;
	return now.getTime() - t < MIN_SLOT_GAP_MINUTES * 60_000;
}

export function isAgentSlotDue(
	agent: PipelineAgentSchedule,
	now = new Date(),
): boolean {
	if (!matchingSlot(agent, now)) return false;
	return !wokeWithinHour(agent.lastWakeAt, now);
}

/** Next future posting-slot instant in `schedule.timezone`, or null if none. */
export function nextScheduleSlotIso(
	schedule: Pick<PipelineAgentSchedule, "timezone" | "slots" | "activeDays">,
	now = new Date(),
): string | null {
	if (schedule.slots.length === 0) return null;
	const tz = sanitizeTimezone(schedule.timezone);
	const clock = clockInTimezone(now, tz);
	const hours = [...new Set(schedule.slots.map((s) => s.hour))].sort((a, b) => a - b);
	for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
		const [y, m, d] = clock.dayKey.split("-").map(Number);
		const date = new Date(Date.UTC(y, (m ?? 1) - 1, (d ?? 1) + dayOffset, 12));
		const dateKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
		const weekday = date.getUTCDay();
		if (!schedule.activeDays.includes(weekday)) continue;
		for (const hour of hours) {
			const at = zonedDateTime(dateKey, formatSlotTime({ hour, minute: 0 }), tz);
			if (at.getTime() > now.getTime()) return at.toISOString();
		}
	}
	return null;
}

function normalizeQueuedSlot(raw: unknown): PipelineAgentQueuedSlot | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const hour = Number(r.hour);
	if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
	const dayKey = typeof r.dayKey === "string" ? r.dayKey : "";
	if (!dayKey) return null;
	const minuteRaw = Number(r.minute ?? 0);
	const minute =
		Number.isInteger(minuteRaw) && minuteRaw >= 0 && minuteRaw <= 59
			? minuteRaw
			: 0;
	return {
		hour,
		minute,
		dayKey,
		claimedAt:
			typeof r.claimedAt === "string" && r.claimedAt
				? r.claimedAt
				: new Date(0).toISOString(),
	};
}

function normalizeWorkGraph(raw: unknown): PipelineAgentWorkGraph | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const jobIds = Array.isArray(r.jobIds)
		? r.jobIds.filter((id): id is string => typeof id === "string" && !!id)
		: [];
	if (r.phase !== "plan" && r.phase !== "harvest") return null;
	const ideasQuota =
		typeof r.ideasQuota === "number" && Number.isFinite(r.ideasQuota)
			? Math.max(0, Math.round(r.ideasQuota))
			: undefined;
	const brandIdeasQuota =
		typeof r.brandIdeasQuota === "number" && Number.isFinite(r.brandIdeasQuota)
			? Math.max(0, Math.round(r.brandIdeasQuota))
			: undefined;
	return {
		jobIds,
		phase: r.phase,
		plannedAt: typeof r.plannedAt === "string" ? r.plannedAt : new Date(0).toISOString(),
		kinds: Array.isArray(r.kinds)
			? r.kinds.filter((k): k is PipelineAgentWorkGraph["kinds"] extends (infer T)[] | undefined ? T : never => typeof k === "string")
			: undefined,
		...(ideasQuota != null ? { ideasQuota } : {}),
		...(brandIdeasQuota != null ? { brandIdeasQuota } : {}),
	};
}

export function emptyAgent(): PipelineAgentSettings {
	return {
		...EMPTY_PIPELINE_AGENT,
		slots: [],
		accountIds: [],
		activeDays: [...EMPTY_PIPELINE_AGENT.activeDays],
		posting: {
			...EMPTY_PIPELINE_POSTING,
			slots: [],
			accountIds: [],
			activeDays: [...EMPTY_PIPELINE_POSTING.activeDays],
		},
	};
}
