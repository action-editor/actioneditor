import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { attachStackItem, parseStackItem } from "@/lib/product-lab/stack";
import { loadOffer, replaceOfferItems } from "@/lib/product-lab/store";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "editor");
		const body = (await request.json()) as Record<string, unknown>;
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		let items = offer.items;
		if (
			(typeof body.libraryFileId === "string" && body.libraryFileId) ||
			(typeof body.documentId === "string" && body.documentId)
		) {
			items = attachStackItem({
				items,
				title: String(body.title ?? "Attached file"),
				libraryFileId: typeof body.libraryFileId === "string" ? body.libraryFileId : undefined,
				documentId: typeof body.documentId === "string" ? body.documentId : undefined,
				kind: body.kind === "pdf" || body.kind === "worksheet" || body.kind === "file" ? body.kind : undefined,
				source: body.source === "uploaded" ? "uploaded" : "attached",
				brief: typeof body.brief === "string" ? body.brief : undefined,
				valueUsd: Number(body.valueUsd) || 0,
			});
		} else {
			const parsed = parseStackItem({ ...body, status: "draft", source: "generated" }, items.length);
			if (!parsed) return Response.json({ error: "Invalid item" }, { status: 400 });
			items = [...items, { ...parsed, sortOrder: items.length }];
		}
		await replaceOfferItems(supabase, offerId, items);
		return Response.json({ items });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
