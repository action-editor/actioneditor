import { NO_STORE } from "@/lib/access/http";
import { storageOffers } from "@/lib/access/store";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { boughtCreditsLeft } from "@/lib/plan/trial-credits";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { storeAccountKey } from "@/lib/source/store/account";
import { sourceStoreReady } from "@/lib/source/store/turbopuffer";
import { userBillingOf } from "@/lib/store-billing/users";
import { forgetGatewaySites } from "@/lib/store-hosting/gateway";
import { hoursIndexed, hoursKept, readStoreRates, searchesOf, type StoreRates, usageMonth } from "@/lib/store-hosting/pricing";
import { createStoreSite, replaceStoreSiteKey, storeSitesOwnedBy } from "@/lib/store-hosting/sites";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { AppRequest } from "@/src/web/http";

/** The prices a person is shown: dollars, and the free allowance. */
function shown(rates: StoreRates) {
	return {
		indexedHour: rates.indexedHourMicros / 1e6,
		keptHourMonth: rates.keptHourMonthMicros / 1e6,
		searchPerThousandPerHour: rates.searchPerThousandPerHourMicros / 1e6,
		searchFloorPerThousand: rates.searchFloorPerThousandMicros / 1e6,
		freeKeptHours: rates.freeKeptHours,
		freeSearchesPerMonth: rates.freeSearchesPerMonth,
	};
}

/**
 * /api/store/account — the signed-in person's search storage.
 *
 * GET → {
 *   account: where this site passes its search store's cost on to users
 *     (lib/store-billing), their balance, what they keep, the month's use,
 *     the prices and what is on sale; else null;
 *   hosting: where this site hosts the search store for other sites
 *     (lib/store-hosting), their own hosted sites, the prices and what is on
 *     sale; else null }.
 * POST { action: "site", name, origin? }: make their hosted site; answers its key once.
 * POST { action: "key", id }: a new key for a hosted site of theirs, shown once.
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ account: null, hosting: null, signedIn: false }, { headers: NO_STORE });
	await refreshSiteSettings();
	const settings = siteSettings();
	const db = getServiceSupabase();
	const billing = userBillingOf(settings);
	const offers = billing.on || settings.storeHosting ? await storageOffers() : [];
	let account: Record<string, unknown> | null = null;
	if (billing.on && sourceStoreReady()) {
		const key = storeAccountKey(userId);
		const [row, usage] = await Promise.all([
			db.from("store_user_accounts").select("balance_micros, stored_bytes").eq("account_key", key).maybeSingle(),
			db.from("store_user_usage").select("billed_written_bytes, queries, charged_micros").eq("account_key", key).eq("month", usageMonth(Date.now())).maybeSingle(),
		]);
		const r = (row.data ?? {}) as Record<string, unknown>;
		const u = (usage.data ?? {}) as Record<string, unknown>;
		account = {
			balance: (Number(r.balance_micros) || 0) / 1e6,
			keptHours: Number(hoursKept(Number(r.stored_bytes) || 0, billing.rates).toFixed(2)),
			month: {
				indexedHours: Number(hoursIndexed(Number(u.billed_written_bytes) || 0, billing.rates).toFixed(2)),
				searches: Math.round(searchesOf(Number(u.queries) || 0, billing.rates)),
				charged: (Number(u.charged_micros) || 0) / 1e6,
			},
			prices: shown(billing.rates),
			creditDollars: billing.creditMicros / 1e6,
			creditsLeft: billing.creditMicros > 0 ? await boughtCreditsLeft(userId) : 0,
			offers: offers.filter((o) => o.storage.account > 0).map((o) => ({ ...o, dollars: o.storage.account })),
		};
	}
	let hosting: Record<string, unknown> | null = null;
	if (settings.storeHosting) {
		const rates = readStoreRates(settings.storeHostingRates);
		const sites = await storeSitesOwnedBy(db, userId).catch(() => []);
		hosting = {
			sites: sites.map((s) => ({ id: s.id, name: s.name, origin: s.origin, keyPrefix: s.keyPrefix, balance: s.balanceMicros / 1e6, keptHours: Number(hoursKept(s.storedBytes, rates).toFixed(2)) })),
			prices: shown(rates),
			offers: offers.filter((o) => o.storage.site > 0).map((o) => ({ ...o, dollars: o.storage.site })),
		};
	}
	return Response.json({ account, hosting, signedIn: true }, { headers: NO_STORE });
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	await refreshSiteSettings();
	if (!siteSettings().storeHosting) return Response.json({ error: "This site does not host the search store for other sites." }, { status: 409 });
	const body = (await request.json().catch(() => ({}))) as { action?: unknown; name?: unknown; origin?: unknown; id?: unknown };
	const db = getServiceSupabase();
	const mine = await storeSitesOwnedBy(db, userId);
	try {
		if (body.action === "site") {
			// One hosted site for each account: what a purchase adds to is then never in question.
			if (mine.length > 0) return Response.json({ error: "Your account already has a hosted search store. Make a new key for it instead." }, { status: 409 });
			const made = await createStoreSite(db, { name: typeof body.name === "string" ? body.name : "", origin: typeof body.origin === "string" ? body.origin : "", ownerUserId: userId });
			return Response.json({ id: made.site.id, key: made.key }, { headers: NO_STORE });
		}
		if (body.action === "key") {
			const site = mine.find((s) => s.id === body.id);
			if (!site) return Response.json({ error: "Not found" }, { status: 404 });
			const made = await replaceStoreSiteKey(db, site.id);
			if (!made) return Response.json({ error: "Not found" }, { status: 404 });
			forgetGatewaySites();
			return Response.json({ id: site.id, key: made.key }, { headers: NO_STORE });
		}
	} catch (err) {
		if (err instanceof RangeError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	return Response.json({ error: "Unknown action." }, { status: 400 });
}
