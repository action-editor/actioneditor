import type { AppRequest } from "@/src/web/http";
import { callerKey, forwardToSupabase, gatewayRunsSetupSql, gatewayUpstreamPath } from "@/lib/dev-site/gateway";
import { checkDevSiteKey } from "@/lib/dev-site/key";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

export const maxDuration = 300;

/**
 * /api/dev-site/gateway/<rest|auth|storage>/v1/…
 *
 * Local development against this site (docs/local-development.md): passes a
 * database, sign-in or storage call from the owner's own computer to this
 * site's Supabase, with this site's key in place of the caller's.
 *
 * Closed unless the owner switched local development on (/admin → Site) and
 * the request carries the site's current local development key
 * (lib/dev-site/key.ts): 404 while it is off, so the route does not show on a
 * site that never used it, and 401 for any other key. A key that works is as
 * powerful as the database key until it expires or is replaced, except that
 * it runs database updates (the setup function, lib/dev-site/database.ts)
 * only when the owner allowed that too.
 */
async function handle(request: AppRequest, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
	await refreshSiteSettings();
	const settings = siteSettings();
	if (!settings.localDevelopment || !settings.localDevelopmentKeyId) {
		return Response.json({ error: "Not found" }, { status: 404 });
	}
	const check = checkDevSiteKey(callerKey(request.headers), {
		secret: process.env.GHL_SHARED_SECRET,
		acceptedKeyId: settings.localDevelopmentKeyId,
	});
	if (!check.ok) {
		const error =
			check.reason === "expired"
				? "This local development key has expired. Create a new one on the site page."
				: check.reason === "replaced"
					? "A newer local development key replaced this one."
					: "Not a local development key of this site.";
		return Response.json({ error, code: `dev_key_${check.reason}` }, { status: 401 });
	}
	const segments = (await ctx.params).path ?? [];
	const upstreamPath = gatewayUpstreamPath(segments);
	if (upstreamPath && gatewayRunsSetupSql(segments) && !settings.localDevelopmentDatabase) {
		return Response.json(
			{ error: "This site does not let a local development key update its database.", code: "dev_database_off" },
			{ status: 403 },
		);
	}
	if (!upstreamPath) return Response.json({ error: "The gateway serves rest/v1, auth/v1 and storage/v1 only." }, { status: 404 });
	const supabaseUrl = process.env.PUBLIC_SUPABASE_URL?.trim() || process.env.SUPABASE_URL?.trim();
	const serviceKey = serviceRoleKey();
	if (!supabaseUrl || !serviceKey) return Response.json({ error: "This site has no database configured." }, { status: 503 });
	try {
		return await forwardToSupabase({ request, supabaseUrl, serviceKey, upstreamPath });
	} catch (err) {
		return Response.json({ error: `The site could not reach its database: ${err instanceof Error ? err.message : String(err)}` }, { status: 502 });
	}
}

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
