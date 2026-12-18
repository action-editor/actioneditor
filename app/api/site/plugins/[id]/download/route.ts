import type { AppRequest } from "@/src/web/http";
import { pluginDownload } from "@/lib/site/plugin-directory-server";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Expose-Headers": "X-Plugin-Sha256" };

/**
 * GET /api/site/plugins/:id/download?version= — an approved plugin file. Answers
 * with a redirect to a short-lived address in the site's private `plugins`
 * bucket, and the file's sha256 in `X-Plugin-Sha256`; the app checks the file
 * against the hash its link or the directory gave (lib/desktop/plugin-link.ts).
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(id)) return Response.json({ error: "No such plugin." }, { status: 404, headers: CORS });
	const version = request.nextUrl.searchParams.get("version");
	try {
		const found = await pluginDownload(id, version && version.length <= 40 ? version : null);
		if (!found) return Response.json({ error: "No such plugin." }, { status: 404, headers: CORS });
		return new Response(null, { status: 302, headers: { ...CORS, Location: found.url, "X-Plugin-Sha256": found.sha256, "Cache-Control": "no-store" } });
	} catch (err) {
		console.error("[site/plugins/download]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plugin could not be fetched." }, { status: 503, headers: CORS });
	}
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
