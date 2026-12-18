import { ownerIsEntitled, requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess, canGenerateOnOffer } from "@/lib/product-lab/access";
import { rewriteListingKit } from "@/lib/product-lab/listing-rewrite";
import { loadOffer } from "@/lib/product-lab/store";
import { strategyForType } from "@/lib/product-lab/strategy";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 120;

export async function POST(
	_request: Request,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		const membership = await assertOfferAccess(supabase, offerId, userId, "editor");
		if (!canGenerateOnOffer(membership)) {
			return Response.json({ error: "Owner disabled collaborator generate." }, { status: 403 });
		}
		const offer = await loadOffer(supabase, offerId);
		if (!offer?.plan) return Response.json({ error: "Plan missing" }, { status: 400 });
		const entitled = await ownerIsEntitled(membership.ownerId);
		const rewritten = entitled
			? await rewriteListingKit({
					userId: membership.ownerId,
					plan: offer.plan,
					items: offer.items,
				})
			: { kit: (await import("@/lib/product-lab/listing")).buildListingKit(offer.plan, offer.items), heuristic: true };
		const strategy = {
			...(offer.strategy ?? strategyForType(offer.plan.productType)),
			listingKit: rewritten.kit,
		};
		await supabase
			.from("product_lab_offers")
			.update({ strategy, updated_at: new Date().toISOString() })
			.eq("id", offerId);
		return Response.json({ kit: rewritten.kit, heuristic: rewritten.heuristic });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
