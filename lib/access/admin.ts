/**
 * The site owner's access products and grants (/admin → Access). Server only;
 * the route checks the caller is an owner first.
 */

import { activePaymentMethods } from "@/lib/payments/methods";
import { type PurchaseEmail, purchaseEmail } from "@/lib/payments/purchase-email";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import { siteName } from "@/lib/site/name";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { productLinkNames } from "./checkout-page";
import { adminClaims, CLAIMS_NEED_UPDATE, claimSettings, closeClaimOfGrant } from "./claims";
import { claimPath, claimSettingsInput, NO_CLAIMS } from "./claim-rules";
import { heldProductIds, productAfter, productCredits, productStorage, toProduct } from "./store";
import {
	ACCESS_PRODUCT_PREFIX,
	AccessInputError,
	accessProductId,
	accessProductUuid,
	afterPurchaseInput,
	amountInput,
	billingInput,
	buyPath,
	catalogEntryForProduct,
	checkProductShape,
	cloudCreditsInput,
	storageDollarsInput,
	GRANT_NOTE_MAX,
	linkNameInput,
	nameInput,
	NOTHING_AFTER,
	setupFeeInput,
	orderGrants,
	subscriptionGrants,
	summaryInput,
	unlocksInput,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function id(v: unknown, field = "id"): string {
	if (typeof v !== "string" || !UUID.test(v)) throw new AccessInputError(`${field} is not an id.`);
	return v.toLowerCase();
}

/** How many people hold each product now, and how many ever paid for it. */
async function holdings(): Promise<Map<string, { holders: number; sold: number }>> {
	const sb = getServiceSupabase();
	const like = `${ACCESS_PRODUCT_PREFIX}%`;
	const [orders, subs, grants] = await Promise.all([
		sb.from("payment_orders").select("user_id, product_id, status, reversed_at, paid_at").like("product_id", like),
		sb.from("payment_subscriptions").select("user_id, product_id, status, current_period_end, auto_renews").like("product_id", like),
		sb.from("access_grants").select("user_id, product_id"),
	]);
	const holders = new Map<string, Set<string>>();
	const sold = new Map<string, number>();
	const hold = (product: string, user: string) => {
		const set = holders.get(product) ?? new Set<string>();
		set.add(user);
		holders.set(product, set);
	};
	for (const r of (orders.data ?? []) as Array<{ user_id: string; product_id: string; status: string; reversed_at: string | null; paid_at: string | null }>) {
		const p = accessProductUuid(r.product_id);
		if (!p) continue;
		if (r.paid_at) sold.set(p, (sold.get(p) ?? 0) + 1);
		if (orderGrants(r)) hold(p, r.user_id);
	}
	for (const r of (subs.data ?? []) as Array<{
		user_id: string;
		product_id: string;
		status: string;
		current_period_end: string | null;
		auto_renews: boolean | null;
	}>) {
		const p = accessProductUuid(r.product_id);
		if (!p) continue;
		if (r.status !== "pending") sold.set(p, (sold.get(p) ?? 0) + 1);
		if (subscriptionGrants(r)) hold(p, r.user_id);
	}
	for (const r of (grants.data ?? []) as Array<{ user_id: string; product_id: string }>) hold(String(r.product_id), r.user_id);
	const out = new Map<string, { holders: number; sold: number }>();
	for (const p of new Set([...holders.keys(), ...sold.keys()])) {
		out.set(p, { holders: holders.get(p)?.size ?? 0, sold: sold.get(p) ?? 0 });
	}
	return out;
}

/** The products shown on client plans, by id. Read apart, so the page works on a database not updated yet. */
async function clientPlanProducts(): Promise<Set<string>> {
	const { data, error } = await getServiceSupabase().from("access_products").select("id").eq("on_client_plans", true);
	return new Set(error ? [] : ((data ?? []) as Array<{ id: string }>).map((r) => String(r.id).toLowerCase()));
}

/** Everything /admin → Access draws. `tablesMissing` when the database is not updated yet. */
export async function adminAccess(): Promise<Record<string, unknown>> {
	const sb = getServiceSupabase();
	const [products, grants, courses, boards] = await Promise.all([
		sb.from("access_products").select("*").order("position", { ascending: true }),
		sb.from("access_grants").select("id, user_id, product_id, note, created_at").order("created_at", { ascending: false }).limit(500),
		sb.from("training_courses").select("id, title").order("position", { ascending: true }),
		sb.from("community_boards").select("id, title").order("position", { ascending: true }),
	]);
	// Only the methods that sell an access product (USDC sells the fixed catalog only), so the page never
	// says buyers can pay with something that cannot take the payment.
	const sample = catalogEntryForProduct({ id: "00000000-0000-4000-8000-000000000000", name: "", amount: "1.00", billing: "one_time" });
	const methods = activePaymentMethods()
		.filter((m) => m.sells(sample) !== null)
		.map((m) => ({ id: m.id, label: m.label }));
	if (products.error) {
		if (tableMissing(products.error)) return { tablesMissing: true, products: [], grants: [], courses: [], boards: [], methods };
		throw new Error(products.error.message);
	}
	const [counts, credits, storage, linkNames, claiming, claims, onPlans, after] = await Promise.all([
		holdings(),
		productCredits(),
		productStorage(),
		productLinkNames(),
		claimSettings(),
		adminClaims(),
		clientPlanProducts(),
		productAfter(),
	]);
	const grantRows = (grants.data ?? []) as Array<{ id: string; user_id: string; product_id: string; note: string; created_at: string }>;
	const userIds = [...new Set(grantRows.map((g) => g.user_id))];
	const users = new Map<string, { name: string | null; email: string | null }>();
	if (userIds.length) {
		const { data } = await sb.from("users").select("id, name, email").in("id", userIds);
		for (const u of (data ?? []) as Array<{ id: string; name: string | null; email: string | null }>) users.set(u.id, u);
	}
	return {
		products: ((products.data ?? []) as Record<string, unknown>[]).map((r) => {
			const p = toProduct(r);
			const link_name = linkNames.get(p.id.toLowerCase()) ?? null;
			return {
				...p,
				cloud_credits: credits.get(p.id) ?? 0,
				on_client_plans: onPlans.has(p.id.toLowerCase()),
				after_purchase: after.get(p.id.toLowerCase()) ?? NOTHING_AFTER,
				store_dollars: storage.get(p.id.toLowerCase())?.account ?? 0,
				store_site_dollars: storage.get(p.id.toLowerCase())?.site ?? 0,
				productId: accessProductId(p.id),
				link_name,
				path: buyPath({ id: p.id, link_name }),
				claim: claiming?.get(p.id.toLowerCase()) ?? NO_CLAIMS,
				claim_path: claimPath({ id: p.id, link_name }),
				...(counts.get(p.id) ?? { holders: 0, sold: 0 }),
			};
		}),
		grants: grantRows.map((g) => ({
			id: g.id,
			product_id: g.product_id,
			note: g.note,
			created_at: g.created_at,
			name: users.get(g.user_id)?.name ?? null,
			email: users.get(g.user_id)?.email ?? null,
		})),
		courses: (courses.data ?? []) as Array<{ id: string; title: string }>,
		boards: (boards.data ?? []) as Array<{ id: string; title: string }>,
		methods,
		// Null until the database has the claim tables.
		claiming: claims,
		thanks: thankYou(),
	};
}

/** The email a buyer gets, for the page to show and for the newsletter's automation. */
export interface ThankYou {
	email: PurchaseEmail;
	support: string | null;
	/** The newsletter sends it (Site → Newsletter), once its automation is live; else this site does. */
	automation: boolean;
}
function thankYou(): ThankYou {
	const { design, supportEmail, newsletter } = siteSettings();
	const support = supportEmail ?? process.env.SUPPORT_EMAIL?.trim() ?? null;
	return { email: purchaseEmail({ site: siteName(), support, design }), support, automation: Boolean(newsletter?.purchaseAutomationId) };
}

/** Whether credit packs on sale changed: the sold check (lib/site/settings.ts cloudSoldNow) reads them with the settings. */
async function packsChanged(): Promise<void> {
	await refreshSiteSettings({ force: true }).catch(() => {});
}

export async function createProduct(ownerId: string, body: Record<string, unknown>): Promise<string> {
	const sb = getServiceSupabase();
	const { data: last } = await sb.from("access_products").select("position").order("position", { ascending: false }).limit(1).maybeSingle();
	const cloudCredits = body.cloud_credits === undefined ? 0 : cloudCreditsInput(body.cloud_credits);
	const billing = body.billing === undefined ? "one_time" : billingInput(body.billing);
	const storeDollars = body.store_dollars === undefined ? 0 : storageDollarsInput(body.store_dollars);
	const storeSiteDollars = body.store_site_dollars === undefined ? 0 : storageDollarsInput(body.store_site_dollars);
	// A product that adds credits or search storage, or is work done for the buyer, need open nothing.
	const service = body.on_client_plans === true;
	const adds = cloudCredits > 0 || storeDollars + storeSiteDollars > 0 || service;
	const unlocks = body.unlocks === undefined ? (adds ? [] : ["everything"]) : unlocksInput(body.unlocks, { allowNone: adds });
	const setupFee = setupFeeInput(body.setup_fee ?? 0);
	checkProductShape({ unlocks, cloud_credits: cloudCredits, billing, storage: storeDollars + storeSiteDollars, service, setupFee });
	const { data, error } = await sb
		.from("access_products")
		.insert({
			name: nameInput(body.name),
			summary: summaryInput(body.summary),
			amount: amountInput(body.amount),
			billing,
			unlocks,
			...(cloudCredits > 0 ? { cloud_credits: cloudCredits } : {}),
			...(storeDollars > 0 ? { store_dollars: storeDollars } : {}),
			...(storeSiteDollars > 0 ? { store_site_dollars: storeSiteDollars } : {}),
			...(service ? { on_client_plans: true } : {}),
			...(Number(setupFee) > 0 ? { setup_fee: setupFee } : {}),
			on_sale: false,
			position: Number((last as { position?: number } | null)?.position ?? -1) + 1,
			created_by: ownerId,
		})
		.select("id")
		.single();
	if (error && /store_(site_)?dollars/.test(error.message)) throw new AccessInputError(STORAGE_NEEDS_UPDATE);
	if (error && /setup_fee/.test(error.message)) throw new AccessInputError(FEES_NEED_UPDATE);
	if (error) throw new Error(cloudCredits > 0 && /cloud_credits/.test(error.message) ? CREDITS_NEED_UPDATE : error.message);
	return String((data as { id: string }).id);
}

const AFTER_NEEDS_UPDATE = "What buyers get after they pay needs a database update first: Database → Check database → Update database.";
const LINKS_NEED_UPDATE = "Link names need a database update first: Database → Check database → Update database. The link with the id works already.";
const FEES_NEED_UPDATE = "Setup fees need a database update first: Database → Check database → Update database.";
const STORAGE_NEEDS_UPDATE = "Search storage products need a database update first: Database → Check database → Update database.";
const CREDITS_NEED_UPDATE = "Credit packs need a database update first: Database → Check database → Update database.";

export async function updateProduct(productId: unknown, body: Record<string, unknown>): Promise<boolean> {
	const changes: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (body.name !== undefined) changes.name = nameInput(body.name);
	if (body.summary !== undefined) changes.summary = summaryInput(body.summary);
	if (body.amount !== undefined) changes.amount = amountInput(body.amount);
	if (body.setup_fee !== undefined) changes.setup_fee = setupFeeInput(body.setup_fee);
	if (body.billing !== undefined) changes.billing = billingInput(body.billing);
	if (body.cloud_credits !== undefined) changes.cloud_credits = cloudCreditsInput(body.cloud_credits);
	if (body.store_dollars !== undefined) changes.store_dollars = storageDollarsInput(body.store_dollars);
	if (body.store_site_dollars !== undefined) changes.store_site_dollars = storageDollarsInput(body.store_site_dollars);
	if (body.link_name !== undefined) changes.link_name = linkNameInput(body.link_name);
	if (body.after_purchase !== undefined) changes.after_purchase = afterPurchaseInput(body.after_purchase);
	const claim = claimSettingsInput(body);
	Object.assign(changes, claim);
	if (body.on_sale !== undefined) {
		if (typeof body.on_sale !== "boolean") throw new AccessInputError("on_sale is true or false.");
		changes.on_sale = body.on_sale;
	}
	if (body.on_client_plans !== undefined) {
		if (typeof body.on_client_plans !== "boolean") throw new AccessInputError("on_client_plans is true or false.");
		changes.on_client_plans = body.on_client_plans;
	}
	const pid = id(productId);
	const { data: currentRow } = await getServiceSupabase().from("access_products").select("*").eq("id", pid).maybeSingle();
	const current = currentRow ? toProduct(currentRow as Record<string, unknown>) : null;
	const currentCredits = (await productCredits([pid])).get(pid) ?? 0;
	const credits = (changes.cloud_credits as number | undefined) ?? currentCredits;
	const currentStorage = (await productStorage([pid])).get(pid) ?? { account: 0, site: 0 };
	const storageNow = {
		account: (changes.store_dollars as number | undefined) ?? currentStorage.account,
		site: (changes.store_site_dollars as number | undefined) ?? currentStorage.site,
	};
	const storage = storageNow.account + storageNow.site;
	const service = (changes.on_client_plans as boolean | undefined) ?? (await clientPlanProducts()).has(pid);
	if (body.unlocks !== undefined) changes.unlocks = unlocksInput(body.unlocks, { allowNone: credits > 0 || storage > 0 || service });
	if (current) {
		checkProductShape({
			unlocks: (changes.unlocks as string[] | undefined) ?? current.unlocks,
			cloud_credits: credits,
			billing: (changes.billing as "one_time" | "monthly" | undefined) ?? current.billing,
			storage,
			service,
			setupFee: (changes.setup_fee as string | undefined) ?? current.setup_fee,
		});
	}
	// None before and none now: a database without the column yet takes the other changes.
	if (Number(changes.setup_fee ?? 1) === 0 && Number(current?.setup_fee ?? 0) === 0) delete changes.setup_fee;
	const storageChanged = storageNow.account !== currentStorage.account || storageNow.site !== currentStorage.site;
	if (storageChanged && (await holdings()).get(pid)?.sold) {
		// What a paid order added is read from the product: changing it would change what a late or repeated confirmation adds.
		throw new AccessInputError("People have bought this product, so its search storage stays. Make a new product instead.");
	}
	if (changes.store_dollars === 0 && currentStorage.account === 0) delete changes.store_dollars;
	if (changes.store_site_dollars === 0 && currentStorage.site === 0) delete changes.store_site_dollars;
	if (changes.billing !== undefined || changes.cloud_credits !== undefined) {
		// Billing decides how a payment grants, and a pack's credits are what its buyers hold: changing either
		// under people who paid would change what they have.
		const counts = (await holdings()).get(pid);
		if (counts?.sold && changes.billing !== undefined && current?.billing !== changes.billing) {
			throw new AccessInputError("People have bought this product, so its billing stays. Make a new product instead.");
		}
		if (counts?.sold && changes.cloud_credits !== undefined && changes.cloud_credits !== currentCredits) {
			throw new AccessInputError("People have bought this pack, so its credits stay. Make a new pack instead.");
		}
	}
	if (changes.cloud_credits === 0 && currentCredits === 0) delete changes.cloud_credits;
	const { data, error } = await getServiceSupabase().from("access_products").update(changes).eq("id", pid).select("id");
	if (error && changes.link_name !== undefined) {
		if (error.code === "23505") throw new AccessInputError("Another product already uses that link name.");
		if (/link_name/.test(error.message)) throw new AccessInputError(LINKS_NEED_UPDATE);
	}
	if (error && Object.keys(claim).length > 0 && /claim_/.test(error.message)) throw new AccessInputError(CLAIMS_NEED_UPDATE);
	if (error && /store_(site_)?dollars/.test(error.message)) throw new AccessInputError(STORAGE_NEEDS_UPDATE);
	if (error && /setup_fee/.test(error.message)) throw new AccessInputError(FEES_NEED_UPDATE);
	if (error && /after_purchase/.test(error.message)) throw new AccessInputError(AFTER_NEEDS_UPDATE);
	if (error) throw new Error(changes.cloud_credits !== undefined && /cloud_credits/.test(error.message) ? CREDITS_NEED_UPDATE : error.message);
	if (changes.on_sale !== undefined || changes.cloud_credits !== undefined) await packsChanged();
	return (data ?? []).length > 0;
}

/** Refused once anyone paid for it: take it off sale instead, and they keep it. */
export async function deleteProduct(productId: unknown): Promise<boolean> {
	const pid = id(productId);
	if ((await holdings()).get(pid)?.sold) {
		throw new AccessInputError("People have bought this product, so it stays. Take it off sale instead: they keep it, and nobody new can buy it.");
	}
	const { data, error } = await getServiceSupabase().from("access_products").delete().eq("id", pid).select("id");
	if (error) throw new Error(error.message);
	await packsChanged();
	return (data ?? []).length > 0;
}

export async function reorderProducts(ids: unknown): Promise<void> {
	if (!Array.isArray(ids)) throw new AccessInputError("ids is a list.");
	const sb = getServiceSupabase();
	await Promise.all(ids.map((v, i) => sb.from("access_products").update({ position: i }).eq("id", id(v))));
}

/** Give a product to the account with this email. */
export async function grantProduct(ownerId: string, body: Record<string, unknown>): Promise<string> {
	const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
	if (!email.includes("@")) throw new AccessInputError("Enter the person's email.");
	const pid = id(body.product_id, "product_id");
	const note = typeof body.note === "string" ? body.note.trim().slice(0, GRANT_NOTE_MAX) : "";
	const sb = getServiceSupabase();
	const { data: user } = await sb.from("users").select("id").eq("email", email).maybeSingle();
	if (!user) throw new AccessInputError("No account has that email. They sign up first, then you give them access.");
	const userId = (user as { id: string }).id;
	if ((await heldProductIds(userId)).includes(pid)) throw new AccessInputError("They already hold this product.");
	const { data, error } = await sb
		.from("access_grants")
		.insert({ user_id: userId, product_id: pid, note, granted_by: ownerId })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	return String((data as { id: string }).id);
}

export async function revokeGrant(ownerId: string, grantId: unknown): Promise<boolean> {
	const gid = id(grantId);
	await closeClaimOfGrant(ownerId, gid);
	const { data, error } = await getServiceSupabase().from("access_grants").delete().eq("id", gid).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}
