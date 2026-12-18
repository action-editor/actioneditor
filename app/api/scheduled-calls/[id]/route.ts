import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { ScheduleCallError } from "@/lib/mcp/scheduled-calls";
import { cancelScheduledCall, updateScheduledCall } from "@/lib/mcp/scheduled-calls-edit";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * One Run later call (lib/mcp/scheduled-calls.ts), the caller's own.
 * PATCH { scheduledFor?, args?, paused?, runOn? } changes it while it waits
 * (paused: true holds it, false lets it run at its time again; runOn is where
 * this one call runs, lib/mcp/scheduled-run-on.ts); DELETE cancels it.
 */

function failure(e: unknown) {
	const status = e instanceof ScheduleCallError ? e.status : 500;
	return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status });
}

export async function PATCH(request: AppRequest, ctx: { params: Promise<{ id: string }> }) {
	const userId = readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await ctx.params;
	let body: { scheduledFor?: unknown; args?: unknown; paused?: unknown; runOn?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	try {
		const call = await updateScheduledCall(getServiceSupabase(), userId, id, body);
		return Response.json({ call });
	} catch (e) {
		return failure(e);
	}
}

export async function DELETE(_request: AppRequest, ctx: { params: Promise<{ id: string }> }) {
	const userId = readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await ctx.params;
	try {
		await cancelScheduledCall(getServiceSupabase(), userId, id);
		return Response.json({ ok: true });
	} catch (e) {
		return failure(e);
	}
}
