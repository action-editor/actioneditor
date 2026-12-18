import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ownerIsEntitled, requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess, canGenerateOnOffer } from "@/lib/product-lab/access";
import { buildStackItem } from "@/lib/product-lab/build-item";
import { loadOffer, replaceOfferItems } from "@/lib/product-lab/store";

export const maxDuration = 120;

export async function POST(
	request: AppRequest,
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
		if (!(await ownerIsEntitled(membership.ownerId))) {
			return Response.json(
				{ error: "The offer owner needs a paid plan or trial to generate." },
				{ status: 403 },
			);
		}
		const offer = await loadOffer(supabase, offerId);
		if (!offer) return Response.json({ error: "Not found" }, { status: 404 });
		let body: Record<string, unknown> = {};
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			body = {};
		}
		const pending = offer.items.filter((i) => i.status === "draft" || i.status === "failed");
		const results = [];
		let items = offer.items;
		for (const item of pending) {
			const result = await buildStackItem({
				offerId,
				ownerId: membership.ownerId,
				actorId: userId,
				item,
				plan: offer.plan,
				presenterId: offer.intake.presenterId,
				projectId: typeof body.projectId === "string" ? body.projectId : undefined,
			});
			items = items.map((i) => (i.id === item.id ? result.item : i));
			results.push({
				id: item.id,
				needsClient: result.needsClient,
				error: result.error,
				status: result.item.status,
			});
		}
		await replaceOfferItems(supabase, offerId, items);
		return Response.json({ results, items });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
