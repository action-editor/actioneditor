/**
 * What was bought from a plan's page (/plan/<name>). Its buttons lead to a product's checkout with the plan's
 * name; when somebody signed in opens the payment there, the page and the product are kept with their account
 * (`plan_sales`). The payment is an ordinary one, by any method, and belongs to the page they came from last
 * before it was started. Whether they still have the product is read from the payment, so a refund or an ended
 * month counts at once, and nobody but the plan's own people is told of it. What the page makes of them:
 * plan-deal.ts, apart because it reads what the site sells, which the payments here must not wait for. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { accessProductId, orderGrants, subscriptionGrants } from "@/lib/access/types";
import { tableMissing } from "@/lib/training/types";
import type { PlanSale } from "./plan-stage";

interface Ask {
	page_id: string;
	product_id: string;
	user_id: string | null;
	wish: boolean;
	asked_at: string;
}
interface Payment {
	user_id: string;
	product_id: string;
	created_at: string;
	granted: boolean;
}

const COLUMNS = "page_id, product_id, user_id, wish, asked_at";
/** One wish to move up a day tells the site's owner. */
const WISH_AGAIN_MS = 24 * 3_600_000;

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}
const newestFirst = (a: Ask, b: Ask) => Date.parse(b.asked_at) - Date.parse(a.asked_at);

/** The payments for these products by these people, with whether each gives its product now. */
async function paymentsOf(db: SupabaseClient, users: string[], products: string[], now: Date): Promise<Payment[]> {
	const ids = products.map(accessProductId);
	const [orders, subscriptions] = await Promise.all([
		db.from("payment_orders").select("user_id, product_id, status, reversed_at, created_at").in("user_id", users).in("product_id", ids),
		db.from("payment_subscriptions").select("user_id, product_id, status, current_period_end, auto_renews, created_at").in("user_id", users).in("product_id", ids),
	]);
	return [
		...rowsOf<Omit<Payment, "granted"> & Parameters<typeof orderGrants>[0]>(orders).map((o) => ({ ...o, granted: orderGrants(o) })),
		...rowsOf<Omit<Payment, "granted"> & Parameters<typeof subscriptionGrants>[0]>(subscriptions).map((s) => ({ ...s, granted: subscriptionGrants(s, now) })),
	];
}

/** What was bought from each of these pages and still holds, and what somebody there asks to move up to. A page without any is left out. */
export async function planSales(db: SupabaseClient, pageIds: readonly string[], now: Date = new Date()): Promise<Map<string, PlanSale[]>> {
	const out = new Map<string, PlanSale[]>();
	if (!pageIds.length) return out;
	const read = await db.from("plan_sales").select(COLUMNS).in("page_id", [...pageIds]);
	// A database that is not updated yet keeps none.
	if (read.error && tableMissing(read.error)) return out;
	const here = rowsOf<Ask>(read);
	const add = (page: string, sale: PlanSale) => {
		const all = out.get(page) ?? [];
		if (!all.some((s) => s.productId === sale.productId)) out.set(page, [...all, sale]);
	};
	const users = [...new Set(here.flatMap((a) => (a.wish || !a.user_id ? [] : [a.user_id])))];
	if (users.length) {
		const products = [...new Set(here.filter((a) => !a.wish).map((a) => a.product_id))];
		const [asks, payments] = await Promise.all([
			// From other pages too: somebody may pay for several plans.
			db.from("plan_sales").select(COLUMNS).in("user_id", users).in("product_id", products).eq("wish", false).then((r) => rowsOf<Ask>(r).sort(newestFirst)),
			paymentsOf(db, users, products, now),
		]);
		for (const p of payments.filter((x) => x.granted)) {
			const from = asks.find((a) => a.user_id === p.user_id && accessProductId(a.product_id) === p.product_id && Date.parse(a.asked_at) <= Date.parse(p.created_at));
			if (from && pageIds.includes(from.page_id)) add(from.page_id, { productId: from.product_id, at: p.created_at, wish: false });
		}
	}
	for (const a of here.filter((x) => x.wish).sort(newestFirst)) add(a.page_id, { productId: a.product_id, at: a.asked_at, wish: true });
	return out;
}

/**
 * Keeps that somebody goes from a page to a product's checkout, or with `wish` asks to move up to it. False when
 * that is known: it is the page they came from last, or the wish was told within a day.
 */
export async function keepPlanSale(db: SupabaseClient, ask: { pageId: string; productId: string; userId: string | null; wish: boolean }): Promise<boolean> {
	const kept = db.from("plan_sales").select(COLUMNS).eq("product_id", ask.productId).eq("wish", ask.wish);
	const [last] = rowsOf<Ask>(await (ask.wish ? kept.eq("page_id", ask.pageId) : kept.eq("user_id", ask.userId ?? "")).order("asked_at", { ascending: false }).limit(1));
	if (last && (ask.wish ? Date.now() - Date.parse(last.asked_at) < WISH_AGAIN_MS : last.page_id === ask.pageId)) return false;
	const { error } = await db.from("plan_sales").insert({ page_id: ask.pageId, product_id: ask.productId, user_id: ask.userId, wish: ask.wish });
	if (error) throw new Error(error.message);
	return true;
}

/** The plan page somebody came from last before they bought a product. Null: from none. */
export async function planBoughtFrom(db: SupabaseClient, userId: string, productId: string): Promise<{ name: string; title: string } | null> {
	const last = await db.from("plan_sales").select("page_id").eq("user_id", userId).eq("product_id", productId).eq("wish", false).order("asked_at", { ascending: false }).limit(1);
	if (last.error && tableMissing(last.error)) return null;
	const [from] = rowsOf<Pick<Ask, "page_id">>(last);
	const { data } = from ? await db.from("pages").select("slug, data").eq("id", from.page_id).maybeSingle() : { data: null };
	const page = data as { slug: string; data: { title?: string } | null } | null;
	return page && { name: page.slug, title: page.data?.title || page.slug };
}
