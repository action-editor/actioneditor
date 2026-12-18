import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { checkFollowedFeed } from "@/lib/pages/shared-feed";
import { refreshSiteSettings } from "@/lib/site/settings";

/**
 * Fetches the followed install's shared page kinds (lib/pages/shared-feed.ts)
 * when the last fetch is over an hour old. For hosts that run scheduled jobs;
 * without one, opening /admin → Pages does the same.
 */
export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;
	await refreshSiteSettings();
	return Response.json(await checkFollowedFeed(request.nextUrl.host));
}
