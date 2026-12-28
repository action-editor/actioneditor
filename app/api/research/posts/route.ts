import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { postNumbers, readMarketPosts, readOwnPosts } from "@/lib/business/post-numbers";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The posts that did best, the person's own and their industry's (lib/business/post-numbers.ts).
 *
 * GET → PostNumbers
 * POST { which: "own" | "market" } → PostNumbers with `failed`, after reading them again. It takes up
 *     to a few minutes and may use the person's Apify credit.
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json(await postNumbers(getServiceSupabase(), userId));
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const which = ((await request.json().catch(() => null)) as { which?: unknown } | null)?.which;
	if (which !== "own" && which !== "market") return Response.json({ error: "Say whose posts to read." }, { status: 400 });
	const db = getServiceSupabase();
	const failed = await (which === "own" ? readOwnPosts : readMarketPosts)(db, userId);
	return Response.json({ ...(await postNumbers(db, userId)), failed });
}
