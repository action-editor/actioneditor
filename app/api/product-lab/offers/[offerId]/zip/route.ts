import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { packOfferZip } from "@/lib/product-lab/zip-pack";
import { loadOffer } from "@/lib/product-lab/store";

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "viewer");
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		if (!offer.plan) return Response.json({ error: "Plan missing" }, { status: 400 });
		const packed = await packOfferZip(supabase, offer);
		return Response.json(packed);
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
