import type { AppRequest } from "@/src/web/http";
import { LANES } from "@/lib/mcp/job-lanes";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { cloudSoldNow, refreshSiteSettings, SiteSettingError, saveSiteSettings, siteSettings } from "@/lib/site/settings";

/**
 * The site's own settings, for its owner (lib/site/settings.ts).
 *
 * GET — { settings, lanes, sharedLocationFromEnv, cloudOnSale }: the settings,
 *   every lane the backend can serve, whether `GHL_SHARED_LOCATION_ID`
 *   overrides the shared location setting, and whether a plan with cloud
 *   processing is on sale (what "auto" Cloud GPU reads, lib/site/site-gpu.ts).
 * PUT { <name>: <value>, … } — saves the given settings; 400 on a bad value.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	await refreshSiteSettings({ force: true });
	return Response.json({
		settings: siteSettings(),
		lanes: LANES,
		sharedLocationFromEnv: Boolean(process.env.GHL_SHARED_LOCATION_ID?.trim()),
		cloudOnSale: cloudSoldNow(),
	});
}

export async function PUT(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "Send a JSON object of settings." }, { status: 400 });
	}
	try {
		const settings = await saveSiteSettings(body, { userId: owner.userId });
		return Response.json({ settings });
	} catch (err) {
		if (err instanceof SiteSettingError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}
