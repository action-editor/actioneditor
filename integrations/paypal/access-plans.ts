/**
 * The PayPal plan behind a site owner's monthly product (/admin → Access, lib/access). PayPal bills
 * a subscription only on a plan of its own, so one is made at the product's first sale and kept on
 * its row; nobody copies an id. The price and setup fee charged are the product's now, sent with each
 * subscription (routes/subscriptions-create.ts), so a price change needs no new plan. PayPal shows
 * the buyer the plan's name, so a renamed product gets a new one.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { accessProductUuid } from "@/lib/access/types";
import type { CatalogEntry } from "@/lib/payments/catalog";
import { paypalBase, paypalFetch } from "./api";
import { monthlyPlanBody } from "./setup";

/** PayPal's name is at most 127 characters; a product's is shorter (ACCESS_NAME_MAX). */
export async function paypalPlanForAccessProduct(db: SupabaseClient, entry: CatalogEntry): Promise<string> {
	const id = accessProductUuid(entry.productId);
	if (!id || entry.kind !== "subscription") throw new Error("Not a monthly product of this site.");
	const env = paypalBase().includes("sandbox") ? "sandbox" : "live";
	const row = await db.from("access_products").select("paypal_plan").eq("id", id).maybeSingle();
	const kept = (row.data as { paypal_plan?: { env?: unknown; id?: unknown; name?: unknown } | null } | null)?.paypal_plan;
	if (kept && kept.env === env && kept.name === entry.name && typeof kept.id === "string") return kept.id;

	// The same request id answers with what the first one made, so two buyers at once share a plan.
	const tag = `${id}-${createHash("sha256").update(entry.name).digest("hex").slice(0, 12)}`;
	const product = await paypalFetch<{ id: string }>("/v1/catalogs/products", { method: "POST", body: { name: entry.name, type: "SERVICE" } }, { requestId: `ae-product-${tag}` });
	const plan = await paypalFetch<{ id: string }>("/v1/billing/plans", { method: "POST", body: monthlyPlanBody(entry, product.id) }, { requestId: `ae-plan-${tag}` });
	const saved = await db.from("access_products").update({ paypal_plan: { env, id: plan.id, name: entry.name } }).eq("id", id);
	if (saved.error) console.error("[paypal] the product's plan was made but not kept", saved.error.message);
	return plan.id;
}
