import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { forgetGatewaySites, monthInHours } from "@/lib/store-hosting/gateway";
import { MICROS_PER_DOLLAR, readStoreRates } from "@/lib/store-hosting/pricing";
import { addToStoreSiteBalance, replaceStoreSiteKey, revokeStoreSite, storeSiteUsage } from "@/lib/store-hosting/sites";
import { getServiceSupabase } from "@/lib/supabase/service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most one entry adds or takes: a typing slip should not make a site rich. */
const MAX_DOLLARS = 10_000;

/**
 * /api/site/store-sites/<id> — one hosted site. The site's owner only.
 *
 * GET: its use by month, in hours and searches.
 * POST { action: "add", dollars, note? }: add to its balance (a negative
 *   amount takes away), written to the ledger.
 * POST { action: "key" }: a new key, shown once; the old one stops working.
 * POST { action: "revoke" }: end its access. Its records are not deleted.
 */
export async function GET(request: AppRequest, ctx: { params: Promise<{ id: string }> }) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const { id } = await ctx.params;
	if (!UUID.test(id)) return Response.json({ error: "Not found" }, { status: 404 });
	await refreshSiteSettings();
	const rates = readStoreRates(siteSettings().storeHostingRates);
	const months = await storeSiteUsage(getServiceSupabase(), id);
	return Response.json(
		{
			months: months.map((m) => {
				const h = monthInHours(m, rates);
				return {
					month: m.month,
					indexedHours: Number(h.indexedHours.toFixed(2)),
					keptHourMonths: Number(h.keptHourMonths.toFixed(2)),
					searches: Math.round(h.searches),
					chargedMicros: Math.round(m.chargedMicros),
				};
			}),
		},
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function POST(request: AppRequest, ctx: { params: Promise<{ id: string }> }) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const { id } = await ctx.params;
	if (!UUID.test(id)) return Response.json({ error: "Not found" }, { status: 404 });
	const body = (await request.json().catch(() => ({}))) as { action?: unknown; dollars?: unknown; note?: unknown };
	const db = getServiceSupabase();
	const headers = { "cache-control": "no-store" };
	if (body.action === "add") {
		const dollars = Number(body.dollars);
		if (!Number.isFinite(dollars) || dollars === 0 || Math.abs(dollars) > MAX_DOLLARS) {
			return Response.json({ error: `Enter an amount up to $${MAX_DOLLARS}.` }, { status: 400 });
		}
		const balance = await addToStoreSiteBalance(db, id, {
			kind: dollars > 0 ? "grant" : "refund",
			micros: Math.round(dollars * MICROS_PER_DOLLAR),
			note: typeof body.note === "string" ? body.note.slice(0, 200) : "",
			byUserId: owner.userId,
		});
		if (balance === null) return Response.json({ error: "Not found" }, { status: 404 });
		forgetGatewaySites();
		return Response.json({ balanceMicros: Math.round(balance) }, { headers });
	}
	if (body.action === "key") {
		const made = await replaceStoreSiteKey(db, id);
		if (!made) return Response.json({ error: "Not found" }, { status: 404 });
		forgetGatewaySites();
		return Response.json({ key: made.key }, { headers });
	}
	if (body.action === "revoke") {
		if (!(await revokeStoreSite(db, id))) return Response.json({ error: "Not found" }, { status: 404 });
		forgetGatewaySites();
		return Response.json({ ok: true }, { headers });
	}
	return Response.json({ error: "Unknown action." }, { status: 400 });
}
