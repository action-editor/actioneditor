import type { AppRequest } from "@/src/web/http";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { gatewayData } from "@/lib/store-hosting/data";
import { handleStoreGateway } from "@/lib/store-hosting/gateway";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

/**
 * /api/store-gateway/v2/namespaces/<name>[/query|/metadata] and /status
 *
 * The hosted search store (lib/store-hosting/gateway.ts): another install's
 * store requests, kept in namespaces of its own in this site's turbopuffer
 * and charged to its prepaid balance. 404 unless hosting is switched on here
 * (/admin → Site) and this site has a turbopuffer key; 401 without a site
 * key made here; 402 when the site's balance is used up.
 */
async function handle(request: AppRequest, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
	await refreshSiteSettings();
	const settings = siteSettings();
	const segments = (await ctx.params).path ?? [];
	return handleStoreGateway(request, segments, {
		data: gatewayData(getServiceSupabase()),
		hosting: { on: settings.storeHosting, rates: settings.storeHostingRates },
	});
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
