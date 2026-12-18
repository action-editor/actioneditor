import type { AppRequest } from "@/src/web/http";
import { buildSharedFeed } from "@/lib/pages/shared-feed";
import { refreshSiteSettings } from "@/lib/site/settings";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

/**
 * GET /.well-known/action-editor/shared — this install's saved page kinds, for
 * installs that follow it (lib/pages/shared-feed.ts). Public; empty when the
 * owner switched sharing off. Product ids are never included.
 */
export async function GET(request: AppRequest) {
	await refreshSiteSettings();
	return Response.json(await buildSharedFeed(request.nextUrl.host), {
		headers: { ...CORS, "Cache-Control": "public, max-age=300" },
	});
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
