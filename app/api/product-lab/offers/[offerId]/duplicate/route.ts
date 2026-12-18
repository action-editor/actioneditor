import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { duplicateOffer } from "@/lib/product-lab/duplicate";
import { loadOffer } from "@/lib/product-lab/store";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function POST(
	_request: Request,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		const membership = await assertOfferAccess(supabase, offerId, userId, "viewer");
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		const id = await duplicateOffer(supabase, offer, userId);
		const copy = await loadOffer(supabase, id);
		return Response.json({ offer: copy }, { status: 201 });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
