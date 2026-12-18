/**
 * Open legacy .doc (OLE) locally via CFB + best-effort text extraction.
 */
import * as CFB from "cfb";
import { layoutBlocksIntoDocument } from "../docx/layout-docx-pages";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type { DocumentAsset, DocumentModel } from "../model/types";
import { extractTextFromOleStream, findStream } from "./extract-ole-text";

export type OpenDocProgress = {
	phase: "reading" | "parsing" | "pages" | "done";
	message: string;
};

export async function openLocalDocBinary(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenDocProgress) => void;
	},
): Promise<DocumentModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalDocBinary must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local .doc file…" });
	const bytes = new Uint8Array(await file.arrayBuffer());

	onProgress?.({
		phase: "parsing",
		message: "Parsing legacy Word document locally…",
	});
	const cfb = CFB.parse(bytes);
	const names = cfb.FileIndex.map((f) => f.name);
	const streamName = findStream(names, [
		"worddocument",
		"1table",
		"0table",
		"data",
	]);
	if (!streamName) {
		throw new Error(
			"Could not read this .doc file. Re-save as .docx in Word/LibreOffice and open that locally.",
		);
	}
	const entry = CFB.find(cfb, streamName);
	const content = entry?.content;
	if (!content) {
		throw new Error("Legacy .doc stream was empty or unreadable.");
	}
	const streamBytes =
		content instanceof Uint8Array
			? content
			: new Uint8Array(content as ArrayLike<number>);
	const paragraphs = extractTextFromOleStream(streamBytes);
	if (paragraphs.length === 0) {
		throw new Error(
			"No readable text found in this .doc. Re-save as .docx for better fidelity.",
		);
	}

	onProgress?.({ phase: "pages", message: "Laying out extracted text…" });
	let doc = createBlankDocument({
		id: options?.documentId,
		title: file.name.replace(/\.doc$/i, "") || "Document",
	});
	doc = layoutBlocksIntoDocument(
		doc,
		paragraphs.map((text) => ({ type: "paragraph" as const, text })),
	);

	const sourceAssetId = newId("asset");
	const sourceAsset: DocumentAsset = {
		id: sourceAssetId,
		mime: "application/msword",
		name: file.name,
		byteLength: bytes.byteLength,
	};
	doc.assets.push(sourceAsset);
	doc.sourceAssetId = sourceAssetId;
	doc.sourceKind = "doc";
	doc.sourceFileName = file.name;
	await saveLocalAsset(doc.id, sourceAssetId, bytes);

	onProgress?.({
		phase: "done",
		message: "Legacy .doc opened locally (lossy). Export will be .docx/.pdf/.pptx.",
	});
	return touchDocument(doc);
}
