import type { AppRequest } from "@/src/web/http";
import { readPluginDirectory } from "@/lib/site/plugin-directory-server";
import { siteName } from "@/lib/site/name";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

/**
 * GET /api/site/plugins — this site's plugin directory (lib/site/plugin-directory.ts):
 * listed plugins, each with its newest approved version and that file's sha256.
 * Public, like the site manifest.
 */
export async function GET(request: AppRequest) {
	await refreshSiteSettings();
	const origin = request.nextUrl.origin;
	try {
		const directory = await readPluginDirectory({ name: siteSettings().name || siteName(), origin });
		return Response.json(directory, { headers: { ...CORS, "Cache-Control": "public, max-age=60" } });
	} catch (err) {
		console.error("[site/plugins]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plugin directory could not be read." }, { status: 503, headers: CORS });
	}
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
