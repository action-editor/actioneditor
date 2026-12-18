import { readSiteBlocklist } from "@/lib/site/plugin-review-server";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

/**
 * GET /api/site/plugins/blocklist — this site's own plugin block list, in the
 * form of Action Editor's (lib/desktop/plugin-blocklist.ts): the plugins its
 * owner blocked. Public, like the directory.
 */
export async function GET() {
	try {
		return Response.json(await readSiteBlocklist(), { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
	} catch (err) {
		console.error("[site/plugins/blocklist]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The block list could not be read." }, { status: 503, headers: CORS });
	}
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
