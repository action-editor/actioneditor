/**
 * Server-runtime MCP tools for Product Lab — plan and build low-ticket offers.
 * Mirrors /api/product-lab/* and uses owner-attributed writes (same as pipelines).
 */

import { generateInviteToken } from "@/lib/auth/invite-token";
import {
	OfferAccessError,
	assertOfferAccess,
	canGenerateOnOffer,
	listOfferShares,
	listSharedOffers,
	resolvePendingOfferInvites,
	type OfferRole,
} from "@/lib/product-lab/access";
import { ownerIsEntitled } from "@/lib/product-lab/auth";
import { buildStackItem } from "@/lib/product-lab/build-item";
import { duplicateOffer } from "@/lib/product-lab/duplicate";
import { acceptOfferInvite, OfferInviteError, revokeOfferInvite } from "@/lib/product-lab/invite";
import { parseProductLabIntake } from "@/lib/product-lab/intake";
import { buildListingKit } from "@/lib/product-lab/listing";
import { rewriteListingKit } from "@/lib/product-lab/listing-rewrite";
import { runProductLabPlan } from "@/lib/product-lab/run-plan";
import { attachStackItem, parseStackItem, patchStackItem, removeStackItem, reorderStack } from "@/lib/product-lab/stack";
import {
	loadOffer,
	replaceOfferItems,
	updateOfferPlan,
	type OfferRecord,
} from "@/lib/product-lab/store";
import { packOfferZip } from "@/lib/product-lab/zip-pack";
import { ASSET_KINDS, strategyForType, TYPE_CATALOG, PRODUCT_TYPES } from "@/lib/product-lab";
import {
	McpToolError,
	optBool,
	optString,
	reqString,
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
} from "../types";
import { revokeOrThrow, shareMcpError } from "@/lib/mcp/share-errors";
import { classifyRevokeTarget, SHARE_SPECS } from "@/lib/share/revoke";

const OFFER_ROW: JsonSchemaNode = {
	type: "object",
	additionalProperties: true,
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		status: { type: "string" },
		role: { type: "string" },
	},
};

async function assertOffer(
	ctx: McpToolContext,
	offerId: string,
	role: OfferRole,
) {
	try {
		return await assertOfferAccess(ctx.supabase, offerId, ctx.userId, role);
	} catch (e) {
		if (e instanceof OfferAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

async function itemJobs(ctx: McpToolContext, items: OfferRecord["items"]) {
	const ids = items.map((i) => i.jobId).filter((id): id is string => !!id);
	if (!ids.length) return [];
	const { data } = await ctx.supabase
		.from("mcp_jobs")
		.select("id, tool, status, error, updated_at")
		.in("id", ids);
	return (data ?? []).map((row) => ({
		jobId: row.id as string,
		tool: row.tool as string,
		status: row.status as string,
		error: (row.error as string | null) ?? null,
		updatedAt: row.updated_at as string,
	}));
}

function summarize(offer: OfferRecord, role?: string) {
	return {
		id: offer.id,
		name: offer.name,
		status: offer.status,
		productType: offer.plan?.productType ?? null,
		priceUsd: offer.plan?.priceUsd ?? offer.intake.priceUsd,
		itemCount: offer.items.length,
		updatedAt: offer.updatedAt,
		role: role ?? "owner",
		items: offer.items.map((i) => ({
			id: i.id,
			title: i.title,
			role: i.role,
			kind: i.kind,
			status: i.status,
			valueUsd: i.valueUsd,
			pipelineId: i.pipelineId ?? null,
			libraryFileId: i.libraryFileId ?? null,
		})),
	};
}

export const productLabTools: ToolDef[] = [
	{
		name: "product_lab_catalog",
		description:
			"Product Lab type catalog and strategy copy. Read this before product_lab_plan. Mini membership is a 4-week content pack + how-to, not a hosted paywall. We do not create a checkout.",
		runtime: "server",
		inputSchema: { type: "object", properties: {}, required: [] },
		outputSchema: { type: "object", additionalProperties: true },
		async handler() {
			return {
				types: PRODUCT_TYPES.map((id) => ({
					id,
					label: TYPE_CATALOG[id].label,
					summary: TYPE_CATALOG[id].summary,
					slots: TYPE_CATALOG[id].slots.map((s) => ({
						role: s.role,
						kind: s.kind,
						title: s.titleSuffix,
					})),
				})),
				priceBands: [7, 17, 27],
				priceRange: { min: 1, max: 999, sweetSpot: [5, 27] },
				note: "Maker, not store: zip + listing copy. User lists it on their own store or Gumroad.",
			};
		},
	},
	{
		name: "product_lab_list",
		description:
			"List Product Lab offers the caller owns or that were shared with them. Returns id, name, type, price, item count, role.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: { offers: { type: "array", items: OFFER_ROW } },
			required: ["offers"],
		},
		async handler(_args, ctx) {
			await resolvePendingOfferInvites(ctx.supabase, ctx.userId);
			const { data: owned, error } = await ctx.supabase
				.from("product_lab_offers")
				.select("*")
				.eq("user_id", ctx.userId)
				.order("updated_at", { ascending: false });
			if (error) throw new McpToolError(error.message, 500);
			const out = [];
			for (const row of owned ?? []) {
				const rec = await loadOffer(ctx.supabase, row.id as string);
				if (rec) out.push(summarize(rec, "owner"));
			}
			const seen = new Set(out.map((o) => o.id));
			for (const shared of await listSharedOffers(ctx.supabase, ctx.userId)) {
				if (seen.has(shared.id)) continue;
				const rec = await loadOffer(ctx.supabase, shared.id);
				if (rec) out.push(summarize(rec, shared.role));
			}
			return { offers: out };
		},
	},
	{
		name: "product_lab_get",
		description: "Get one Product Lab offer: plan, intake, strategy, stack items, listing kit.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "viewer");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Offer not found", 404);
			const kit = offer.plan
				? buildListingKit(offer.plan, offer.items, offer.strategy?.listingKit)
				: null;
			const entitled = await ownerIsEntitled(membership.ownerId);
			const collaborators =
				membership.role === "owner" ? await listOfferShares(ctx.supabase, membership.offerId, ctx.userId) : null;
			return {
				offer: { ...offer, collabSnapshot: undefined },
				membership: {
					role: membership.role,
					ownerId: membership.ownerId,
					collaboratorsMayGenerate: membership.collaboratorsMayGenerate,
				},
				ownerEntitled: entitled,
				canGenerate: canGenerateOnOffer(membership) && entitled,
				listingKit: kit,
				jobs: await itemJobs(ctx, offer.items),
				shares: collaborators?.shares ?? undefined,
				invites: collaborators?.invites ?? undefined,
				poll: "For image/video items still generating, poll product_lab_status or mcp_job_status with the item jobId.",
			};
		},
	},
	{
		name: "product_lab_create",
		description:
			"Create a Product Lab offer from optional intake and/or an existing plan JSON. Prefer product_lab_plan to fill the stack.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				intake: { type: "object", additionalProperties: true },
				plan: { type: "object", additionalProperties: true },
			},
			required: [],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const intake = parseProductLabIntake(args.intake) ?? {
				niche: "",
				problem: "",
				audience: "",
				priceUsd: 17 as const,
				productType: "auto" as const,
			};
			const { parseProductPlan } = await import("@/lib/product-lab/plan");
			const { plannedBy } = await import("@/lib/product-lab/planned-by");
			const parsedPlan = parseProductPlan(args.plan);
			// A plan the agent wrote itself says so, unless it came from product_lab_plan.
			const plan = parsedPlan ? { ...parsedPlan, plannedBy: parsedPlan.plannedBy ?? plannedBy("agent") } : null;
			const { data, error } = await ctx.supabase
				.from("product_lab_offers")
				.insert(
					{
						user_id: ctx.userId,
						name: plan?.name || optString(args, "name") || "Untitled offer",
						status: "draft",
						intake,
						plan: plan ?? null,
						strategy: plan ? strategyForType(plan.productType) : null,
					},
				)
				.select("id")
				.single();
			if (error || !data) throw new McpToolError(error?.message ?? "Create failed", 500);
			if (plan) await replaceOfferItems(ctx.supabase, data.id as string, plan.assets);
			const offer = await loadOffer(ctx.supabase, data.id as string);
			return { offer: offer ? summarize(offer, "owner") : { id: data.id } };
		},
	},
	{
		name: "product_lab_update",
		description:
			"Patch offer name, intake, plan JSON, collaboratorsMayGenerate (owner), or outline. Editor+. Does not rebuild files unless replaceStack is true.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				name: { type: "string" },
				intake: { type: "object", additionalProperties: true },
				plan: { type: "object", additionalProperties: true },
				replaceStack: { type: "boolean" },
				collaboratorsMayGenerate: { type: "boolean" },
			},
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			const { parseProductPlan } = await import("@/lib/product-lab/plan");
			const plan = args.plan ? parseProductPlan(args.plan) : undefined;
			const intake = args.intake ? parseProductLabIntake(args.intake) : undefined;
			if (typeof args.collaboratorsMayGenerate === "boolean") {
				if (membership.role !== "owner") throw new McpToolError("Owner only", 403);
				await ctx.supabase
					.from("product_lab_offers")
					.update({
						collaborators_may_generate: args.collaboratorsMayGenerate,
						updated_at: new Date().toISOString(),
					})
					.eq("id", membership.offerId);
			}
			if (plan || intake || optString(args, "name")) {
				const current = await loadOffer(ctx.supabase, membership.offerId);
				const { plannedBy } = await import("@/lib/product-lab/planned-by");
				// An edit keeps who planned it; a plan with no record of its own is the agent's.
				const stamped = plan
					? { ...plan, plannedBy: plan.plannedBy ?? current?.plan?.plannedBy ?? plannedBy("agent") }
					: undefined;
				await updateOfferPlan(ctx.supabase, membership.offerId, {
					name: optString(args, "name") || plan?.name,
					plan: stamped,
					previousPlan: plan && args.replaceStack === true ? current?.plan ?? null : undefined,
					intake: intake ?? undefined,
					replaceItems: args.replaceStack === true,
				});
			}
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			return { offer: offer ? summarize(offer, membership.role) : null };
		},
	},
	{
		name: "product_lab_delete",
		description: "Delete a Product Lab offer. Owner only. Does not delete library files or pipelines.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "owner");
			const { error } = await ctx.supabase.from("product_lab_offers").delete().eq("id", membership.offerId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "product_lab_duplicate",
		description:
			"Copy an offer you can view. Generated file/pipeline refs are cleared so the copy is a draft stack you can rebuild.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "viewer");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Offer not found", 404);
			const id = await duplicateOffer(ctx.supabase, offer, ctx.userId);
			const copy = await loadOffer(ctx.supabase, id);
			return { offer: copy ? summarize(copy, "owner") : { id } };
		},
	},
	{
		name: "product_lab_plan",
		description:
			"Plan a low-ticket offer with AI (two passes on a cloud editor box) or a starter outline if no box is free. Pass intake (niche, problem, audience, priceUsd any 1–999, best 5–27, productType or auto, optional media[], presenterId). Optional offerId writes previous_plan; replaceStack:true replaces items. Jobs run as the offer owner.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				replaceStack: { type: "boolean" },
				intake: { type: "object", additionalProperties: true },
			},
			required: ["intake"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const intake = parseProductLabIntake(args.intake);
			if (!intake) throw new McpToolError("intake required");
			const offerId = optString(args, "offerId");
			let actorId = ctx.userId;
			if (offerId) {
				const membership = await assertOffer(ctx, offerId, "editor");
				actorId = membership.ownerId;
			}
			const result = await runProductLabPlan({ userId: actorId, intake });
			let savedId = offerId;
			if (offerId) {
				const current = await loadOffer(ctx.supabase, offerId);
				await updateOfferPlan(ctx.supabase, offerId, {
					name: result.plan.name,
					plan: result.plan,
					previousPlan: current?.plan ?? null,
					intake,
					replaceItems: args.replaceStack === true,
					mergeKeepReady: args.replaceStack !== true,
				});
			} else {
				const { data, error } = await ctx.supabase
					.from("product_lab_offers")
					.insert(
						{
							user_id: ctx.userId,
							name: result.plan.name,
							status: "draft",
							intake,
							plan: result.plan,
							strategy: strategyForType(result.plan.productType),
						},
					)
					.select("id")
					.single();
				if (error || !data) throw new McpToolError(error?.message ?? "Save failed", 500);
				await replaceOfferItems(ctx.supabase, data.id as string, result.plan.assets);
				savedId = data.id as string;
			}
			return {
				offerId: savedId ?? null,
				plan: result.plan,
				heuristic: result.heuristic,
				message: result.message,
				strategy: strategyForType(result.plan.productType),
			};
		},
	},
	{
		name: "product_lab_rewrite_listing",
		description:
			"Rewrite sales copy / email / social posts for an offer (one extra Qwen pass). Falls back to the template kit if the planner box is cold. Editor+; uses the owner's entitlement.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			if (!canGenerateOnOffer(membership)) throw new McpToolError("Owner disabled collaborator generate.", 403);
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer?.plan) throw new McpToolError("Plan missing", 400);
			const entitled = await ownerIsEntitled(membership.ownerId);
			const rewritten = entitled
				? await rewriteListingKit({ userId: membership.ownerId, plan: offer.plan, items: offer.items })
				: { kit: buildListingKit(offer.plan, offer.items), heuristic: true };
			const strategy = {
				...(offer.strategy ?? strategyForType(offer.plan.productType)),
				listingKit: rewritten.kit,
			};
			await ctx.supabase
				.from("product_lab_offers")
				.update({ strategy, updated_at: new Date().toISOString() })
				.eq("id", membership.offerId);
			return { kit: rewritten.kit, heuristic: rewritten.heuristic };
		},
	},
	{
		name: "product_lab_add_item",
		description: "Add a generated draft stack item (title, kind, role, brief). Editor+.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				title: { type: "string" },
				kind: { type: "string", enum: [...ASSET_KINDS] },
				role: { type: "string", enum: ["core", "bonus", "extra"] },
				brief: { type: "string" },
				valueUsd: { type: "number" },
			},
			required: ["offerId", "title", "kind"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const parsed = parseStackItem(
				{
					title: reqString(args, "title"),
					kind: reqString(args, "kind"),
					role: optString(args, "role") || "bonus",
					brief: optString(args, "brief") || "",
					valueUsd: typeof args.valueUsd === "number" ? args.valueUsd : 0,
					source: "generated",
					status: "draft",
				},
				offer.items.length,
			);
			if (!parsed) throw new McpToolError("Invalid item");
			const items = [...offer.items, { ...parsed, sortOrder: offer.items.length }];
			await replaceOfferItems(ctx.supabase, membership.offerId, items);
			return { items };
		},
	},
	{
		name: "product_lab_attach_file",
		description:
			"Attach an existing library file (url or media file id) as a ready stack extra. Editor+. Does not invent a blob.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				title: { type: "string" },
				libraryFileId: { type: "string", description: "media_files id, https URL, or omit when attaching a /document" },
				documentId: { type: "string", description: "Local /document id" },
				kind: { type: "string", enum: ["file", "pdf", "worksheet"] },
				source: { type: "string", enum: ["attached", "uploaded"] },
			},
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const libraryFileId = optString(args, "libraryFileId");
			const documentId = optString(args, "documentId");
			if (!libraryFileId && !documentId) {
				throw new McpToolError("libraryFileId or documentId required");
			}
			const kindRaw = optString(args, "kind");
			const items = attachStackItem({
				items: offer.items,
				title: optString(args, "title") || "Attached file",
				libraryFileId,
				documentId,
				kind:
					kindRaw === "pdf" || kindRaw === "worksheet" || kindRaw === "file"
						? kindRaw
						: undefined,
				source: args.source === "uploaded" ? "uploaded" : "attached",
			});
			await replaceOfferItems(ctx.supabase, membership.offerId, items);
			return { items };
		},
	},
	{
		name: "product_lab_update_item",
		description:
			"Patch one item title/brief/value. Brief/title change marks a generated ready item draft. Pass orderedIds to reorder the whole stack.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				itemId: { type: "string" },
				title: { type: "string" },
				brief: { type: "string" },
				valueUsd: { type: "number" },
				orderedIds: { type: "array", items: { type: "string" } },
			},
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			let items = offer.items;
			if (Array.isArray(args.orderedIds)) {
				items = reorderStack(items, args.orderedIds as string[]);
			} else {
				const itemId = reqString(args, "itemId");
				if (!items.some((item) => item.id === itemId)) {
					throw new McpToolError(`No item ${itemId} on this offer. Nothing changed.`, 404);
				}
				if (typeof args.valueUsd === "number" && args.valueUsd < 0) {
					throw new McpToolError("valueUsd cannot be negative. Nothing changed.");
				}
				items = patchStackItem(items, itemId, {
					title: optString(args, "title"),
					brief: optString(args, "brief"),
					valueUsd: typeof args.valueUsd === "number" ? args.valueUsd : undefined,
				});
			}
			await replaceOfferItems(ctx.supabase, membership.offerId, items);
			return { items };
		},
	},
	{
		name: "product_lab_remove_item",
		description: "Unlink a stack item. Does not delete the library file, document, or pipeline.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" }, itemId: { type: "string" } },
			required: ["offerId", "itemId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const itemId = reqString(args, "itemId");
			if (!offer.items.some((item) => item.id === itemId)) {
				throw new McpToolError(`No item ${itemId} on this offer. Nothing changed.`, 404);
			}
			await replaceOfferItems(
				ctx.supabase,
				membership.offerId,
				removeStackItem(offer.items, itemId),
			);
			return { ok: true };
		},
	},
	{
		name: "product_lab_build_item",
		description:
			"Build or regenerate one stack item as the offer owner. PDFs/worksheets are generated on the server for MCP. Images use Qwen-Image. Video creates a one-shot pipeline (agent/posting off) and enqueues generate_run when templates exist. Max one generating video per offer. Viewers cannot generate.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				itemId: { type: "string" },
			},
			required: ["offerId", "itemId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			if (!canGenerateOnOffer(membership)) throw new McpToolError("Owner disabled collaborator generate.", 403);
			if (!(await ownerIsEntitled(membership.ownerId))) {
				throw new McpToolError("The offer owner needs a paid plan or trial to generate.", 403);
			}
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const item = offer.items.find((i) => i.id === reqString(args, "itemId"));
			if (!item) throw new McpToolError("Item not found", 404);
			const result = await buildStackItem({
				offerId: membership.offerId,
				ownerId: membership.ownerId,
				actorId: ctx.userId,
				item,
				plan: offer.plan,
				items: offer.items,
				presenterId: offer.intake.presenterId,
				preferServerDocs: true,
			});
			const items = offer.items.map((i) => (i.id === item.id ? result.item : i));
			await replaceOfferItems(ctx.supabase, membership.offerId, items);
			return {
				item: result.item,
				error: result.error ?? null,
				needsClient: result.needsClient ?? null,
				jobId: result.item.jobId ?? null,
				poll:
					result.item.status === "generating" && result.item.jobId
						? "Poll mcp_job_status with this jobId, then product_lab_get. Images/video need a signed-in tab or occupied Chrome worker (preferContainer)."
						: null,
			};
		},
	},
	{
		name: "product_lab_build",
		description: "Build every draft/failed stack item. Same rules as product_lab_build_item. Editor+ on the owner's plan.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "editor");
			if (!canGenerateOnOffer(membership)) throw new McpToolError("Owner disabled collaborator generate.", 403);
			if (!(await ownerIsEntitled(membership.ownerId))) {
				throw new McpToolError("The offer owner needs a paid plan or trial to generate.", 403);
			}
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const results = [];
			let items = offer.items;
			for (const item of offer.items.filter((i) => i.status === "draft" || i.status === "failed")) {
				const result = await buildStackItem({
					offerId: membership.offerId,
					ownerId: membership.ownerId,
					actorId: ctx.userId,
					item,
					plan: offer.plan,
					items: offer.items,
					presenterId: offer.intake.presenterId,
					preferServerDocs: true,
				});
				items = items.map((i) => (i.id === item.id ? result.item : i));
				results.push({
					id: item.id,
					status: result.item.status,
					error: result.error ?? null,
				});
			}
			await replaceOfferItems(ctx.supabase, membership.offerId, items);
			return {
				results,
				items,
				jobs: results.map((r) => r.id && items.find((i) => i.id === r.id)?.jobId).filter(Boolean),
				poll: "PDFs/XLSX are ready immediately. For image/video poll product_lab_status or mcp_job_status. Needs a signed-in tab or occupied Chrome worker.",
			};
		},
	},
	{
		name: "product_lab_zip",
		description:
			"Build a listing-kit zip (README, listing/, human filenames) and return a signed zipUrl plus per-file URLs. Sharees can download. Does not create a store product.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "viewer");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer?.plan) throw new McpToolError("Plan missing", 400);
			return packOfferZip(ctx.supabase, offer);
		},
	},
	{
		name: "product_lab_share",
		description:
			"Owner: share with a user identifier or email (pending invite), or mint an open link (link:true). role editor|viewer.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				userIdentifier: { type: "string" },
				role: { type: "string", enum: ["editor", "viewer"] },
				link: { type: "boolean" },
			},
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "owner");
			const asked = optString(args, "role");
			if (optBool(args, "link") === true) {
				// Link invites default to editor, as the invites route does.
				const role = asked === "viewer" ? "viewer" : "editor";
				const token = generateInviteToken();
				const { data, error } = await ctx.supabase
					.from("product_lab_offer_invites")
					.insert({
						offer_id: membership.offerId,
						role,
						token,
						created_by: ctx.userId,
					})
					.select("id, token, role")
					.single();
				if (error || !data) throw shareMcpError(error, "offer");
				return {
					ok: true,
					invite: data,
					path: `/app/product-lab-invite/${data.token}`,
				};
			}
			if (!optString(args, "userIdentifier")) {
				throw new McpToolError("userIdentifier or link:true required");
			}
			// A direct share (or its pending email invite) defaults to viewer, as the shares route does.
			const role = asked === "editor" ? "editor" : "viewer";
			const identifier = reqString(args, "userIdentifier");
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, identifier);
			if (!resolved.ok) {
				if (identifier.includes("@") && resolved.status === 404) {
					const { data, error } = await ctx.supabase
						.from("product_lab_offer_invites")
						.insert({
							offer_id: membership.offerId,
							email: identifier.toLowerCase(),
							role,
							token: generateInviteToken(),
							created_by: ctx.userId,
						})
						.select("id, email, role")
						.single();
					if (error) throw shareMcpError(error, "offer");
					return { ok: true, pending: true, invite: data };
				}
				throw new McpToolError(resolved.error, resolved.status);
			}
			if (resolved.userId === ctx.userId) throw new McpToolError("You cannot share an offer with yourself");
			const { data: share, error } = await ctx.supabase
				.from("product_lab_offer_shares")
				.upsert(
					{
						offer_id: membership.offerId,
						user_id: resolved.userId,
						role,
						added_by: ctx.userId,
					},
					{ onConflict: "offer_id,user_id" },
				)
				.select("id, user_id, role")
				.single();
			if (error) throw shareMcpError(error, "offer");
			return { ok: true, share };
		},
	},
	{
		name: "product_lab_unshare",
		description: "Remove a share (owner, or leave your own). Pass userId or email of the sharee, or omit to leave.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" }, userId: { type: "string" }, email: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
		async handler(args, ctx) {
			const offerId = reqString(args, "offerId");
			const named = optString(args, "userId") || optString(args, "email");
			const membership = await assertOffer(ctx, offerId, "viewer");
			if (named && named !== ctx.userId) {
				if (membership.role !== "owner") throw new McpToolError("Not authorized", 403);
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.productLabOffer, membership.offerId, named);
				return { ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites };
			}
			const { error } = await ctx.supabase
				.from("product_lab_offer_shares")
				.delete()
				.eq("offer_id", membership.offerId)
				.eq("user_id", ctx.userId);
			if (error) throw shareMcpError(error, "offer");
			return { ok: true };
		},
	},
	{
		name: "product_lab_list_shares",
		description:
			"Owner: list collaborators and pending email/link invites for an offer. Tokens are included so you can send the accept path.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "owner");
			const listed = await listOfferShares(ctx.supabase, membership.offerId, ctx.userId);
			return {
				shares: listed.shares,
				invites: listed.invites.map((i) => ({
					...i,
					path: `/app/product-lab-invite/${i.token}`,
				})),
			};
		},
	},
	{
		name: "product_lab_revoke_invite",
		description: "Owner: revoke an unused invite by invite id from product_lab_list_shares, or by the email it was sent to.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" }, inviteId: { type: "string" } },
			required: ["offerId", "inviteId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "owner");
			const inviteId = reqString(args, "inviteId");
			if (classifyRevokeTarget(inviteId).kind === "email") {
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.productLabOffer, membership.offerId, inviteId);
				return { ok: true, revokedInvites: out.revokedInvites, removedShares: out.removedShares };
			}
			try {
				await revokeOfferInvite(ctx.supabase, membership.offerId, inviteId);
			} catch (e) {
				if (e instanceof OfferInviteError) throw new McpToolError(e.message, e.status);
				throw e;
			}
			return { ok: true };
		},
	},
	{
		name: "product_lab_accept_invite",
		description:
			"Accept a Product Lab invite token (from product_lab_share link or email). Adds the caller as editor/viewer. Owners accepting their own link get role owner.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { token: { type: "string" } },
			required: ["token"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await acceptOfferInvite(ctx.supabase, reqString(args, "token"), ctx.userId);
			} catch (e) {
				if (e instanceof OfferInviteError) throw new McpToolError(e.message, e.status);
				throw e;
			}
		},
	},
	{
		name: "product_lab_status",
		description:
			"Poll an offer: item statuses, mcp_jobs for image/video, ownerEntitled, canGenerate. Use after product_lab_build until generating items are ready or failed.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { offerId: { type: "string" } },
			required: ["offerId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const membership = await assertOffer(ctx, reqString(args, "offerId"), "viewer");
			const offer = await loadOffer(ctx.supabase, membership.offerId);
			if (!offer) throw new McpToolError("Not found", 404);
			const entitled = await ownerIsEntitled(membership.ownerId);
			const jobs = await itemJobs(ctx, offer.items);
			return {
				offerId: offer.id,
				name: offer.name,
				ownerEntitled: entitled,
				canGenerate: canGenerateOnOffer(membership) && entitled,
				membership: {
					role: membership.role,
					ownerId: membership.ownerId,
					collaboratorsMayGenerate: membership.collaboratorsMayGenerate,
				},
				items: offer.items.map((i) => ({
					id: i.id,
					title: i.title,
					kind: i.kind,
					status: i.status,
					jobId: i.jobId ?? null,
					pipelineId: i.pipelineId ?? null,
					libraryFileId: i.libraryFileId ?? null,
					documentId: i.documentId ?? null,
				})),
				jobs,
				generating: offer.items.filter((i) => i.status === "generating").length,
				ready: offer.items.filter((i) => i.status === "ready").length,
				failed: offer.items.filter((i) => i.status === "failed").length,
			};
		},
	},
	{
		name: "product_lab_list_local_documents",
		description:
			"DO NOT CALL unless the user already has the app open on a desktop browser. Lists page/workbook documents in that browser's IndexedDB (/document). A phone, a headless worker, and the Salad editor images do not have those files. If no desktop tab is open, ask them to open the app on a computer and stop. Then product_lab_attach_local_document.",
		runtime: "browser",
		inputSchema: { type: "object", properties: {}, required: [] },
		outputSchema: { type: "object", additionalProperties: true },
	},
	{
		name: "product_lab_attach_local_document",
		description:
			"DO NOT CALL unless the user already has the app open on a desktop browser. Attach a local /document to an offer: export PDF or XLSX in that tab, upload to the owner's library, and add a ready stack extra. Those files live in that browser's IndexedDB. A phone, a headless worker, and the Salad editor images cannot run it. If no desktop tab is open, ask them to open the app on a computer and stop. Editor+.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				offerId: { type: "string" },
				documentId: { type: "string" },
			},
			required: ["offerId", "documentId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
	},
];
