import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { calendarHours, moveHour, weekDays, type CalendarDay, type WeightTrend } from "@/lib/avatar/calendar";

async function userIdFromCookie(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(
	request: AppRequest,
	{ params }: { params: Promise<{ pipelineId: string }> },
) {
	const userId = await userIdFromCookie();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { pipelineId } = await params;
	const avatarId = request.nextUrl.searchParams.get("avatarId") ?? "";
	const week = request.nextUrl.searchParams.get("week") ?? "";
	if (!avatarId || !week) return Response.json({ error: "avatarId and week are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "viewer");
	} catch (e) {
		const err = e instanceof PipelineAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const days = weekDays(week);
	const { data, error } = await supabase
		.from("pipeline_avatar_calendars")
		.select("day, source_url, source_pinned, source_from, source_to, weight_trend, hours, place_id, object_ids, weather_enabled")
		.eq("pipeline_id", pipelineId)
		.eq("avatar_id", avatarId)
		.in("day", days);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const byDay = new Map((data ?? []).map((row) => [String(row.day).slice(0, 10), row]));
	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const calendarWeather = (pipeline?.generation_settings as { lookCalendarWeather?: boolean } | null)?.lookCalendarWeather === true;
	return Response.json({
		calendarWeather,
		days: days.map((day) => {
			const row = byDay.get(day);
			const trend = row?.weight_trend === "gain" || row?.weight_trend === "lose" ? row.weight_trend : "maintain";
			return {
				day,
				sourceUrl: row?.source_url ?? null,
				sourcePinned: row?.source_pinned === true,
				sourceFrom: row?.source_from ?? null,
				sourceTo: row?.source_to ?? null,
				weightTrend: trend,
				placeId: typeof row?.place_id === "string" ? row.place_id : null,
				objectIds: Array.isArray(row?.object_ids) ? row.object_ids : [],
				weatherEnabled: row?.weather_enabled === true,
				hours: calendarHours(row?.hours),
			};
		}),
	});
}

export async function PUT(
	request: AppRequest,
	{ params }: { params: Promise<{ pipelineId: string }> },
) {
	const userId = await userIdFromCookie();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { pipelineId } = await params;
	let body: {
		avatarId?: string;
		day?: CalendarDay;
		move?: { from: number; to: number };
		weightTrend?: WeightTrend;
		calendarWeather?: boolean;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const avatarId = body.avatarId ?? "";
	if (!avatarId || !body.day?.day) return Response.json({ error: "avatarId and day are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
	} catch (e) {
		const err = e instanceof PipelineAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const hours = calendarHours(body.day.hours);
	const next = body.move ? moveHour({ ...body.day, hours, weightTrend: body.day.weightTrend ?? "maintain" }, body.move.from, body.move.to) : { ...body.day, hours };
	const trend = body.weightTrend ?? next.weightTrend ?? "maintain";
	const { error } = await supabase.from("pipeline_avatar_calendars").upsert(
		{
			pipeline_id: pipelineId,
			avatar_id: avatarId,
			day: next.day,
			source_url: next.sourceUrl ?? null,
			source_pinned: next.sourcePinned === true,
			source_from: next.sourceFrom ?? null,
			source_to: next.sourceTo ?? null,
			weight_trend: trend === "gain" || trend === "lose" ? trend : "maintain",
			place_id: next.placeId ?? null,
			object_ids: next.objectIds ?? [],
			weather_enabled: next.weatherEnabled === true,
			hours: next.hours,
			updated_at: new Date().toISOString(),
		},
		{ onConflict: "pipeline_id,avatar_id,day" },
	);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (typeof body.calendarWeather === "boolean") {
		const { data: pipeline } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", pipelineId)
			.maybeSingle();
		const gen = (pipeline?.generation_settings as Record<string, unknown>) ?? {};
		await supabase
			.from("pipeline_configs")
			.update({
				generation_settings: { ...gen, lookCalendarWeather: body.calendarWeather },
				updated_at: new Date().toISOString(),
			})
			.eq("id", pipelineId);
	}
	return Response.json({ ok: true, day: { ...next, weightTrend: trend } });
}
