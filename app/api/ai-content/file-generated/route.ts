import type { AppRequest } from "@/src/web/http";
import { refileGeneratedJob } from "@/lib/storage/generated-save-to";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * POST /api/ai-content/file-generated
 *
 * Put a finished Generate Image / Compose job's pictures into a My Files
 * folder, when the first try did not get them there. Nothing is removed until
 * the folder copy is listed in the folder (lib/storage/generated-save-to.ts).
 *
 * Body: { jobId, folderId? } — folderId defaults to the one the job started with.
 * Response: { savedTo: { provider, folderId, status, error? }, kept: [{ url, mediaId }] }
 * — the urls change when the pictures move, and the old ones stop loading.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { jobId?: unknown; folderId?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
	if (!jobId) return Response.json({ error: "jobId is required" }, { status: 400 });

	try {
		const filed = await refileGeneratedJob({
			supabase: getServiceSupabase(),
			userId,
			jobId,
			folderId: typeof body.folderId === "string" ? body.folderId : null,
		});
		return Response.json(filed);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Could not file it" },
			{ status: 400 },
		);
	}
}
