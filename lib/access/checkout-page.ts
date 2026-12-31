/**
 * An access product's checkout page, /buy/<link name or id>: what is sold, for
 * how much, and whether the viewer already has it.
 * Made to be linked from anywhere: a social
 * post, an email, another checkout page, an affiliate's link (`?ref=`, which
 * proxy.ts keeps). Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { methodsForEntry } from "@/lib/payments/methods";
import { applyStoredSettings } from "@/lib/settings/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import { claimPath } from "./claim-rules";
import { claimable } from "./claims";
import type { ProductStorage } from "./types";
import { accessForUser, heldProductIds, PRODUCT_COLS, productAfter, productCredits, productStorage, toProduct } from "./store";
import {
	type AccessProductRow,
	accessProductId,
	buyPath,
	type CheckoutInclude,
	type CheckoutPageData,
	catalogEntryForProduct,
	holdsAll,
	parseBuyKey,
} from "./types";

/**
 * Each product's link name, by id. Read apart from PRODUCT_COLS so the access
 * pages keep working on a database not updated yet: there, no product has one.
 */
export async function productLinkNames(db: SupabaseClient = getServiceSupabase()): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const { data, error } = await db.from("access_products").select("id, link_name").not("link_name", "is", null);
	if (error) return out;
	for (const r of (data ?? []) as Array<{ id: string; link_name: string }>) out.set(String(r.id).toLowerCase(), r.link_name);
	return out;
}

/** The product an address names, by link name or id. */
export async function findProduct(raw: string): Promise<AccessProductRow | null> {
	const key = parseBuyKey(raw);
	if (!key) return null;
	const q = getServiceSupabase().from("access_products").select("*");
	const { data, error } = await ("id" in key ? q.eq("id", key.id) : q.eq("link_name", key.linkName)).maybeSingle();
	if (error) {
		// No table, or no link names in this database yet: nothing has that address.
		if (tableMissing(error) || /link_name/.test(error.message)) return null;
		throw new Error(error.message);
	}
	return data ? toProduct(data as Record<string, unknown>) : null;
}

/** What the product opens, by name. A course or board not published yet is not named. */
export async function includesOf(product: AccessProductRow, credits: number, storage: ProductStorage = { account: 0, site: 0 }): Promise<CheckoutInclude[]> {
	const out: CheckoutInclude[] = [];
	if (product.unlocks.includes("everything")) out.push({ kind: "everything" });
	if (product.unlocks.includes("training:all")) out.push({ kind: "training" });
	if (product.unlocks.includes("community:all")) out.push({ kind: "community" });
	const sb = getServiceSupabase();
	for (const [kind, table] of [
		["course", "training_courses"],
		["board", "community_boards"],
	] as const) {
		const ids = product.unlocks.filter((u) => u.startsWith(`${kind}:`)).map((u) => u.slice(kind.length + 1));
		if (ids.length === 0) continue;
		const { data } = await sb.from(table).select("id, title").in("id", ids).eq("published", true).order("position", { ascending: true });
		for (const r of (data ?? []) as Array<{ title: string }>) out.push({ kind, title: r.title });
	}
	if (credits > 0) out.push({ kind: "credits", count: credits });
	if (storage.account > 0) out.push({ kind: "storage", dollars: storage.account });
	if (storage.site > 0) out.push({ kind: "siteStorage", dollars: storage.site });
	return out;
}

/** The page for an address, as `userId` (or a signed-out visitor) sees it. Null when the address names no product. */
export async function checkoutPage(raw: string, userId: string | null): Promise<CheckoutPageData | null> {
	const product = await findProduct(raw);
	if (!product) return null;
	// Keys entered on the setup page decide which payment methods are on.
	await applyStoredSettings();
	const credits = (await productCredits([product.id])).get(product.id) ?? 0;
	const storage = (await productStorage([product.id])).get(product.id.toLowerCase()) ?? { account: 0, site: 0 };
	const [includes, access, user, canClaim, names, after, has] = await Promise.all([
		includesOf(product, credits, storage),
		accessForUser(userId),
		userId ? getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle() : null,
		claimable(product.id),
		productLinkNames(),
		productAfter([product.id]).then((all) => all.get(product.id.toLowerCase()) ?? null),
		userId ? heldProductIds(userId).then((ids) => ids.includes(product.id.toLowerCase()), () => false) : false,
	]);
	return {
		product: {
			productId: accessProductId(product.id),
			name: product.name,
			summary: product.summary,
			amount: product.amount,
			currency: product.currency,
			billing: product.billing,
			setupFee: Number(product.setup_fee) > 0 ? product.setup_fee : null,
		},
		canBuy: product.on_sale && methodsForEntry(catalogEntryForProduct(product)).length > 0,
		includes,
		// Credits and search storage are used up, so a product that adds either can be bought again.
		held: credits === 0 && storage.account + storage.site === 0 && (holdsAll(access, product.unlocks) || (has && product.billing === "monthly")),
		next: after !== null,
		after: has ? after : null,
		signedIn: userId !== null,
		email: guestCheckoutEmail((user?.data as { email?: string | null } | null)?.email),
		claimPath: canClaim ? claimPath({ id: product.id, link_name: names.get(product.id.toLowerCase()) }) : null,
	};
}

/**
 * The products an affiliate can link to: on sale and paid once. A monthly
 * product is left out, since a commission is paid on orders only.
 */
export async function affiliateProducts(): Promise<{ name: string; amount: string; path: string }[]> {
	const { data, error } = await getServiceSupabase()
		.from("access_products")
		.select(PRODUCT_COLS)
		.eq("on_sale", true)
		.eq("billing", "one_time")
		.order("position", { ascending: true });
	if (error) return [];
	const names = await productLinkNames();
	return ((data ?? []) as Record<string, unknown>[])
		.map(toProduct)
		.map((p) => ({ name: p.name, amount: p.amount, path: buyPath({ id: p.id, link_name: names.get(p.id.toLowerCase()) }) }));
}
