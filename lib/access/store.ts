/**
 * Who holds which access product, what is offered next to a locked lesson or
 * board, and what checkout charges for one. Server only.
 *
 * Access is read, never stored: a person holds a product while a payment row
 * for `access_<id>` grants it (an order paid and not refunded; a subscription
 * paid, or cancelled but still in its paid month, or in its grace days after a
 * failed renewal), or while an owner's grant stands. So a refund webhook, a
 * chargeback or a lapsed subscription ends access with nothing else to do.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { catalogEntry, type CatalogEntry } from "@/lib/payments/catalog";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import {
	ACCESS_PRODUCT_PREFIX,
	type AccessOffer,
	type AccessProductRow,
	type AccessSet,
	type AfterPurchase,
	type ProductStorage,
	accessProductId,
	accessProductUuid,
	addUnlocks,
	afterPurchaseOf,
	boughtCreditsTotal,
	catalogEntryForProduct,
	NO_ACCESS,
	orderGrants,
	productCovers,
	subscriptionGrants,
} from "./types";

export const PRODUCT_COLS = "id, name, summary, amount, currency, billing, unlocks, on_sale, position";

export function toProduct(r: Record<string, unknown>): AccessProductRow {
	const amount = Number(r.amount);
	return {
		id: String(r.id),
		name: String(r.name ?? ""),
		summary: String(r.summary ?? ""),
		amount: Number.isFinite(amount) ? amount.toFixed(2) : "0.00",
		currency: "USD",
		billing: r.billing === "monthly" ? "monthly" : "one_time",
		unlocks: Array.isArray(r.unlocks) ? r.unlocks.map(String) : [],
		on_sale: r.on_sale === true,
		position: Number(r.position ?? 0),
		setup_fee: (Number(r.setup_fee ?? 0) || 0).toFixed(2),
		cloud_credits: Math.max(Math.trunc(Number(r.cloud_credits ?? 0)) || 0, 0),
	};
}

/**
 * Each product's cloud credits (credit packs, lib/access/types.ts), by id. Read apart from
 * {@link PRODUCT_COLS} so the access pages keep working on a database not updated yet: there,
 * and on any error, no product adds credits.
 */
export async function productCredits(ids?: readonly string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	try {
		let q = getServiceSupabase().from("access_products").select("id, cloud_credits").gt("cloud_credits", 0);
		if (ids) {
			if (ids.length === 0) return out;
			q = q.in("id", [...ids]);
		}
		const { data, error } = await q;
		if (error) return out;
		for (const r of (data ?? []) as Array<{ id: string; cloud_credits: number | null }>) out.set(String(r.id).toLowerCase(), Number(r.cloud_credits ?? 0));
	} catch {
		// No credits known.
	}
	return out;
}

/** What the owner wrote for after each product is bought, by id: only those with a text or a link. Read apart from {@link PRODUCT_COLS}, as credits are. */
export async function productAfter(ids?: readonly string[], db: SupabaseClient = getServiceSupabase()): Promise<Map<string, AfterPurchase>> {
	const q = db.from("access_products").select("id, after_purchase").not("after_purchase", "is", null);
	const { data } = await (ids ? q.in("id", [...ids]) : q);
	const all = ((data ?? []) as Array<{ id: string; after_purchase: unknown }>).map((r) => [String(r.id).toLowerCase(), afterPurchaseOf(r.after_purchase)] as const);
	return new Map(all.filter(([, after]) => after.text || after.link));
}

/**
 * What each product adds to a search storage balance, by product id (only those that add any).
 * Read apart from {@link PRODUCT_COLS}, as credits are: on a database not updated yet, and on any
 * error, no product adds storage.
 */
export async function productStorage(ids?: readonly string[]): Promise<Map<string, ProductStorage>> {
	const out = new Map<string, ProductStorage>();
	try {
		let q = getServiceSupabase().from("access_products").select("id, store_dollars, store_site_dollars").or("store_dollars.gt.0,store_site_dollars.gt.0");
		if (ids) {
			if (ids.length === 0) return out;
			q = q.in("id", [...ids]);
		}
		const { data, error } = await q;
		if (error) return out;
		for (const r of (data ?? []) as Array<{ id: string; store_dollars: number | null; store_site_dollars: number | null }>) {
			out.set(String(r.id).toLowerCase(), { account: Number(r.store_dollars ?? 0) || 0, site: Number(r.store_site_dollars ?? 0) || 0 });
		}
	} catch {
		// No storage known.
	}
	return out;
}

/**
 * The cloud credits a person bought: every paid, not refunded order of a credit pack adds its
 * credits, and so does an owner's grant of one. 0 when none or unreadable.
 */
export async function boughtCloudCredits(userId: string): Promise<number> {
	const credits = await productCredits();
	if (credits.size === 0) return 0;
	const sb = getServiceSupabase();
	const [orders, grants] = await Promise.all([
		sb
			.from("payment_orders")
			.select("product_id, status, reversed_at")
			.eq("user_id", userId)
			.like("product_id", `${ACCESS_PRODUCT_PREFIX}%`),
		sb.from("access_grants").select("product_id").eq("user_id", userId),
	]);
	const bought: { product: string; credits: number }[] = [];
	for (const row of (orders.data ?? []) as Array<{ product_id: string; status: string; reversed_at: string | null }>) {
		const id = accessProductUuid(row.product_id);
		if (id && credits.has(id) && orderGrants(row)) bought.push({ product: id, credits: credits.get(id) ?? 0 });
	}
	const given: { product: string; credits: number }[] = [];
	for (const row of (grants.data ?? []) as Array<{ product_id: string }>) {
		const id = String(row.product_id).toLowerCase();
		if (credits.has(id)) given.push({ product: id, credits: credits.get(id) ?? 0 });
	}
	return boughtCreditsTotal(bought, given);
}

/** The credit packs on sale, cheapest first, for the plan page and the upgrade prompt. Empty when none or unreadable. */
export async function creditPackOffers(): Promise<Array<AccessOffer & { credits: number }>> {
	const credits = await productCredits();
	if (credits.size === 0) return [];
	const { data, error } = await getServiceSupabase()
		.from("access_products")
		.select(PRODUCT_COLS)
		.eq("on_sale", true)
		.in("id", [...credits.keys()]);
	if (error) return [];
	return ((data ?? []) as Record<string, unknown>[])
		.map(toProduct)
		.filter((p) => p.billing === "one_time")
		.sort((a, b) => Number(a.amount) - Number(b.amount))
		.map((p) => ({
			productId: accessProductId(p.id),
			name: p.name,
			summary: p.summary,
			amount: p.amount,
			currency: p.currency,
			billing: p.billing,
			credits: credits.get(p.id) ?? 0,
		}));
}

/** The products on sale that add search storage (lib/store-billing/orders.ts), cheapest first. Empty when none or unreadable. */
export async function storageOffers(): Promise<Array<AccessOffer & { storage: ProductStorage }>> {
	const storage = await productStorage();
	if (storage.size === 0) return [];
	const { data, error } = await getServiceSupabase()
		.from("access_products")
		.select(PRODUCT_COLS)
		.eq("on_sale", true)
		.in("id", [...storage.keys()]);
	if (error) return [];
	return ((data ?? []) as Record<string, unknown>[])
		.map(toProduct)
		.filter((p) => p.billing === "one_time")
		.sort((a, b) => Number(a.amount) - Number(b.amount))
		.map((p) => ({
			productId: accessProductId(p.id),
			name: p.name,
			summary: p.summary,
			amount: p.amount,
			currency: p.currency,
			billing: p.billing,
			storage: storage.get(p.id.toLowerCase()) ?? { account: 0, site: 0 },
		}));
}

/**
 * The access product ids (`<uuid>`) a person holds right now, from their
 * payments and the owners' grants. Empty when the tables are not there yet.
 */
export async function heldProductIds(userId: string, now: Date = new Date()): Promise<string[]> {
	const sb = getServiceSupabase();
	const like = `${ACCESS_PRODUCT_PREFIX}%`;
	const [orders, subs, grants] = await Promise.all([
		sb.from("payment_orders").select("product_id, status, reversed_at").eq("user_id", userId).like("product_id", like),
		sb
			.from("payment_subscriptions")
			.select("product_id, status, current_period_end, auto_renews")
			.eq("user_id", userId)
			.like("product_id", like),
		sb.from("access_grants").select("product_id").eq("user_id", userId),
	]);
	const held = new Set<string>();
	for (const row of (orders.data ?? []) as Array<{ product_id: string; status: string; reversed_at: string | null }>) {
		const id = accessProductUuid(row.product_id);
		if (id && orderGrants(row)) held.add(id);
	}
	for (const row of (subs.data ?? []) as Array<{
		product_id: string;
		status: string;
		current_period_end: string | null;
		auto_renews: boolean | null;
	}>) {
		const id = accessProductUuid(row.product_id);
		if (id && subscriptionGrants(row, now)) held.add(id);
	}
	if (grants.error && !tableMissing(grants.error)) throw new Error(grants.error.message);
	for (const row of (grants.data ?? []) as Array<{ product_id: string }>) held.add(String(row.product_id).toLowerCase());
	return [...held];
}

/** Everything a person can open, folded from the products they hold. Never throws: on an error they hold nothing. */
export async function accessForUser(userId: string | null): Promise<AccessSet> {
	if (!userId) return NO_ACCESS;
	try {
		const ids = await heldProductIds(userId);
		if (ids.length === 0) return NO_ACCESS;
		const { data, error } = await getServiceSupabase().from("access_products").select("id, unlocks").in("id", ids);
		if (error) throw new Error(error.message);
		let set = NO_ACCESS;
		for (const row of (data ?? []) as Array<{ unlocks: string[] | null }>) set = addUnlocks(set, row.unlocks ?? []);
		return set;
	} catch (e) {
		console.warn("[access] could not read what this account holds:", e instanceof Error ? e.message : e);
		return NO_ACCESS;
	}
}

/** The products on sale that open a course or board, cheapest first. Empty when none or the table is missing. */
export async function offersFor(target: { kind: "course" | "board"; id: string }): Promise<AccessOffer[]> {
	const { data, error } = await getServiceSupabase()
		.from("access_products")
		.select(PRODUCT_COLS)
		.eq("on_sale", true)
		.order("position", { ascending: true });
	if (error) {
		if (tableMissing(error)) return [];
		throw new Error(error.message);
	}
	return ((data ?? []) as Record<string, unknown>[])
		.map(toProduct)
		.filter((p) => productCovers(p.unlocks, target))
		.sort((a, b) => Number(a.amount) - Number(b.amount))
		.map((p) => ({
			productId: accessProductId(p.id),
			name: p.name,
			summary: p.summary,
			amount: p.amount,
			currency: p.currency,
			billing: p.billing,
		}));
}

/**
 * What checkout sells under `productId`: the fixed catalog's entry, or an
 * access product on sale. `evenOffSale` finishes a payment the buyer already
 * approved for a product taken off sale since.
 */
export async function saleEntry(
	productId: string | null | undefined,
	opts: { evenOffSale?: boolean; supabase?: SupabaseClient } = {},
): Promise<CatalogEntry | null> {
	const fixed = catalogEntry(productId);
	if (fixed) return fixed;
	const id = accessProductUuid(productId);
	if (!id) return null;
	// "*": a database without the setup fee yet has no product with one.
	const { data, error } = await (opts.supabase ?? getServiceSupabase()).from("access_products").select("*").eq("id", id).maybeSingle();
	if (error || !data) return null;
	const product = toProduct(data as Record<string, unknown>);
	if (!product.on_sale && !opts.evenOffSale) return null;
	return catalogEntryForProduct(product);
}
