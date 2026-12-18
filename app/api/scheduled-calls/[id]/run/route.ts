import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { ScheduleCallError } from "@/lib/mcp/scheduled-calls";
import { runScheduledCallNow } from "@/lib/mcp/scheduled-calls-edit";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 300;

/** POST: make a waiting Run later call now. */
export async function POST(_request: AppRequest, ctx: { params: Promise<{ id: string }> }) {
	const userId = readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await ctx.params;
	try {
		return Response.json(await runScheduledCallNow(getServiceSupabase(), userId, id));
	} catch (e) {
		const status = e instanceof ScheduleCallError ? e.status : 500;
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status });
	}
}
