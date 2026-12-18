import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import {
	loadOffer,
	replaceOfferItems,
	updateOfferPlan,
} from "@/lib/product-lab/store";
import { parseProductLabIntake, parseProductPlan } from "@/lib/product-lab";
import { ownerIsEntitled } from "@/lib/product-lab/auth";

export async function GET(
	_request: AppRequest,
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
		const entitled = await ownerIsEntitled(membership.ownerId);
		const { data: owner } = await supabase
			.from("users")
			.select("name")
			.eq("id", membership.ownerId)
			.maybeSingle();
		return Response.json({
			offer: {
				...offer,
				sharedRole: membership.role === "owner" ? undefined : membership.role,
				ownerName: (owner?.name as string | undefined) ?? undefined,
			},
			membership: {
				role: membership.role,
				ownerId: membership.ownerId,
				collaboratorsMayGenerate: membership.collaboratorsMayGenerate,
			},
			ownerEntitled: entitled,
		});
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		const membership = await assertOfferAccess(supabase, offerId, userId, "editor");
		const body = (await request.json()) as Record<string, unknown>;
		const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
		if (typeof body.name === "string") patch.name = body.name;
		if (typeof body.status === "string") patch.status = body.status;
		if (body.intake && typeof body.intake === "object") {
			const intake = parseProductLabIntake(body.intake);
			if (intake) patch.intake = intake;
		}
		if (typeof body.collaboratorsMayGenerate === "boolean" && membership.role === "owner") {
			patch.collaborators_may_generate = body.collaboratorsMayGenerate;
		}
		if (typeof body.collabSnapshot === "string") {
			patch.collab_snapshot = Buffer.from(body.collabSnapshot, "base64");
		}
		if (body.plan) {
			const plan = parseProductPlan(body.plan);
			if (plan) {
				const current = await loadOffer(supabase, offerId);
				await updateOfferPlan(supabase, offerId, {
					name: plan.name,
					plan,
					previousPlan: body.replaceStack ? current?.plan ?? null : undefined,
					// An outline edit keeps the strategy (and any rewritten listing); a new type starts fresh.
					strategy:
						body.replaceStack !== true && current?.plan?.productType === plan.productType
							? (current?.strategy ?? undefined)
							: undefined,
					replaceItems: body.replaceStack === true,
					mergeKeepReady: body.replaceStack !== true && body.mergeKeepReady === true,
				});
			}
		}
		if (Object.keys(patch).length > 1) {
			const { error } = await supabase.from("product_lab_offers").update(patch).eq("id", offerId);
			if (error) return Response.json({ error: error.message }, { status: 500 });
		}
		if (Array.isArray(body.items)) {
			const { parseStackItem } = await import("@/lib/product-lab/stack");
			const items = body.items
				.map((row: unknown, i: number) => parseStackItem(row, i))
				.filter((x): x is NonNullable<typeof x> => !!x);
			await replaceOfferItems(supabase, offerId, items);
		}
		const offer = await loadOffer(supabase, offerId);
		return Response.json({ offer });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "owner");
		const { error } = await supabase.from("product_lab_offers").delete().eq("id", offerId);
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof OfferAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
