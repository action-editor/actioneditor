import { listDirectPosts, markReceipt, receiptById } from "@/lib/posting/receipts";
import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { ghlDeleteCountsAsCancelled } from "@/lib/ghl/schedule-decisions";
import { getServiceSupabase } from "@/lib/supabase/service";

async function requireCookieUser(): Promise<string | null> {
	const jar = await cookies();
	return readSessionCookie(jar.get(SESSION_COOKIE)?.value);
}

/**
 * GET /api/ghl/scheduled-posts?locationId=...[&status=...]
 *
 * Lists the signed-in user's scheduled posts. The query `userId` is ignored —
 * identity comes from the `ae_session` cookie.
 */
export async function GET(request: AppRequest) {
	const userId = await requireCookieUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const locationId = request.nextUrl.searchParams.get("locationId");
	const status = request.nextUrl.searchParams.get("status");

	if (!locationId) {
		return Response.json({ error: "locationId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("connection_id")
		.eq("location_id", locationId)
		.maybeSingle();

	if (!loc) return Response.json({ posts: [] });

	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("id")
		.eq("connection_id", loc.connection_id)
		.eq("user_id", userId)
		.maybeSingle();

	if (!access) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	try {
		const posts = await listDirectPosts(supabase, userId, { workspaceId: locationId, status, limit: 50 });
		return Response.json({ posts });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Could not list posts" }, { status: 500 });
	}
}

/**
 * DELETE /api/ghl/scheduled-posts?id=...
 *
 * Cancels a scheduled post owned by the signed-in cookie user.
 */
export async function DELETE(request: AppRequest) {
	const userId = await requireCookieUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const id = request.nextUrl.searchParams.get("id");

	if (!id) return Response.json({ error: "id is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const receipt = await receiptById(supabase, id, userId);
	const row = receipt ? { ghl_post_id: receipt.externalPostId, location_id: receipt.externalWorkspaceId } : null;

	if (!row) {
		return Response.json(
			{ error: "Scheduled post not found" },
			{ status: 404 },
		);
	}

	if (row.ghl_post_id && row.location_id) {
		try {
			const { ghlFetch } = await import("@/lib/ghl");
			const res = await ghlFetch(
				userId,
				row.location_id,
				`/social-media-posting/${encodeURIComponent(row.location_id)}/posts/${encodeURIComponent(row.ghl_post_id)}`,
				{ method: "DELETE" },
			);
			if (!ghlDeleteCountsAsCancelled(res.status)) {
				return Response.json(
					{ error: `HighLevel did not cancel this post (${res.status})` },
					{ status: 502 },
				);
			}
		} catch (err) {
			console.error("[scheduled-posts DELETE] GHL delete failed:", err);
			return Response.json(
				{ error: "HighLevel did not cancel this post" },
				{ status: 502 },
			);
		}
	}

	if (!(await markReceipt(supabase, id, { status: "cancelled" }))) {
		return Response.json({ error: "Cancelled in HighLevel, but could not be marked cancelled here" }, { status: 500 });
	}

	return Response.json({ ok: true });
}
