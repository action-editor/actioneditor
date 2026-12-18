import type { SupabaseClient } from "@supabase/supabase-js";
import { newStackItemId, type ProductLabStackItem } from "./types";
import { itemToRow, type OfferRecord } from "./store";

export function cloneItemsForDuplicate(items: ProductLabStackItem[]): ProductLabStackItem[] {
	return items.map((item, i) => ({
		...item,
		id: newStackItemId(),
		status: "draft" as const,
		sortOrder: i,
		documentId: undefined,
		libraryFileId: undefined,
		libraryFileUrl: undefined,
		pipelineId: undefined,
		jobId: undefined,
		lastBuiltBy: undefined,
	}));
}

export async function duplicateOffer(
	supabase: SupabaseClient,
	offer: OfferRecord,
	actorId: string,
): Promise<string> {
	const { data, error } = await supabase
		.from("product_lab_offers")
		.insert(
			{
				user_id: actorId,
				name: `${offer.name} (copy)`,
				status: "draft",
				intake: offer.intake,
				plan: offer.plan,
				previous_plan: null,
				strategy: offer.strategy,
				collaborators_may_generate: offer.collaboratorsMayGenerate,
			},
		)
		.select("id")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Duplicate failed");
	const id = data.id as string;
	if (offer.items.length) {
		const rows = cloneItemsForDuplicate(offer.items).map((copy) => {
			const row = itemToRow(id, copy);
			if (!row.id) delete row.id;
			return row;
		});
		const { error: itemErr } = await supabase.from("product_lab_stack_items").insert(rows);
		if (itemErr) throw new Error(itemErr.message);
	}
	return id;
}
