import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { resolvePipelineQueueActor, PipelineAccessError } from "@/lib/pipeline/access";
import { savePostingRules } from "@/lib/social/posting-rules-save";
import {
	PostingScheduleError,
	readPostingSchedule,
	savePipelinePostingSchedule,
} from "@/lib/social/posting-schedule";

/**
 * Posting schedule API
 *
 * GET  /api/posting-rules?pipelineId=...
 * PUT  /api/posting-rules
 *
 * With a pipeline, the schedule is its Auto post times (Publish → Publish
 * settings, `agent.posting`); while those are empty, GET answers from the legacy
 * posting_rules rows and says so in `source` ("legacy_pipeline" /
 * "legacy_default"), so Auto post can pre-fill from them. Without a pipeline it
 * is the owner's legacy default row. Rows belong to the caller, or to the
 * owner of a pipeline shared with them. An `experienceId` a stale client still
 * sends is ignored.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const pipelineId = request.nextUrl.searchParams.get("pipelineId") || null;

	const supabase = getServiceSupabase();

	// Share-aware scope: rules for a shared pipeline live under the owner.
	let effectiveUserId = userId;
	if (pipelineId) {
		try {
			const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "viewer");
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	const found = await readPostingSchedule(supabase, effectiveUserId, pipelineId);
	if (found) {
		const { source, ...rules } = found;
		return Response.json({ rules, source });
	}
	return Response.json({
		rules: {
			posts_per_day: 2,
			time_slots: ["10:00", "15:00"],
			timezone: "America/New_York",
			active_days: [1, 2, 3, 4, 5],
		},
		source: "none",
	});
}

export async function PUT(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const pipelineId = (body.pipelineId as string) || null;
	const postsPerDay = typeof body.posts_per_day === "number" ? Math.max(1, Math.min(10, body.posts_per_day)) : 2;
	const timeSlots = Array.isArray(body.time_slots) ? body.time_slots.filter((s: unknown) => typeof s === "string" && /^\d{2}:\d{2}$/.test(s as string)) : ["10:00", "15:00"];
	const timezone = typeof body.timezone === "string" ? body.timezone : "America/New_York";
	const activeDays = Array.isArray(body.active_days) ? body.active_days.filter((d: unknown) => typeof d === "number" && d >= 0 && d <= 6) : [1, 2, 3, 4, 5];

	if (timeSlots.length === 0) {
		return Response.json({ error: "At least one time slot required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Share-aware scope: only an editor may write a shared pipeline's rules,
	// and they're stored under the owner.
	let effectiveUserId = userId;
	if (pipelineId) {
		try {
			const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "editor");
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	if (pipelineId) {
		try {
			const rules = await savePipelinePostingSchedule(supabase, pipelineId, {
				timeSlots: [...timeSlots].sort().slice(0, postsPerDay),
				timezone,
				activeDays,
			});
			return Response.json({ rules, source: "pipeline" });
		} catch (e) {
			if (e instanceof PostingScheduleError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	const { data, error } = await savePostingRules(supabase, {
		user_id: effectiveUserId,
		pipeline_id: null,
		posts_per_day: postsPerDay,
		time_slots: timeSlots,
		timezone,
		active_days: activeDays,
	});

	if (error || !data) {
		return Response.json({ error: error?.message || "Could not save posting rules" }, { status: 500 });
	}

	return Response.json({ rules: data, source: "legacy_default" });
}
