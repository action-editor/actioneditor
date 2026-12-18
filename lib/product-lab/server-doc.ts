/**
 * A stack item's PDF or sheet made on the server, for an agent's build (the MCP tools): the same
 * document the Product Lab panel makes in the tab (item-document.ts), written out by the document
 * editor's own exporters (lib/document). The caller keeps the document itself too
 * (item-document-store.ts), so the panel opens that one in the editor.
 */
import { exportDocumentToPdfBytes } from "@/lib/document/export-pdf";
import { exportWorkbookToXlsxBytes } from "@/lib/document/export-xlsx";
import type { DocumentModel } from "@/lib/document/model/types";
import type { WorkbookModel } from "@/lib/document/sheet/types";
import { performStorageUpload } from "@/lib/storage/upload";
import type { ProductLabPlan, ProductLabStackItem } from "./types";
import { documentForItem } from "./item-document";
import { slugifyFilename } from "./stack";

async function uploadBytes(opts: {
	ownerId: string;
	offerId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	projectId?: string;
}): Promise<string> {
	const result = await performStorageUpload({
		role: "output",
		ledgerKind: "product-lab",
		resolve: {
			internalUserId: opts.ownerId,
			projectId: opts.projectId,
			activeGhlContext: null,
		},
		supabasePathPrefix: `${opts.ownerId}/product-lab/${opts.offerId}`,
		filename: opts.filename,
		contentType: opts.contentType,
		bytes: opts.bytes,
		privateSupabase: false,
	});
	return result.fileUrl;
}

export async function materializeServerDocument(opts: {
	ownerId: string;
	offerId: string;
	item: ProductLabStackItem;
	plan: ProductLabPlan | null;
	/** The offer's stack, for the files a calendar day names. */
	items?: ProductLabStackItem[];
	projectId?: string;
}): Promise<{ url: string; ext: string; record: DocumentModel | WorkbookModel }> {
	const made = documentForItem({ item: opts.item, plan: opts.plan, items: opts.items });
	let bytes: ArrayBuffer;
	if (made.ext === "xlsx") {
		bytes = await exportWorkbookToXlsxBytes(made.wb);
	} else {
		const pdf = await exportDocumentToPdfBytes(made.doc);
		bytes = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer;
	}
	const url = await uploadBytes({
		ownerId: opts.ownerId,
		offerId: opts.offerId,
		filename: `${slugifyFilename(opts.item.title)}.${made.ext}`,
		contentType:
			made.ext === "xlsx"
				? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
				: "application/pdf",
		bytes,
		projectId: opts.projectId,
	});
	return { url, ext: made.ext, record: made.ext === "xlsx" ? made.wb : made.doc };
}
