import type { AppRequest } from "@/src/web/http";
import { avatarStillRefs, meshesFromFinishedJobs } from "@/lib/avatar/meshes";
import { AvatarAccessError, assertAvatarAccess } from "@/lib/avatar/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/** Finished character GLBs for this avatar, each tied to the photo it used. */
export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const membership = await assertAvatarAccess(supabase, avatarId, userId, "user");
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select("args, result")
			.eq("user_id", membership.avatar.user_id)
			.eq("tool", "editor_generate_mesh")
			.eq("status", "done")
			.order("created_at", { ascending: false })
			.limit(80);
		if (error) {
			return Response.json({ error: error.message }, { status: 500 });
		}
		const stills = new Set(avatarStillRefs(membership.avatar.source_images).map((row) => row.url));
		return Response.json({
			meshes: meshesFromFinishedJobs(data ?? [], avatarId, stills),
		});
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Not found" }, { status: err?.status ?? 500 });
	}
}
