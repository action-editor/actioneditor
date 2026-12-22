import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { hoursKept, readStoreRates } from "@/lib/store-hosting/pricing";
import { createStoreSite, listStoreSites } from "@/lib/store-hosting/sites";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /api/site/store-sites — the installs that use this site's hosted search
 * store (lib/store-hosting). The site's owner only.
 *
 * GET: every site with its balance and what it keeps, and the rates.
 * POST { name, origin? }: make a site; answers its key once.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	await refreshSiteSettings();
	const settings = siteSettings();
	const rates = readStoreRates(settings.storeHostingRates);
	const sites = await listStoreSites(getServiceSupabase());
	return Response.json(
		{
			on: settings.storeHosting,
			hasKey: Boolean(process.env.TURBOPUFFER_API_KEY?.trim()),
			rates,
			sites: sites.map((s) => ({
				id: s.id,
				name: s.name,
				origin: s.origin,
				keyPrefix: s.keyPrefix,
				balanceMicros: Math.round(s.balanceMicros),
				keptHours: Number(hoursKept(s.storedBytes, rates).toFixed(2)),
				measuredAt: s.storedAt ? new Date(s.storedAt).toISOString() : null,
				createdAt: s.createdAt,
				revokedAt: s.revokedAt,
			})),
		},
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => ({}))) as { name?: unknown; origin?: unknown };
	try {
		const made = await createStoreSite(getServiceSupabase(), {
			name: typeof body.name === "string" ? body.name : "",
			origin: typeof body.origin === "string" ? body.origin : "",
		});
		return Response.json({ id: made.site.id, name: made.site.name, key: made.key }, { headers: { "cache-control": "no-store" } });
	} catch (err) {
		if (err instanceof RangeError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
}
