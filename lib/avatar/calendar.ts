/**
 * Current-hour avatar look calendar. Pure planning; the wake enqueues the jobs.
 */

import type { AvatarMediaRef } from "./types";
import { editSourceStill, pickWeightStill, type WeightTrend } from "../vision/look-measure";

export type { WeightTrend };

export type CalendarClothes = {
	top?: string;
	topColor?: string;
	bottom?: string;
	bottomColor?: string;
};

export type CalendarBackground = { ratioId: string; url?: string };
export type CalendarVideo = { ratioId: string; mp4Url?: string; templateId?: string; started?: boolean };

export type CalendarHour = {
	activity?: string;
	clothes?: CalendarClothes;
	/** Hours this outfit covers, inclusive. */
	clothesFrom?: number;
	clothesTo?: number;
	clothesStillUrl?: string;
	placeId?: string;
	objectIds?: string[];
	/** Saved only after content for this hour is generated. */
	weather?: { time: string; tempC: number; precipMm: number; windMps: number };
	backgrounds: CalendarBackground[];
	composites: CalendarBackground[];
	videos: CalendarVideo[];
};

export type CalendarDay = {
	day: string;
	sourceUrl?: string;
	sourcePinned?: boolean;
	/** Hour range the source covers. Omitted means the whole day. */
	sourceFrom?: number;
	sourceTo?: number;
	placeId?: string;
	placeFrom?: number;
	placeTo?: number;
	objectIds?: string[];
	weatherEnabled?: boolean;
	weightTrend: WeightTrend;
	hours: CalendarHour[];
};

export function emptyCalendarHour(): CalendarHour {
	return { backgrounds: [], composites: [], videos: [] };
}

export function calendarHours(raw: unknown): CalendarHour[] {
	const list = Array.isArray(raw) ? raw : [];
	const hours = Array.from({ length: 24 }, () => emptyCalendarHour());
	for (let i = 0; i < 24; i++) {
		const row = list[i];
		if (!row || typeof row !== "object") continue;
		const o = row as Partial<CalendarHour>;
		hours[i] = {
			activity: typeof o.activity === "string" ? o.activity : undefined,
			clothes: o.clothes && typeof o.clothes === "object" ? o.clothes : undefined,
			clothesFrom: typeof o.clothesFrom === "number" ? o.clothesFrom : undefined,
			clothesTo: typeof o.clothesTo === "number" ? o.clothesTo : undefined,
			clothesStillUrl: typeof o.clothesStillUrl === "string" ? o.clothesStillUrl : undefined,
			placeId: typeof o.placeId === "string" ? o.placeId : undefined,
			objectIds: Array.isArray(o.objectIds)
				? o.objectIds.filter((id): id is string => typeof id === "string" && id.length > 0)
				: undefined,
			weather:
				o.weather && typeof o.weather === "object" && typeof (o.weather as { time?: string }).time === "string"
					? (o.weather as CalendarHour["weather"])
					: undefined,
			backgrounds: Array.isArray(o.backgrounds) ? o.backgrounds.filter((b) => b && typeof b.ratioId === "string") : [],
			composites: Array.isArray(o.composites) ? o.composites.filter((b) => b && typeof b.ratioId === "string") : [],
			videos: Array.isArray(o.videos) ? o.videos.filter((b) => b && typeof b.ratioId === "string") : [],
		};
	}
	return hours;
}

export function prepareHourSlots(hour: CalendarHour, ratios: string[], videosPerRun: number): CalendarHour {
	const backgrounds = ratios.map((ratioId) => hour.backgrounds.find((row) => row.ratioId === ratioId) ?? { ratioId });
	const composites = ratios.map((ratioId) => hour.composites.find((row) => row.ratioId === ratioId) ?? { ratioId });
	const videos = [...hour.videos];
	const ratio = ratios[0] ?? "9:16";
	while (videos.length < Math.max(0, videosPerRun)) videos.push({ ratioId: ratio });
	if (videosPerRun === 0) return { ...hour, backgrounds, composites, videos: hour.videos };
	return { ...hour, backgrounds, composites, videos: videos.slice(0, videosPerRun) };
}

function clothesNamed(clothes: CalendarClothes | undefined): boolean {
	if (!clothes) return false;
	return Boolean(clothes.top || clothes.bottom || clothes.topColor || clothes.bottomColor);
}

function clothesDiffer(photo: AvatarMediaRef | undefined, clothes: CalendarClothes): boolean {
	if (!photo?.top && !photo?.bottom && !photo?.topColor && !photo?.bottomColor) return true;
	if (clothes.top && photo?.top && photo.top !== clothes.top) return true;
	if (clothes.bottom && photo?.bottom && photo.bottom !== clothes.bottom) return true;
	if (clothes.topColor && photo?.topColor && photo.topColor !== clothes.topColor) return true;
	if (clothes.bottomColor && photo?.bottomColor && photo.bottomColor !== clothes.bottomColor) return true;
	if ((clothes.top && !photo?.top) || (clothes.bottom && !photo?.bottom)) return true;
	return false;
}

export type CalendarStep =
	| { kind: "done" }
	| { kind: "clothes"; imageUrl: string }
	| { kind: "background"; ratioId: string; imageUrl: string }
	| { kind: "compose"; ratioId: string; imageUrl: string; backgroundUrl: string }
	| { kind: "video"; ratioId: string; imageUrl: string };

/** Next missing piece of the current hour. Plates chain into the composite themselves. */
export function nextHourStep(opts: {
	hour: CalendarHour;
	sourceUrl?: string;
	photo?: AvatarMediaRef;
	refs: readonly AvatarMediaRef[];
	videosPerRun: number;
}): CalendarStep {
	const sourceUrl = opts.sourceUrl;
	if (!sourceUrl) return { kind: "done" };
	const byUrl = new Map(opts.refs.map((row) => [row.url, row]));
	if (clothesNamed(opts.hour.clothes) && !opts.hour.clothesStillUrl && clothesDiffer(opts.photo, opts.hour.clothes ?? {})) {
		const ancestor = editSourceStill(sourceUrl, byUrl);
		return { kind: "clothes", imageUrl: ancestor?.url ?? sourceUrl };
	}
	const person = opts.hour.clothesStillUrl || sourceUrl;
	const missing = opts.hour.backgrounds.find((row) => !row.url);
	if (missing) return { kind: "background", ratioId: missing.ratioId, imageUrl: person };
	const ready = opts.hour.backgrounds.find((row) => row.url && !opts.hour.composites.find((item) => item.ratioId === row.ratioId)?.url);
	if (ready?.url) return { kind: "compose", ratioId: ready.ratioId, imageUrl: person, backgroundUrl: ready.url };
	if (opts.videosPerRun <= 0) return { kind: "done" };
	const composite = opts.hour.composites.find((row) => row.url)?.url ?? person;
	const video = opts.hour.videos.find((row) => !row.mp4Url && !row.started);
	if (!video) return { kind: "done" };
	return { kind: "video", ratioId: video.ratioId, imageUrl: composite };
}

export function activityForHour(_interests: string, existing: string | undefined, _extras?: string): string {
	return existing?.trim() ?? "";
}

function inRange(hour: number, from: number | undefined, to: number | undefined): boolean {
	if (from === undefined && to === undefined) return true;
	return hour >= (from ?? 0) && hour <= (to ?? 23);
}

export function placeIdForHour(day: CalendarDay, hour: number, pipelinePlaceIds: readonly string[]): string | undefined {
	const slot = day.hours[hour];
	if (slot?.placeId) return slot.placeId;
	if (day.placeId && inRange(hour, day.placeFrom, day.placeTo)) return day.placeId;
	return pipelinePlaceIds.find((id) => id.trim()) || undefined;
}

export function objectIdsForHour(day: CalendarDay, hour: number): string[] {
	const slot = day.hours[hour]?.objectIds;
	if (slot && slot.length > 0) return slot;
	if (day.objectIds && day.objectIds.length > 0) return day.objectIds;
	return [];
}

export function sourceForHour(opts: {
	day: CalendarDay;
	hour: number;
	refs: readonly AvatarMediaRef[];
	pose: string;
	yesterdayBuild?: number;
}): { url?: string; pinned: boolean } {
	const hour = opts.day.hours[opts.hour];
	const ranged =
		opts.day.sourceUrl &&
		(opts.day.sourceFrom === undefined ||
			(opts.hour >= (opts.day.sourceFrom ?? 0) && opts.hour <= (opts.day.sourceTo ?? 23)));
	if (ranged && opts.day.sourceUrl) return { url: opts.day.sourceUrl, pinned: true };
	if (opts.day.sourcePinned && opts.day.sourceUrl) return { url: opts.day.sourceUrl, pinned: true };
	if (!hour) return { pinned: false };
	const picked = pickWeightStill(opts.refs, opts.pose, opts.yesterdayBuild, opts.day.weightTrend);
	return { url: picked?.url, pinned: false };
}

export function weekDays(weekStart: string): string[] {
	const start = new Date(`${weekStart}T00:00:00Z`);
	return Array.from({ length: 7 }, (_, i) => {
		const day = new Date(start);
		day.setUTCDate(start.getUTCDate() + i);
		return day.toISOString().slice(0, 10);
	});
}

export function shiftWeek(weekStart: string, delta: number): string {
	const start = new Date(`${weekStart}T00:00:00Z`);
	start.setUTCDate(start.getUTCDate() + delta * 7);
	return start.toISOString().slice(0, 10);
}

/** Monday of the week containing day, UTC. */
export function weekStartFor(day: string): string {
	const date = new Date(`${day}T00:00:00Z`);
	const weekday = date.getUTCDay();
	const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
	date.setUTCDate(date.getUTCDate() + mondayOffset);
	return date.toISOString().slice(0, 10);
}

/** Write one outfit, place, activity, or product onto every hour in the inclusive range. */
export function applyHourRange(day: CalendarDay, from: number, to: number, patch: Partial<CalendarHour>): CalendarDay {
	const start = Math.max(0, Math.min(from, to));
	const end = Math.min(23, Math.max(from, to));
	const hours = day.hours.map((hour, index) => {
		if (index < start || index > end) return hour;
		return { ...hour, ...patch, clothes: patch.clothes ? { ...hour.clothes, ...patch.clothes } : hour.clothes };
	});
	return { ...day, hours };
}

export function moveHour(day: CalendarDay, from: number, to: number): CalendarDay {
	const hours = day.hours.map((row) => ({ ...row }));
	const moving = hours[from] ?? emptyCalendarHour();
	hours[from] = emptyCalendarHour();
	hours[to] = moving;
	return { ...day, hours };
}
