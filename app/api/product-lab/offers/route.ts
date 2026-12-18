import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import {
	listSharedOffers,
	resolvePendingOfferInvites,
} from "@/lib/product-lab/access";
import { offerFromRows, replaceOfferItems } from "@/lib/product-lab/store";
import { parseProductLabIntake, parseProductPlan, strategyForType, type ProductLabIntake } from "@/lib/product-lab";

/** The caller's offers: their own, then the ones shared with them. */
export async function GET() {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const supabase = getServiceSupabase();
	await resolvePendingOfferInvites(supabase, userId);

	const { data: owned, error } = await supabase
		.from("product_lab_offers")
		.select("*")
		.eq("user_id", userId)
		.order("updated_at", { ascending: false });
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const offers = [...(owned ?? [])];
	const seen = new Set(offers.map((o) => String(o.id)));
	const shared = await listSharedOffers(supabase, userId);
	for (const row of shared) {
		if (seen.has(row.id)) continue;
		const { data } = await supabase.from("product_lab_offers").select("*").eq("id", row.id).maybeSingle();
		if (data) {
			offers.push({ ...data, shared_role: row.role });
			seen.add(row.id);
		}
	}

	const ids = offers.map((o) => o.id);
	const { data: items } = ids.length
		? await supabase.from("product_lab_stack_items").select("*").in("offer_id", ids)
		: { data: [] };
	const byOffer = new Map<string, Record<string, unknown>[]>();
	for (const row of items ?? []) {
		const list = byOffer.get(String(row.offer_id)) ?? [];
		list.push(row as Record<string, unknown>);
		byOffer.set(String(row.offer_id), list);
	}

	return Response.json({
		offers: offers.map((o) => {
			const rec = offerFromRows(o as Record<string, unknown>, byOffer.get(String(o.id)) ?? []);
			const sharedRole = (o as { shared_role?: "editor" | "viewer" }).shared_role;
			return { ...rec, sharedRole, itemCount: rec.items.length };
		}),
	});
}

export async function POST(request: AppRequest) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const plan = parseProductPlan(body.plan);
	const intake: ProductLabIntake | Record<string, never> = parseProductLabIntake(body.intake ?? {}) ?? {};
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("product_lab_offers")
		.insert(
			{
				user_id: userId,
				name: plan?.name || String(body.name ?? "Untitled offer"),
				status: "draft",
				intake,
				plan: plan ?? null,
				strategy: plan ? strategyForType(plan.productType) : null,
			},
		)
		.select("*")
		.single();
	if (error || !data) return Response.json({ error: error?.message ?? "Create failed" }, { status: 500 });
	if (plan) await replaceOfferItems(supabase, data.id as string, plan.assets);
	const rec = await import("@/lib/product-lab/store").then((m) => m.loadOffer(supabase, data.id as string));
	return Response.json({ offer: rec }, { status: 201 });
}
