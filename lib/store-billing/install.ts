/**
 * lib/store-billing/install.ts — the per-user search storage billing wired
 * to this site: its settings, its database, its store and its credits.
 * The server entry calls `installStoreBilling()` once and wraps every
 * request in `withStoreBilling`. Server only.
 */

import { boughtCreditsLeft, consumeBoughtCredit, SEARCH_STORAGE_BUCKET } from "@/lib/plan/trial-credits";
import { siteSettings } from "@/lib/site/settings";
import { setStoreMeter } from "@/lib/source/store/account";
import { storeRequest } from "@/lib/source/store/turbopuffer";
import { getServiceSupabase } from "@/lib/supabase/service";
import { countStoreUse, flushStoreUse, gatheredStoreUse, gatherStoreUse, measureUserStored, refuseUserStore, type UserBillingDeps, userBillingOf } from "./users";

/** Use that arrives after a request's charge (records written once the reply has gone) is charged this long after it. */
const LATE_USE_MS = 3_000;

export const storeBillingDeps: UserBillingDeps = {
	db: () => getServiceSupabase(),
	billing: () => userBillingOf(siteSettings()),
	measure: (account) => measureUserStored(account, async (name) => (await storeRequest(name, "/metadata", undefined, { method: "GET", failFast: false })).json),
	hasCredit: async (userId) => (await boughtCreditsLeft(userId)) > 0,
	takeCredit: async (userId) => (await consumeBoughtCredit(userId, SEARCH_STORAGE_BUCKET, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, { supabase: getServiceSupabase() })).granted,
};

/** Tell the store to ask and report here. Nothing is asked or counted while the site pays (storeBilling "site"). */
export function installStoreBilling(): void {
	setStoreMeter({
		refuse: (who, kind) => refuseUserStore(who, kind, storeBillingDeps),
		used: (use) => {
			countStoreUse(use, storeBillingDeps);
			const held = gatheredStoreUse();
			// After the request's own charge: one more, a little later, for what keeps arriving.
			if (held?.charged && !held.late) {
				held.late = true;
				const later = new Promise<void>((done) => setTimeout(done, LATE_USE_MS)).then(async () => {
					held.late = false;
					await flushStoreUse(held, storeBillingDeps);
				});
				if (held.keepAlive) held.keepAlive(later);
				else void later.catch(() => {});
			}
		},
	});
}

/**
 * Run one web request with its store use gathered, and charge it once the
 * reply is made. `keepAlive` is the host's waitUntil, so the charge is not
 * cut off when the reply goes; without one the charge is awaited.
 */
export async function withStoreBilling<T>(run: () => Promise<T>, keepAlive?: (work: Promise<unknown>) => void): Promise<T> {
	if (!userBillingOf(siteSettings()).on) return run();
	return gatherStoreUse(async () => {
		const held = gatheredStoreUse();
		if (held) held.keepAlive = keepAlive;
		try {
			return await run();
		} finally {
			if (held) {
				const charge = flushStoreUse(held, storeBillingDeps).finally(() => {
					held.charged = true;
				});
				if (keepAlive) keepAlive(charge);
				else await charge;
			}
		}
	});
}

/**
 * Where this person's card meaning vectors are kept: the site's place
 * (lib/source/store/records-hooks.ts cardMeaningPlace), except that someone
 * whose search storage is used up is treated as on a site with no store:
 * their browser keeps and searches them.
 */
export async function cardMeaningPlaceFor(userId: string, kind: "read" | "write", place: "store" | "browser" | "off"): Promise<"store" | "browser" | "off"> {
	if (place !== "store") return place;
	const { storeAccountKey } = await import("@/lib/source/store/account");
	return (await refuseUserStore({ account: storeAccountKey(userId), userId }, kind, storeBillingDeps)) ? "browser" : "store";
}
