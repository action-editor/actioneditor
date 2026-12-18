import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { resolveOfferFileUrl } from "@/lib/product-lab/resolve-file";
import { patchStackItem, removeStackItem, reorderStack } from "@/lib/product-lab/stack";
import { loadOffer, replaceOfferItems } from "@/lib/product-lab/store";

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string; itemId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId, itemId } = await params;
	const supabase = getServiceSupabase();
	try {
		const membership = await assertOfferAccess(supabase, offerId, userId, "editor");
		const body = (await request.json()) as Record<string, unknown>;
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		let items = offer.items;
		if (Array.isArray(body.orderedIds)) {
			items = reorderStack(items, body.orderedIds as string[]);
		} else {
			items = patchStackItem(items, itemId, {
				title: typeof body.title === "string" ? body.title : undefined,
				brief: typeof body.brief === "string" ? body.brief : undefined,
				valueUsd: body.valueUsd !== undefined ? Number(body.valueUsd) : undefined,
				status: typeof body.status === "string" ? (body.status as never) : undefined,
				kind: typeof body.kind === "string" ? (body.kind as never) : undefined,
			});
			const row = items.find((i) => i.id === itemId);
			if (row) {
				if (typeof body.documentId === "string") row.documentId = body.documentId;
				// A file ref must resolve to the offer owner's own file: the pack
				// reads it on the owner's behalf (lib/product-lab/resolve-file.ts).
				for (const key of ["libraryFileId", "libraryFileUrl"] as const) {
					const ref = body[key];
					if (typeof ref !== "string") continue;
					const trimmed = ref.trim();
					if (trimmed && !(await resolveOfferFileUrl(supabase, membership.ownerId, trimmed))) {
						return Response.json({ error: "That file is not in the offer owner's library" }, { status: 400 });
					}
					row[key] = trimmed;
				}
				if (typeof body.pipelineId === "string") row.pipelineId = body.pipelineId;
				if (body.status === "ready") row.status = "ready";
			}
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

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ offerId: string; itemId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId, itemId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "editor");
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		await replaceOfferItems(supabase, offerId, removeStackItem(offer.items, itemId));
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
