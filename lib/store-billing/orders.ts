/**
 * lib/store-billing/orders.ts — a paid order of a product that adds search
 * storage (access_products.store_dollars / store_site_dollars) adds to the
 * balance it names:
 *
 *   - store_dollars: the buyer's own search storage on this site
 *     (./users.ts), used when the site passes its store's cost on to users;
 *   - store_site_dollars: the buyer's hosted search store
 *     (lib/store-hosting), the one they made on this site for their own
 *     site. A buyer with none is given one, and makes its key afterwards.
 *
 * Called on every delivery of a paid order (lib/payments reportOrder): the
 * ledger's `ref` is the order's id, so the same order adds once however
 * often its payment is confirmed. An order refunded or disputed takes the
 * same amount away again, once, under `reversal:<order id>`; a balance may
 * go below zero by it. A dispute won back is not added again here.
 *
 * Never throws: a failure is logged, and the next delivery of the order
 * (a webhook, the buyer's return) adds what was missed.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { accessProductUuid } from "@/lib/access/types";
import { productStorage } from "@/lib/access/store";
import { storeAccountKey } from "@/lib/source/store/account";
import { forgetGatewaySites } from "@/lib/store-hosting/gateway";
import { MICROS_PER_DOLLAR } from "@/lib/store-hosting/pricing";
import { addToStoreSiteBalance, createStoreSite, storeSitesOwnedBy } from "@/lib/store-hosting/sites";
import { addToUserStoreBalance, ensureUserStoreAccount } from "./users";

export interface StorageOrder {
	id: string;
	userId: string;
	productId: string;
	/** The order is paid and not reversed. */
	paid: boolean;
	/** The order was paid and has been refunded or disputed. */
	reversed: boolean;
}

export async function applyStorageOrder(supabase: SupabaseClient, order: StorageOrder): Promise<void> {
	if (!order.paid && !order.reversed) return;
	try {
		const uuid = accessProductUuid(order.productId);
		if (!uuid) return;
		const adds = (await productStorage([uuid])).get(uuid.toLowerCase());
		if (!adds || adds.account + adds.site <= 0) return;
		const sign = order.reversed ? -1 : 1;
		const ref = order.reversed ? `reversal:${order.id}` : order.id;
		const note = order.reversed ? "order reversed" : "order paid";
		if (adds.account > 0) {
			const account = storeAccountKey(order.userId);
			await ensureUserStoreAccount(supabase, account, order.userId);
			await addToUserStoreBalance(supabase, account, {
				kind: order.reversed ? "refund" : "purchase",
				micros: sign * Math.round(adds.account * MICROS_PER_DOLLAR),
				note,
				ref: `account:${ref}`,
				byUserId: order.userId,
			});
		}
		if (adds.site > 0) {
			let [site] = await storeSitesOwnedBy(supabase, order.userId);
			// A reversal of an order that added to no site has nothing to take from.
			if (!site && order.reversed) return;
			if (!site) site = (await createStoreSite(supabase, { name: "My site", ownerUserId: order.userId })).site;
			await addToStoreSiteBalance(supabase, site.id, {
				kind: order.reversed ? "refund" : "topup",
				micros: sign * Math.round(adds.site * MICROS_PER_DOLLAR),
				note,
				ref: `site:${ref}`,
				byUserId: order.userId,
			});
			forgetGatewaySites();
		}
	} catch (e) {
		console.warn(`[store-billing] order ${order.id}: its search storage was not added: ${e instanceof Error ? e.message : String(e)}`);
	}
}
