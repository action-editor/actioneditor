/**
 * Open .docx locally via JSZip + OOXML text extraction (lossy pagination).
 */
import { parseDocxBytes } from "@/lib/doc-parse/office";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type { DocumentAsset, DocumentModel } from "../model/types";
import { layoutBlocksIntoDocument } from "./layout-docx-pages";

export type OpenDocxProgress = {
	phase: "reading" | "parsing" | "pages" | "done";
	message: string;
};

export async function openLocalDocxFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenDocxProgress) => void;
	},
): Promise<DocumentModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalDocxFile must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local Word file…" });
	const bytes = await file.arrayBuffer();

	onProgress?.({ phase: "parsing", message: "Parsing DOCX in your browser…" });
	const blocks = await parseDocxBytes(bytes);
	onProgress?.({ phase: "pages", message: "Laying out pages locally…" });

	let doc = createBlankDocument({
		id: options?.documentId,
		title: file.name.replace(/\.docx$/i, "") || "Document",
	});
	doc = layoutBlocksIntoDocument(doc, blocks);

	const sourceAssetId = newId("asset");
	const sourceAsset: DocumentAsset = {
		id: sourceAssetId,
		mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		name: file.name,
		byteLength: bytes.byteLength,
	};
	doc.assets.push(sourceAsset);
	doc.sourceAssetId = sourceAssetId;
	doc.sourceKind = "docx";
	doc.sourceFileName = file.name;
	await saveLocalAsset(doc.id, sourceAssetId, bytes);

	onProgress?.({ phase: "done", message: "Local DOCX ready (paginated layout)." });
	return touchDocument(doc);
}
