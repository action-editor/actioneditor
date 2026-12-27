import { after, type AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { cancelReceipt } from "@/lib/posting/queue";
import { listDirectPosts, receiptById } from "@/lib/posting/receipts";
import { settleOpenReceipts } from "@/lib/posting/settle";
import { toPlannerPost } from "@/lib/posting/planner-targets";
import { getServiceSupabase } from "@/lib/supabase/service";

/** The list waits this long for the services' answers; later ones show the next time it opens. */
const SETTLE_WAIT_MS = 5_000;

/**
 * Everything sent to a posting service for the signed-in person, newest
 * first: pipeline posts, posts from the composer, the board and the MCP tools,
 * with what each service answered (publish_receipts). The History tab of the
 * Upcoming bar reads it.
 *
 * Opening it asks the services that report back (Upload-Post) what became of
 * this person's unfinished posts. Nothing else asks, so a failure shows here first.
 *
 * GET ?limit= — { posts: SocialPlannerPost[] } (at most 100).
 * DELETE ?id= — cancel a scheduled post at its service. Closed only when the
 *   service confirms it is gone, or never had it.
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const limit = Math.min(100, Math.max(1, Number(request.nextUrl.searchParams.get("limit")) || 50));
	const supabase = getServiceSupabase();
	const settling = settleOpenReceipts(supabase, session.internalUserId).catch((e) => {
		console.error("[posting] could not check unfinished posts:", e instanceof Error ? e.message : e);
	});
	after(() => settling);
	await Promise.race([settling, new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS))]);
	const rows = await listDirectPosts(supabase, session.internalUserId, { limit }).catch(() => []);
	return Response.json({ posts: rows.map(toPlannerPost) });
}

export async function DELETE(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const id = request.nextUrl.searchParams.get("id") ?? "";
	if (!id) return Response.json({ error: "Missing id" }, { status: 400 });
	const supabase = getServiceSupabase();
	const receipt = await receiptById(supabase, id, session.internalUserId);
	if (!receipt) return Response.json({ error: "Post not found." }, { status: 404 });
	if (receipt.status === "published" || receipt.status === "cancelled") {
		return Response.json({ error: receipt.status === "published" ? "This post already went out." : "Already cancelled." }, { status: 409 });
	}
	const outcome = await cancelReceipt(supabase, receipt);
	if (outcome === "out") return Response.json({ error: "This post already went out." }, { status: 409 });
	if (outcome === "live") {
		return Response.json({ error: "The service did not cancel this post, so it may still go out." }, { status: 502 });
	}
	return Response.json({ ok: true });
}
