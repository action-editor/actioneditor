import type { SupabaseClient } from "@supabase/supabase-js";
import { newStackItemId } from "./types";
import type { ProductLabIntake, ProductLabPlan, ProductLabStackItem } from "./types";
import { parseProductLabIntake } from "./intake";
import { parseProductPlan } from "./plan";
import { mergeKeepReadyItems, parseStackItem } from "./stack";
import { strategyForType } from "./strategy";
import type { ListingKit } from "./listing";

export function itemFromRow(row: Record<string, unknown>): ProductLabStackItem {
	return (
		parseStackItem(
			{
				id: row.id,
				role: row.role,
				kind: row.kind,
				source: row.source,
				title: row.title,
				brief: row.brief,
				valueUsd: row.value_usd,
				status: row.status,
				sortOrder: row.sort_order,
				prompts: row.prompts,
				documentId: row.document_id,
				libraryFileId: row.library_file_id,
				pipelineId: row.pipeline_id,
				jobId: row.job_id,
				lastBuiltBy: row.last_built_by,
			},
			Number(row.sort_order) || 0,
		) ?? {
			id: String(row.id),
			role: "bonus",
			kind: "file",
			source: "generated",
			title: String(row.title ?? "Item"),
			brief: String(row.brief ?? ""),
			valueUsd: Number(row.value_usd) || 0,
			status: "draft",
			sortOrder: Number(row.sort_order) || 0,
		}
	);
}

export function itemToRow(offerId: string, item: ProductLabStackItem): Record<string, unknown> {
	return {
		id: item.id.match(/^[0-9a-f-]{36}$/i) ? item.id : undefined,
		offer_id: offerId,
		role: item.role,
		kind: item.kind,
		source: item.source,
		title: item.title,
		brief: item.brief,
		value_usd: item.valueUsd,
		status: item.status,
		sort_order: item.sortOrder,
		prompts: item.prompts ?? null,
		document_id: item.documentId ?? null,
		library_file_id: item.libraryFileId ?? item.libraryFileUrl ?? null,
		pipeline_id: item.pipelineId ?? null,
		job_id: item.jobId ?? null,
		last_built_by: item.lastBuiltBy ?? null,
		updated_at: new Date().toISOString(),
	};
}

export type OfferRecord = {
	id: string;
	userId: string;
	name: string;
	status: string;
	intake: ProductLabIntake;
	plan: ProductLabPlan | null;
	previousPlan: ProductLabPlan | null;
	strategy: ReturnType<typeof strategyForType> | null;
	collaboratorsMayGenerate: boolean;
	items: ProductLabStackItem[];
	sharedRole?: "editor" | "viewer";
	ownerName?: string;
	updatedAt: string;
	createdAt: string;
	collabSnapshot?: string | null;
};

function asIntake(raw: unknown): ProductLabIntake {
	return (
		parseProductLabIntake(raw ?? {}) ?? {
			niche: "",
			problem: "",
			audience: "",
			priceUsd: 17,
			productType: "auto",
		}
	);
}

function encodeSnapshot(raw: unknown): string | null {
	if (!raw) return null;
	if (typeof raw === "string") return raw;
	if (raw instanceof Uint8Array) return Buffer.from(raw).toString("base64");
	if (typeof Buffer !== "undefined" && Buffer.isBuffer(raw)) return raw.toString("base64");
	return null;
}

export function offerFromRows(
	offer: Record<string, unknown>,
	itemRows: Record<string, unknown>[],
): OfferRecord {
	return {
		id: String(offer.id),
		userId: String(offer.user_id),
		name: String(offer.name ?? "Untitled offer"),
		status: String(offer.status ?? "draft"),
		intake: asIntake(offer.intake),
		plan: parseProductPlan(offer.plan),
		previousPlan: parseProductPlan(offer.previous_plan),
		strategy:
			offer.strategy && typeof offer.strategy === "object"
				? (offer.strategy as ReturnType<typeof strategyForType>)
				: null,
		collaboratorsMayGenerate: offer.collaborators_may_generate !== false,
		items: itemRows.map(itemFromRow).sort((a, b) => a.sortOrder - b.sortOrder),
		updatedAt: String(offer.updated_at ?? ""),
		createdAt: String(offer.created_at ?? ""),
		collabSnapshot: encodeSnapshot(offer.collab_snapshot),
	};
}

export async function loadOffer(
	supabase: SupabaseClient,
	offerId: string,
): Promise<OfferRecord | null> {
	const { data: offer } = await supabase
		.from("product_lab_offers")
		.select("*")
		.eq("id", offerId)
		.maybeSingle();
	if (!offer) return null;
	const { data: items } = await supabase
		.from("product_lab_stack_items")
		.select("*")
		.eq("offer_id", offerId)
		.order("sort_order", { ascending: true });
	return offerFromRows(offer as Record<string, unknown>, (items ?? []) as Record<string, unknown>[]);
}

export async function replaceOfferItems(
	supabase: SupabaseClient,
	offerId: string,
	items: ProductLabStackItem[],
): Promise<void> {
	// Write first, delete last: a row the database refuses leaves the offer as it
	// was. Deleting first lost the whole list when one item failed a constraint.
	const { data: existing, error: listError } = await supabase
		.from("product_lab_stack_items")
		.select("id")
		.eq("offer_id", offerId);
	if (listError) throw listError;
	const existingIds = new Set((existing ?? []).map((r) => String(r.id)));

	const rows = items.map((item, i) => itemToRow(offerId, { ...item, sortOrder: i }));
	const updates = rows.filter((r) => typeof r.id === "string" && existingIds.has(r.id));
	// A new row keeps its id when it has a uuid, and a plain insert means an id
	// held by another offer fails instead of moving that row here.
	const inserts = rows
		.filter((r) => !(typeof r.id === "string" && existingIds.has(r.id)))
		.map((r) => (r.id ? r : { ...r, id: newStackItemId() }));

	if (updates.length) {
		const { error } = await supabase
			.from("product_lab_stack_items")
			.upsert(updates, { onConflict: "id" });
		if (error) throw error;
	}
	if (inserts.length) {
		const { error } = await supabase.from("product_lab_stack_items").insert(inserts);
		if (error) throw error;
	}

	const kept = new Set(updates.map((r) => String(r.id)));
	const stale = [...existingIds].filter((id) => !kept.has(id));
	if (stale.length) {
		const { error } = await supabase
			.from("product_lab_stack_items")
			.delete()
			.eq("offer_id", offerId)
			.in("id", stale);
		if (error) throw error;
	}
}

export async function updateOfferPlan(
	supabase: SupabaseClient,
	offerId: string,
	opts: {
		name?: string;
		plan?: ProductLabPlan;
		previousPlan?: ProductLabPlan | null;
		intake?: ProductLabIntake;
		replaceItems?: boolean;
		mergeKeepReady?: boolean;
		listingKit?: ListingKit;
		strategy?: ReturnType<typeof strategyForType>;
	},
): Promise<void> {
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (opts.name) patch.name = opts.name;
	if (opts.plan) {
		patch.plan = opts.plan;
		const next = strategyForType(opts.plan.productType);
		if (opts.listingKit) next.listingKit = opts.listingKit;
		patch.strategy = next;
	}
	if (opts.strategy) patch.strategy = opts.strategy;
	if (opts.previousPlan !== undefined) patch.previous_plan = opts.previousPlan;
	if (opts.intake) patch.intake = opts.intake;
	const { error } = await supabase.from("product_lab_offers").update(patch).eq("id", offerId);
	if (error) throw error;
	if (opts.plan && opts.replaceItems) {
		await replaceOfferItems(supabase, offerId, opts.plan.assets);
	} else if (opts.plan && opts.mergeKeepReady) {
		const current = await loadOffer(supabase, offerId);
		await replaceOfferItems(
			supabase,
			offerId,
			mergeKeepReadyItems(current?.items ?? [], opts.plan.assets),
		);
	}
}
