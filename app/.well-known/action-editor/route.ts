import type { AppRequest } from "@/src/web/http";
import { buildSiteManifest } from "@/lib/site/manifest";
import { refreshSiteSettings } from "@/lib/site/settings";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

/** GET /.well-known/action-editor — what this site is and offers (lib/site/manifest.ts). Public. */
export async function GET(request: AppRequest) {
	await refreshSiteSettings();
	return Response.json(buildSiteManifest({ origin: request.nextUrl.origin }), {
		headers: { ...CORS, "Cache-Control": "public, max-age=60" },
	});
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
