/**
 * Enqueue the current hour of an avatar look calendar. Failed jobs write no URL.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { AvatarMediaRef } from "./types";
import { parseMediaRefs } from "./types";
import {
	activityForHour,
	calendarHours,
	type CalendarDay,
	type CalendarHour,
	type CalendarStep,
	nextHourStep,
	objectIdsForHour,
	placeIdForHour,
	prepareHourSlots,
	sourceForHour,
} from "./calendar";
import { hourInTimeZone } from "../pipeline/agent/photo-time-of-day";
import { lookDayKey, lookPipelineRatios, type LookComposeJob } from "../pipeline/agent/avatar-look-slices";
import { emptyPlatePrompt } from "../pipeline/agent/look-ideas";
import { COMPOSE_SIZE_PRESETS } from "../image/compose";
import type { PipelineAgentSettings } from "../pipeline/agent/types";
import type { BulkGenerateConfig } from "../bulk-generate/types";
import { nextEditCount } from "../vision/look-measure";
import { forecastSampleForHour, parseMetSeries, type ForecastSample } from "../places/weather";
import { listPlaces } from "../places";
import { parseMediaRefs as parseObjectPhotos } from "./types";

export const CALENDAR_STEP_ARG = "__calendarStep";

export type CalendarStepArg = {
	pipelineId: string;
	avatarId: string;
	day: string;
	hour: number;
	kind: "clothes" | "background" | "compose" | "video" | "done";
	ratioId?: string;
	imageUrl?: string;
	weather?: ForecastSample;
};

function sizeFor(ratioId: string): { width: number; height: number } {
	const preset = COMPOSE_SIZE_PRESETS.find((item) => item.id === ratioId);
	return preset ? { width: preset.width, height: preset.height } : { width: 768, height: 1344 };
}

export function calendarStepFromArgs(args: Record<string, unknown> | null | undefined): CalendarStepArg | null {
	const raw = args?.[CALENDAR_STEP_ARG];
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Partial<CalendarStepArg>;
	if (!o.pipelineId || !o.avatarId || !o.day || typeof o.hour !== "number" || !o.kind) return null;
	return {
		pipelineId: o.pipelineId,
		avatarId: o.avatarId,
		day: o.day,
		hour: o.hour,
		kind: o.kind,
		ratioId: o.ratioId,
		imageUrl: o.imageUrl,
		weather:
			o.weather && typeof o.weather.time === "string" && typeof o.weather.tempC === "number"
				? o.weather
				: undefined,
	};
}

async function loadDay(
	supabase: SupabaseClient,
	pipelineId: string,
	avatarId: string,
	day: string,
): Promise<CalendarDay> {
	const { data } = await supabase
		.from("pipeline_avatar_calendars")
		.select("source_url, source_pinned, weight_trend, hours, source_from, source_to, place_id, object_ids, forecast, weather_enabled")
		.eq("pipeline_id", pipelineId)
		.eq("avatar_id", avatarId)
		.eq("day", day)
		.maybeSingle();
	const trend = data?.weight_trend === "gain" || data?.weight_trend === "lose" ? data.weight_trend : "maintain";
	return {
		day,
		sourceUrl: typeof data?.source_url === "string" ? data.source_url : undefined,
		sourcePinned: data?.source_pinned === true,
		sourceFrom: typeof data?.source_from === "number" ? data.source_from : undefined,
		sourceTo: typeof data?.source_to === "number" ? data.source_to : undefined,
		weightTrend: trend,
		weatherEnabled: data?.weather_enabled === true,
		hours: calendarHours(data?.hours),
		placeId: typeof data?.place_id === "string" ? data.place_id : undefined,
		objectIds: Array.isArray(data?.object_ids)
			? data.object_ids.filter((id: unknown): id is string => typeof id === "string")
			: undefined,
	};
}

async function saveDay(
	supabase: SupabaseClient,
	pipelineId: string,
	avatarId: string,
	day: CalendarDay,
): Promise<void> {
	await supabase.from("pipeline_avatar_calendars").upsert(
		{
			pipeline_id: pipelineId,
			avatar_id: avatarId,
			day: day.day,
			source_url: day.sourceUrl ?? null,
			source_pinned: day.sourcePinned === true,
			source_from: day.sourceFrom ?? null,
			source_to: day.sourceTo ?? null,
			weight_trend: day.weightTrend,
			weather_enabled: day.weatherEnabled === true,
			place_id: day.placeId ?? null,
			object_ids: day.objectIds ?? [],
			hours: day.hours,
			updated_at: new Date().toISOString(),
		},
		{ onConflict: "pipeline_id,avatar_id,day" },
	);
}

const MET_AGENT = "ExtensibleContent/1.0 (look-calendar)";

async function hourContext(
	supabase: SupabaseClient,
	pipelineId: string,
	avatarId: string,
	userId: string,
	day: CalendarDay,
	hourIndex: number,
): Promise<{ extras: string; sceneUrl?: string; placeLabel: string; samples: ForecastSample[] | null; weatherOn: boolean; extraImages: string[] }> {
	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const gen = (pipeline?.generation_settings as Record<string, unknown>) ?? {};
	const pipelinePlaceIds = Array.isArray(gen.placeIds)
		? gen.placeIds.filter((id): id is string => typeof id === "string")
		: [];
	const placeId = placeIdForHour(day, hourIndex, pipelinePlaceIds);
	const objectIds = objectIdsForHour(day, hourIndex);
	const bits: string[] = [];
	let sceneUrl: string | undefined;
	let placeLabel = "";
	let samples: ForecastSample[] | null = null;
	let weatherOn = gen.lookCalendarWeather === true || day.weatherEnabled === true;
	if (placeId) {
		const places = await listPlaces(supabase, userId);
		const place = places.find((row) => row.id === placeId);
		if (place) {
			bits.push(`At ${place.name}.`);
			sceneUrl = place.scenes[0]?.url;
			if (!sceneUrl && place.linkedRooms.length > 0) {
				const setIds = [...new Set(place.linkedRooms.map((link) => link.setId))];
				const { data: sets } = await supabase.from("user_sets").select("id, name, rooms").in("id", setIds);
				for (const link of place.linkedRooms) {
					const set = (sets ?? []).find((row) => row.id === link.setId);
					const rooms = Array.isArray(set?.rooms) ? (set.rooms as Array<{ id?: string; name?: string; photos?: Array<{ url?: string }> }>) : [];
					const room = rooms.find((row) => row.id === link.roomId);
					if (room?.name) bits.push(`3D room ${room.name}.`);
					const photo = room?.photos?.find((item) => typeof item.url === "string" && item.url.startsWith("http"));
					if (photo?.url) {
						sceneUrl = photo.url;
						break;
					}
				}
			}
			placeLabel = `${place.name} ${place.city ?? ""} ${place.indoor ? "indoor" : ""}`;
			samples = weatherOn ? await cachedForecast(supabase, pipelineId, avatarId, day, place) : null;
		}
	}
	const extraImages: string[] = [];
	if (objectIds.length > 0) {
		const { data: objects } = await supabase.from("user_objects").select("name, photos").in("id", objectIds);
		const names = (objects ?? [])
			.map((row) => (typeof row.name === "string" ? row.name : ""))
			.filter(Boolean);
		if (names.length) bits.push(`Promote ${names.join(", ")}.`);
		for (const row of objects ?? []) {
			const photo = parseObjectPhotos(row.photos)[0];
			if (photo?.url) extraImages.push(photo.url);
		}
	}
	return { extras: bits.join(" "), sceneUrl, placeLabel, samples, weatherOn, extraImages: extraImages.slice(0, 5) };
}

async function cachedForecast(
	supabase: SupabaseClient,
	pipelineId: string,
	avatarId: string,
	day: CalendarDay,
	place: { id: string; latitude: number | null; longitude: number | null },
): Promise<ForecastSample[] | null> {
	if (place.latitude == null || place.longitude == null) return null;
	const { data } = await supabase
		.from("pipeline_avatar_calendars")
		.select("forecast")
		.eq("pipeline_id", pipelineId)
		.eq("avatar_id", avatarId)
		.eq("day", day.day)
		.maybeSingle();
	const cached = data?.forecast as { placeId?: string; samples?: ForecastSample[] } | null;
	if (cached?.placeId === place.id && Array.isArray(cached.samples) && cached.samples.length > 0) return cached.samples;
	try {
		const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${place.latitude}&lon=${place.longitude}`;
		const res = await fetch(url, { headers: { "User-Agent": MET_AGENT, Accept: "application/json" } });
		if (!res.ok) return null;
		const samples = parseMetSeries(await res.json());
		if (samples.length === 0) return null;
		await supabase
			.from("pipeline_avatar_calendars")
			.update({ forecast: { placeId: place.id, samples } })
			.eq("pipeline_id", pipelineId)
			.eq("avatar_id", avatarId)
			.eq("day", day.day);
		return samples;
	} catch {
		return null;
	}
}

export async function runCurrentCalendarHour(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	avatarId: string;
	refs: AvatarMediaRef[];
	interests: string;
	agent: PipelineAgentSettings;
	config: BulkGenerateConfig;
	now: Date;
	extraImages?: string[];
}): Promise<{ jobIds: string[]; jobs: LookComposeJob[] }> {
	const looks = opts.agent.avatarLooks;
	if (!looks?.enabled) return { jobIds: [], jobs: [] };
	const timezone = opts.agent.timezone || "UTC";
	const dayKey = lookDayKey(opts.now, timezone);
	const hourIndex = hourInTimeZone(opts.now, timezone);
	const ratios = lookPipelineRatios(opts.config);
	let day = await loadDay(opts.supabase, opts.pipelineId, opts.avatarId, dayKey);
	const hour = prepareHourSlots(day.hours[hourIndex] ?? { backgrounds: [], composites: [], videos: [] }, ratios, looks.videosPerRun);
	const context = await hourContext(opts.supabase, opts.pipelineId, opts.avatarId, opts.userId, day, hourIndex);
	hour.activity = activityForHour(opts.interests, hour.activity, context.extras);
	if (!hour.activity.trim()) return { jobIds: [], jobs: [] };
	if (context.sceneUrl) {
		hour.backgrounds = hour.backgrounds.map((row) => (row.url ? row : { ...row, url: context.sceneUrl }));
	}
	const sample = context.samples
		? forecastSampleForHour(context.samples, day.day, hourIndex, timezone)
		: null;
	day.hours[hourIndex] = hour;
	const pose = opts.refs.find((row) => row.action && row.origin !== "generated")?.action ?? "standing";
	const source = sourceForHour({ day, hour: hourIndex, refs: opts.refs, pose });
	if (source.pinned && source.url && !day.sourceUrl) {
		day.sourceUrl = source.url;
		day.sourcePinned = true;
	}
	if (!day.sourceUrl) return { jobIds: [], jobs: [] };
	await saveDay(opts.supabase, opts.pipelineId, opts.avatarId, day);
	const photo = opts.refs.find((row) => row.url === (day.sourceUrl ?? ""));
	const step = nextHourStep({
		hour,
		sourceUrl: day.sourceUrl,
		photo,
		refs: opts.refs,
		videosPerRun: looks.videosPerRun,
	});
	if (step.kind === "done") return { jobIds: [], jobs: [] };
	const jobs = jobsForStep(
		step,
		hour,
		opts.avatarId,
		dayKey,
		hourIndex,
		ratios,
		opts.pipelineId,
		context.extraImages,
		context.weatherOn ? sample : null,
	);
	if (step.kind === "video") {
		hour.videos = hour.videos.map((row) =>
			row.ratioId === step.ratioId && !row.mp4Url ? { ...row, started: true } : row,
		);
		day.hours[hourIndex] = hour;
		await saveDay(opts.supabase, opts.pipelineId, opts.avatarId, day);
	}
	return { jobIds: [], jobs };
}

function jobsForStep(
	step: Exclude<CalendarStep, { kind: "done" }>,
	hour: CalendarHour,
	avatarId: string,
	day: string,
	hourIndex: number,
	ratios: string[],
	pipelineId: string,
	extraImages: string[] = [],
	weather: ForecastSample | null = null,
): LookComposeJob[] {
	const stamp = (job: LookComposeJob, kind: "clothes" | "background" | "compose" | "video", ratioId?: string): LookComposeJob => ({
		...job,
		calendarStep: {
			pipelineId,
			avatarId,
			day,
			hour: hourIndex,
			kind,
			ratioId,
			imageUrl: job.imageUrl,
			weather: weather ?? undefined,
		},
	});
	if (step.kind === "clothes") {
		const clothes = [hour.clothes?.top, hour.clothes?.topColor, hour.clothes?.bottom, hour.clothes?.bottomColor]
			.filter(Boolean)
			.join(" ");
		const ratioId = ratios[0] ?? "9:16";
		const size = sizeFor(ratioId);
		const job: LookComposeJob = {
			groupId: `slice_look_${avatarId.slice(0, 8)}_${day}_hour_${hourIndex}`,
			prompt: `Change only the clothes to ${clothes}. Keep the pose, body, and face from Picture 1.`,
			imageUrl: step.imageUrl,
			extraImages,
			targetKey: "CLIP_SRC",
			ratioId,
			width: size.width,
			height: size.height,
			platePrompt: "",
			reel: false,
			replacesAnchor: false,
			afterLooks: [],
		};
		return [stamp(job, "clothes", ratioId)];
	}
	if (step.kind === "background") {
		const size = sizeFor(step.ratioId);
		const idea = { activity: hour.activity ?? "", location: "", keepClothes: true };
		return [
			stamp(
				{
					groupId: `slice_look_${avatarId.slice(0, 8)}_${day}_hour_${hourIndex}_${step.ratioId.replace(":", "")}`,
					prompt: hour.activity ?? "",
					imageUrl: step.imageUrl,
					targetKey: "CLIP_SRC",
					ratioId: step.ratioId,
					width: size.width,
					height: size.height,
					platePrompt: emptyPlatePrompt(idea),
					reel: false,
					replacesAnchor: false,
					afterLooks: [],
				},
				"background",
				step.ratioId,
			),
		];
	}
	if (step.kind === "compose") {
		const size = sizeFor(step.ratioId);
		return [
			stamp(
				{
					groupId: `slice_look_${avatarId.slice(0, 8)}_${day}_hour_${hourIndex}_${step.ratioId.replace(":", "")}`,
					prompt: hour.activity ?? "",
					imageUrl: step.imageUrl,
					extraImages,
					targetKey: "CLIP_SRC",
					ratioId: step.ratioId,
					width: size.width,
					height: size.height,
					platePrompt: "",
					backgroundUrl: step.backgroundUrl,
					reel: false,
					replacesAnchor: false,
					afterLooks: [],
				},
				"compose",
				step.ratioId,
			),
		];
	}
	const size = sizeFor(step.ratioId);
	return [
		stamp(
			{
				groupId: `slice_look_${avatarId.slice(0, 8)}_${day}_reel_${hourIndex}`,
				prompt: hour.activity ?? "",
				imageUrl: step.imageUrl,
				targetKey: "CLIP_SRC",
				ratioId: step.ratioId,
				width: size.width,
				height: size.height,
				platePrompt: "",
				reel: true,
				replacesAnchor: false,
				afterLooks: [],
			},
			"video",
			step.ratioId,
		),
	];
}

export async function recordCalendarStep(opts: {
	supabase: SupabaseClient;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<boolean> {
	const step = calendarStepFromArgs(opts.args);
	if (!step) return false;
	if (opts.status !== "done") return true;
	const url = resultUrl(opts.result);
	if (!url) return true;
	const day = await loadDay(opts.supabase, step.pipelineId, step.avatarId, step.day);
	const hour = day.hours[step.hour] ?? { backgrounds: [], composites: [], videos: [] };
	if (step.weather) hour.weather = step.weather;
	if (step.kind === "background" && step.ratioId) {
		hour.backgrounds = hour.backgrounds.map((row) => (row.ratioId === step.ratioId ? { ...row, url } : row));
	} else if (step.kind === "clothes") {
		hour.clothesStillUrl = url;
		const { data } = await opts.supabase
			.from("user_avatars")
			.select("source_images")
			.eq("id", step.avatarId)
			.maybeSingle();
		const refs = parseMediaRefs(data?.source_images);
		const parent = refs.find((row) => row.url === step.imageUrl);
		const still: AvatarMediaRef = {
			url,
			origin: "generated",
			editCount: nextEditCount(parent),
			editedFrom: [step.imageUrl ?? parent?.url ?? url].filter((item) => item.startsWith("http")),
			top: hour.clothes?.top,
			bottom: hour.clothes?.bottom,
			topColor: hour.clothes?.topColor,
			bottomColor: hour.clothes?.bottomColor,
		};
		if (!refs.some((row) => row.url === url)) {
			await opts.supabase
				.from("user_avatars")
				.update({ source_images: [...refs, still] })
				.eq("id", step.avatarId);
		}
	} else if (step.kind === "compose" && step.ratioId) {
		hour.composites = hour.composites.map((row) => (row.ratioId === step.ratioId ? { ...row, url } : row));
	} else if (step.kind === "video" && step.ratioId) {
		hour.videos = hour.videos.map((row) =>
			row.ratioId === step.ratioId ? { ...row, mp4Url: url.endsWith(".mp4") ? url : row.mp4Url, started: true } : row,
		);
		hour.composites = hour.composites.map((row) =>
			row.ratioId === step.ratioId && !row.url ? { ...row, url } : row,
		);
	}
	day.hours[step.hour] = hour;
	await saveDay(opts.supabase, step.pipelineId, step.avatarId, day);
	return true;
}

function resultUrl(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const url = (result as { url?: unknown }).url;
	return typeof url === "string" ? url : "";
}

export function withCalendarStep(args: Record<string, unknown>, step: CalendarStepArg): Record<string, unknown> {
	return { ...args, [CALENDAR_STEP_ARG]: step };
}
