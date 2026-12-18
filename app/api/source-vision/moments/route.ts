import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { listMoments } from "@/lib/source/vision/moments";
import { jobHoldingFile } from "@/lib/source/vision/persist";
import { momentsResumeSince } from "@/lib/source/vision/reindex";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 30;

/**
 * GET /api/source-vision/moments?provider=…&fileId=…&model=…
 *
 * The moments already saved for a library file, so a tab's scene timeline
 * (media_understand with `file`) or moments pass (source_index_moments)
 * resumes instead of describing every time again. The caller is the
 * signed-in user, and the read is answered only while one of their running
 * index, moments or media_understand jobs holds the file, as for the persist
 * route beside this one. `model` narrows to one model's moments.
 *
 * 200 { ok: true, moments: MomentRow[] } (time order); 400 without provider
 * or fileId; 401 signed out; 409 when no running job holds the file.
 */

/** Running jobs whose files the caller may read moments for. */
const MOMENT_HOLDERS = ["source_index_vision", "source_index_moments", "media_understand"];

export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	const model = (params.get("model") ?? "").trim();
	if (!provider || !fileId) {
		return Response.json({ error: "provider and fileId required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	const { data: jobs } = await supabase
		.from("mcp_jobs")
		.select("tool, args, created_at")
		.eq("user_id", userId)
		.in("tool", MOMENT_HOLDERS)
		.eq("status", "running");
	if (!jobHoldingFile(jobs ?? [], provider, fileId, MOMENT_HOLDERS)) {
		return Response.json({ ok: false, error: "no running job holds this file" }, { status: 409 });
	}
	try {
		const holding = (jobs ?? []).filter((job) => jobHoldingFile([job], provider, fileId, MOMENT_HOLDERS));
		const since = holding.map(momentsResumeSince).find((at) => at !== null);
		const moments = await listMoments(supabase, {
			provider,
			fileId,
			...(model ? { model } : {}),
			...(since ? { createdSince: since } : {}),
		});
		return Response.json({ ok: true, moments });
	} catch (e) {
		console.warn("[source-vision/moments] read failed", e);
		return Response.json({ ok: false, error: "moments read failed" }, { status: 500 });
	}
}
