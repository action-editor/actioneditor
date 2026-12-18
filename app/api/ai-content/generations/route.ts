import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listUserGenerations } from "@/lib/storyline";
import { StorylineAccessError } from "@/lib/storyline/access";

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const generations = await listUserGenerations(getServiceSupabase(), {
			userId,
			pipelineId: request.nextUrl.searchParams.get("pipelineId"),
			storylineId: request.nextUrl.searchParams.get("storylineId"),
		});
		return Response.json({ generations });
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}
