import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { searchOwnMarket } from "@/lib/business/market-search";
import { studyOwnVideos } from "@/lib/business/market-videos";
import { POST_STEPS, type PostStep } from "@/lib/business/plan";
import { postNumbers, readMarketPosts, readOwnPosts } from "@/lib/business/post-numbers";
import { languageToWrite } from "@/lib/i18n/locales";
import { getServiceSupabase } from "@/lib/supabase/service";

/** Each answers the names of the accounts it could not read. */
const STEPS: Record<PostStep, (db: ReturnType<typeof getServiceSupabase>, userId: string) => Promise<string[] | void>> = { own: readOwnPosts, search: searchOwnMarket, market: readMarketPosts, videos: studyOwnVideos };

/**
 * The posts that did best, the person's own and their industry's (lib/business/post-numbers.ts).
 *
 * GET ?locale= → PostNumbers, for a page in that language
 * POST { step: one of POST_STEPS, locale } → PostNumbers with `failed`, after that step. It takes up to
 *     a few minutes and may use the person's Apify credit, and the site's Claude key.
 */
export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json(await postNumbers(getServiceSupabase(), userId, languageToWrite(new URL(request.url).searchParams.get("locale"))));
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { step?: unknown; locale?: unknown } | null;
	const step = POST_STEPS.find((s) => s === body?.step);
	if (!step) return Response.json({ error: "Say which posts to read." }, { status: 400 });
	const db = getServiceSupabase();
	const failed = (await STEPS[step](db, userId)) ?? [];
	return Response.json({ ...(await postNumbers(db, userId, languageToWrite(body?.locale))), failed });
}
