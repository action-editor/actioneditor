import { appOrigin } from "@/lib/site/app-origin";
import { projectBlocklist } from "@/lib/site/project-blocklist";
import { isProjectHome } from "@/lib/site/project-home";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

/**
 * GET /desktop/plugin-blocklist.json — the Action Editor project's plugin block list
 * (lib/desktop/plugin-blocklist.ts), on every site at its own address. Public: pages of sites on an
 * older version read it from the project's site.
 */
export async function GET(request: Request) {
	return Response.json(await projectBlocklist(isProjectHome(appOrigin({ request }))), { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
}

export function OPTIONS() {
	return new Response(null, { status: 204, headers: CORS });
}
