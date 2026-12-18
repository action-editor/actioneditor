import type { AppRequest } from "@/src/web/http";
import { parseProductLabIntake, strategyForType } from "@/lib/product-lab";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { runProductLabPlan } from "@/lib/product-lab/run-plan";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { loadOffer, updateOfferPlan } from "@/lib/product-lab/store";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 120;

export async function POST(request: AppRequest) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const intake = parseProductLabIntake(body.intake ?? body);
	if (!intake) return Response.json({ error: "intake required" }, { status: 400 });

	const offerId = typeof body.offerId === "string" ? body.offerId : "";
	const replaceStack = body.replaceStack === true;
	let actorId = userId;
	if (offerId) {
		const supabase = getServiceSupabase();
		try {
			const membership = await assertOfferAccess(supabase, offerId, userId, "editor");
			actorId = membership.ownerId;
		} catch (e) {
			if (e instanceof OfferAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	const result = await runProductLabPlan({ userId: actorId, intake });

	if (offerId) {
		const supabase = getServiceSupabase();
		const current = await loadOffer(supabase, offerId);
		await updateOfferPlan(supabase, offerId, {
			name: result.plan.name,
			plan: result.plan,
			previousPlan: current?.plan ?? null,
			intake,
			replaceItems: replaceStack,
			mergeKeepReady: !replaceStack,
		});
	}

	return Response.json({
		plan: result.plan,
		strategy: strategyForType(result.plan.productType),
		heuristic: result.heuristic,
		message: result.message,
	});
}
