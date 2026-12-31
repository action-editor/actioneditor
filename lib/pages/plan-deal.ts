/**
 * Whom a plan's page is for (plan-stage.ts) and what is still offered on it, from what was bought from it
 * (plan-sales.ts), what was paid for elsewhere and what its pipeline posts. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlanPackage } from "@/lib/business/client-plan";
import { planPackages } from "@/lib/business/client-plan-store";
import { planSales } from "./plan-sales";
import type { PlanListed, PlanPage } from "./plan-store";
import { type HeldProduct, offersLeft, type PlanDeal, type PlanSale, type PlanStage, type PlanTerms, stageOf } from "./plan-stage";

/** Whether a pipeline has posted, or has something scheduled to be. */
async function pipelinePosts(db: SupabaseClient, pipelineId: string | null): Promise<boolean> {
	if (!pipelineId) return false;
	const { data, error } = await db.from("pipeline_queue").select("id").eq("pipeline_id", pipelineId).in("status", ["scheduled", "posting", "posted"]).limit(1);
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

const heldProduct = ({ id, name, amount, currency, monthly }: PlanPackage): HeldProduct => ({ id, name, amount, currency, monthly });
/** The products of a plan's people: bought from its page, or paid for elsewhere. */
const heldIds = (terms: PlanTerms, sales: readonly PlanSale[]): string[] => [...new Set([...(terms.paid ? [terms.paid.product] : []), ...sales.filter((s) => !s.wish).map((s) => s.productId)])];

/** Whom a page is for and what is still offered on it. `sells`: it is the site owner's, whose products are offered. `admin`: who asks is the site's owner. */
export async function planDeal(db: SupabaseClient, page: Pick<PlanPage, "id" | "pipelineId" | "terms">, { sells, admin = false }: { sells: boolean; admin?: boolean }): Promise<{ stage: PlanStage; offers: PlanPackage[]; deal: PlanDeal }> {
	const { terms } = page;
	const [sales, onSale, posted] = await Promise.all([planSales(db, [page.id]).then((all) => all.get(page.id) ?? []), sells || admin ? planPackages(db) : ([] as PlanPackage[]), pipelinePosts(db, page.pipelineId)]);
	const has = heldIds(terms, sales);
	const others = [...has, ...sales.map((s) => s.productId)].filter((id) => !onSale.some((p) => p.id === id));
	const known = others.length ? [...onSale, ...(await planPackages(db, others))] : onSale;
	const name = (id: string) => known.find((p) => p.id === id)?.name ?? "";
	const about = { bought: sales.some((s) => !s.wish), posted };
	return {
		stage: stageOf(terms, about),
		offers: sells ? offersLeft(onSale, known.filter((p) => has.includes(p.id)).map(heldProduct)) : [],
		deal: {
			terms,
			usual: stageOf({ ...terms, stage: null }, about),
			facts: [...(terms.paid ? [{ what: "paid" as const, name: name(terms.paid.product), at: terms.paid.at }] : []), ...sales.map((s) => ({ what: s.wish ? ("asked" as const) : ("bought" as const), name: name(s.productId), at: s.at }))],
			products: admin ? known.filter((p) => onSale.includes(p) || p.id === terms.paid?.product).map(heldProduct) : null,
		},
	};
}

/** The names of what is had on each of these plans, for a list of them. */
export async function heldNames(db: SupabaseClient, plans: readonly Pick<PlanListed, "pageId" | "terms">[]): Promise<Map<string, string[]>> {
	const sales = await planSales(db, plans.map((p) => p.pageId));
	const has = plans.map(({ pageId, terms }) => [pageId, heldIds(terms, sales.get(pageId) ?? [])] as const).filter(([, ids]) => ids.length > 0);
	const products = has.length ? await planPackages(db, [...new Set(has.flatMap(([, ids]) => ids))]) : [];
	return new Map(has.map(([page, ids]) => [page, products.filter((p) => ids.includes(p.id)).map((p) => p.name)]));
}
