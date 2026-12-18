import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import {
	ItemDocumentError,
	loadItemDocument,
	parseItemDocumentBundle,
	saveItemDocument,
} from "@/lib/product-lab/item-document-store";
import { loadOffer, replaceOfferItems } from "@/lib/product-lab/store";

type Params = { params: Promise<{ offerId: string; itemId: string }> };

/** The item's editable document, for the document editor in this browser. Anyone the offer is shared with. */
export async function GET(_request: AppRequest, { params }: Params) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId, itemId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "viewer");
		const document = await loadItemDocument(supabase, { offerId, itemId });
		return Response.json({ document });
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
}

/** Keeps the item's editable document (built or edited in a browser). Editors and the owner. */
export async function PUT(request: AppRequest, { params }: Params) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId, itemId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "editor");
		const length = Number(request.headers.get("content-length") ?? 0);
		if (length > 4_400_000) return Response.json({ error: "The document is too large to keep on the server." }, { status: 413 });
		const bundle = parseItemDocumentBundle(await request.json().catch(() => null));
		const offer = await loadOffer(supabase, offerId);
		const item = offer?.items.find((i) => i.id === itemId);
		if (!offer || !item) return Response.json({ error: "Not found" }, { status: 404 });
		await saveItemDocument(supabase, { offerId, itemId, bundle, userId });
		// The item names the document, so every browser opens the same one.
		if (item.documentId !== bundle.record.id) {
			await replaceOfferItems(
				supabase,
				offerId,
				offer.items.map((i) => (i.id === itemId ? { ...i, documentId: bundle.record.id } : i)),
			);
		}
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof OfferAccessError || e instanceof ItemDocumentError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
