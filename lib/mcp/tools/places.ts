/**
 * Places library and look-calendar week reads. These do not start a render.
 */

import { calendarHours, shiftWeek, weekDays, weekStartFor, type CalendarDay } from "@/lib/avatar/calendar";
import { createPlace, listPlaces, parseScenes } from "@/lib/places";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import type { McpToolContext, ToolDef } from "../types";
import { McpToolError, optString, reqString } from "../types";

function accessErr(e: unknown): never {
	if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
	throw e;
}

async function loadWeek(ctx: McpToolContext, pipelineId: string, avatarId: string, week: string): Promise<CalendarDay[]> {
	const days = weekDays(week);
	const { data, error } = await ctx.supabase
		.from("pipeline_avatar_calendars")
		.select("day, source_url, source_pinned, weight_trend, hours, place_id, object_ids")
		.eq("pipeline_id", pipelineId)
		.eq("avatar_id", avatarId)
		.in("day", days);
	if (error) throw new McpToolError(error.message, 500);
	const byDay = new Map((data ?? []).map((row) => [String(row.day).slice(0, 10), row]));
	return days.map((day) => {
		const row = byDay.get(day);
		const trend = row?.weight_trend === "gain" || row?.weight_trend === "lose" ? row.weight_trend : "maintain";
		return {
			day,
			sourceUrl: typeof row?.source_url === "string" ? row.source_url : undefined,
			sourcePinned: row?.source_pinned === true,
			weightTrend: trend,
			placeId: typeof row?.place_id === "string" ? row.place_id : undefined,
			objectIds: Array.isArray(row?.object_ids)
				? row.object_ids.filter((id): id is string => typeof id === "string")
				: undefined,
			hours: calendarHours(row?.hours),
		};
	});
}

export const placeTools: ToolDef[] = [
	{
		name: "place_list",
		description: "List places you own (name, address, coordinates, scene stills).",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: { type: "object", properties: { places: { type: "array" } }, required: ["places"] },
		async handler(_args, ctx) {
			const places = await listPlaces(ctx.supabase, ctx.userId);
			return { places };
		},
	},
	{
		name: "place_create",
		description:
			"Create a place. Address or city is geocoded once and stored. scenes are http image URLs. indoor true keeps weather from changing clothes.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				address: { type: "string" },
				city: { type: "string" },
				indoor: { type: "boolean" },
				scenes: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["name"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, place: { type: "object" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				const place = await createPlace(ctx.supabase, ctx.userId, {
					name: reqString(args, "name"),
					address: optString(args, "address"),
					city: optString(args, "city"),
					indoor: args.indoor === true,
					scenes: parseScenes(args.scenes),
				});
				return { ok: true, place };
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : "Could not create place", 500);
			}
		},
	},
	{
		name: "pipeline_set_places",
		description:
			"Set the place ids selected on this pipeline. Generate Ideas uses them when a calendar hour has no place of its own. Does not start a render.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				placeIds: { type: "array", items: { type: "string" } },
			},
			required: ["pipelineId", "placeIds"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, placeIds: { type: "array" } }, required: ["ok"] },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
			} catch (e) {
				accessErr(e);
			}
			const placeIds = Array.isArray(args.placeIds)
				? args.placeIds.filter((id): id is string => typeof id === "string" && id.length > 0)
				: [];
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: { ...gen, placeIds },
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, placeIds };
		},
	},
	{
		name: "calendar_get_week",
		description:
			"Read one avatar's look calendar week. week is a Monday YYYY-MM-DD. Omit it for the current week. Includes past and future weeks. Does not start a render.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				avatarId: { type: "string" },
				week: { type: "string", description: "Monday YYYY-MM-DD. Omit for this week." },
			},
			required: ["pipelineId", "avatarId"],
		},
		outputSchema: { type: "object", properties: { week: { type: "string" }, days: { type: "array" } }, required: ["week", "days"] },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "viewer");
			} catch (e) {
				accessErr(e);
			}
			const week = weekStartFor(optString(args, "week") || new Date().toISOString().slice(0, 10));
			const days = await loadWeek(ctx, pipelineId, reqString(args, "avatarId"), week);
			return { week, days };
		},
	},
	{
		name: "calendar_set_day",
		description:
			"Write one calendar day or one hour: source photo, placeId, objectIds, clothes, activity. fromHour/toHour apply the place and objects across that window. Does not start a render.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				avatarId: { type: "string" },
				day: { type: "string" },
				hour: { type: "number" },
				fromHour: { type: "number" },
				toHour: { type: "number" },
				sourceUrl: { type: "string" },
				placeId: { type: "string" },
				objectIds: { type: "array", items: { type: "string" } },
				activity: { type: "string" },
				clothesTop: { type: "string" },
			},
			required: ["pipelineId", "avatarId", "day"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
			} catch (e) {
				accessErr(e);
			}
			const avatarId = reqString(args, "avatarId");
			const day = reqString(args, "day").slice(0, 10);
			const existing = await loadWeek(ctx, pipelineId, avatarId, weekStartFor(day));
			const current = existing.find((row) => row.day === day) ?? {
				day,
				weightTrend: "maintain" as const,
				hours: calendarHours([]),
			};
			const hour = typeof args.hour === "number" ? args.hour : null;
			const objectIds = Array.isArray(args.objectIds)
				? args.objectIds.filter((id): id is string => typeof id === "string")
				: undefined;
			if (hour != null && hour >= 0 && hour <= 23) {
				const slot = current.hours[hour] ?? { backgrounds: [], composites: [], videos: [] };
				if (typeof args.activity === "string") slot.activity = args.activity;
				if (typeof args.placeId === "string") slot.placeId = args.placeId;
				if (objectIds) slot.objectIds = objectIds;
				if (typeof args.clothesTop === "string") slot.clothes = { ...slot.clothes, top: args.clothesTop };
				current.hours[hour] = slot;
			} else {
				if (typeof args.sourceUrl === "string") {
					current.sourceUrl = args.sourceUrl;
					current.sourcePinned = true;
				}
				if (typeof args.placeId === "string") current.placeId = args.placeId;
				if (typeof args.fromHour === "number") current.placeFrom = args.fromHour;
				if (typeof args.toHour === "number") current.placeTo = args.toHour;
				if (objectIds) current.objectIds = objectIds;
			}
			const { error } = await ctx.supabase.from("pipeline_avatar_calendars").upsert(
				{
					pipeline_id: pipelineId,
					avatar_id: avatarId,
					day,
					source_url: current.sourceUrl ?? null,
					source_pinned: current.sourcePinned === true,
					place_id: current.placeId ?? null,
					object_ids: current.objectIds ?? [],
					weight_trend: current.weightTrend,
					hours: current.hours,
					updated_at: new Date().toISOString(),
				},
				{ onConflict: "pipeline_id,avatar_id,day" },
			);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "calendar_shift_week",
		description: "Return the Monday of the week delta weeks from the given Monday. Positive is the future.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				week: { type: "string" },
				delta: { type: "number" },
			},
			required: ["week", "delta"],
		},
		outputSchema: { type: "object", properties: { week: { type: "string" } }, required: ["week"] },
		async handler(args) {
			const delta = typeof args.delta === "number" ? args.delta : 0;
			return { week: shiftWeek(weekStartFor(reqString(args, "week")), delta) };
		},
	},
];
