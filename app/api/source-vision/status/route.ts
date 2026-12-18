import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { readVisionPasses } from "@/lib/source/vision/enqueue";
import { listVisionStatuses } from "@/lib/source/vision/queries";
import { getServiceSupabase } from "@/lib/supabase/service";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const filesRaw = request.nextUrl.searchParams.get("files") ?? "";
	const files = filesRaw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((pair) => {
			const idx = pair.indexOf("::");
			if (idx < 0) return null;
			return { provider: pair.slice(0, idx), fileId: pair.slice(idx + 2) };
		})
		.filter((f): f is { provider: string; fileId: string } => Boolean(f));
	const supabase = getServiceSupabase();
	const [statuses, passes] = await Promise.all([
		listVisionStatuses(supabase, userId, files),
		readVisionPasses(supabase, files),
	]);
	return Response.json({
		files: statuses.map((s) => {
			const held = passes.get(`${s.provider}::${s.fileId}`);
			return held ? { ...s, passes: held } : s;
		}),
		needsWorker: !isContainerFallbackEnabled(),
	});
}
