/**
 * The editable document behind a stack item, kept on the server (table
 * product_lab_item_documents): the document editor's model and its pictures. The exported PDF or
 * sheet is the file buyers get; this is what opens in the document editor on another device, for
 * a collaborator, or after an agent built the item. A browser still edits its own copy and sends
 * the newer one back (the Product Lab panel).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const TABLE = "product_lab_item_documents";

/** The most a stored document may weigh as JSON: under the 4.5 MB a request body may be on Vercel. */
export const ITEM_DOCUMENT_MAX_BYTES = 3_500_000;

/** A document as it travels: the editor's record and its pictures' bytes by asset id (base64). */
export type ItemDocumentBundle = {
	record: { id: string; kind: "pages" | "workbook"; title: string; updatedAt: string } & Record<string, unknown>;
	assets?: Record<string, string>;
};

export class ItemDocumentError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "ItemDocumentError";
	}
}

/** Checks a bundle from a request: a pages document or workbook with an id, within the size limit. */
export function parseItemDocumentBundle(input: unknown): ItemDocumentBundle {
	const body = input as { record?: Record<string, unknown>; assets?: unknown } | null;
	const record = body?.record;
	if (!record || typeof record !== "object" || Array.isArray(record)) throw new ItemDocumentError("A document is required.", 400);
	const kind = record.kind ?? "pages";
	if (typeof record.id !== "string" || !record.id || record.id.length > 120) throw new ItemDocumentError("The document has no id.", 400);
	if (kind !== "pages" && kind !== "workbook") throw new ItemDocumentError("Not a document the editor opens.", 400);
	if (kind === "pages" ? !Array.isArray(record.pages) || !Array.isArray(record.elements) : !Array.isArray(record.sheets)) {
		throw new ItemDocumentError("The document is incomplete.", 400);
	}
	let assets: Record<string, string> | undefined;
	if (body?.assets && typeof body.assets === "object" && !Array.isArray(body.assets)) {
		assets = {};
		for (const [id, value] of Object.entries(body.assets as Record<string, unknown>)) {
			if (typeof value === "string" && id.length <= 120) assets[id] = value;
		}
	}
	const bundle: ItemDocumentBundle = {
		record: {
			...record,
			id: record.id,
			kind,
			title: typeof record.title === "string" ? record.title : "",
			updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
		},
		...(assets && Object.keys(assets).length ? { assets } : {}),
	};
	if (JSON.stringify(bundle).length > ITEM_DOCUMENT_MAX_BYTES) throw new ItemDocumentError("The document is too large to keep on the server.", 413);
	return bundle;
}

export async function saveItemDocument(
	supabase: SupabaseClient,
	opts: { offerId: string; itemId: string; bundle: ItemDocumentBundle; userId?: string },
): Promise<void> {
	const { error } = await supabase.from(TABLE).upsert(
		{
			item_id: opts.itemId,
			offer_id: opts.offerId,
			document_id: opts.bundle.record.id,
			model: opts.bundle.record,
			assets: opts.bundle.assets ?? null,
			updated_by: opts.userId ?? null,
			updated_at: new Date().toISOString(),
		},
		{ onConflict: "item_id" },
	);
	if (error) throw error;
}

/** The stored document, or null when the item has none. */
export async function loadItemDocument(
	supabase: SupabaseClient,
	opts: { offerId: string; itemId: string },
): Promise<ItemDocumentBundle | null> {
	const { data, error } = await supabase
		.from(TABLE)
		.select("model, assets")
		.eq("item_id", opts.itemId)
		.eq("offer_id", opts.offerId)
		.maybeSingle();
	if (error) throw error;
	if (!data?.model) return null;
	return {
		record: data.model as ItemDocumentBundle["record"],
		...(data.assets ? { assets: data.assets as Record<string, string> } : {}),
	};
}
