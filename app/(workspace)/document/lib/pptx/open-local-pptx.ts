/**
 * Open .pptx locally via JSZip — one slide per page, positioned text (lossy).
 */
import { type PptxTextBox, parsePptxBytes } from "@/lib/doc-parse/office";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type {
	DocumentAsset,
	DocumentModel,
	DocumentPage,
	TextElement,
} from "../model/types";

export type OpenPptxProgress = {
	phase: "reading" | "parsing" | "pages" | "done";
	message: string;
	page?: number;
	totalPages?: number;
};

function toTextElement(box: PptxTextBox, pageId: string): TextElement {
	return {
		id: newId("el"),
		type: "text",
		pageId,
		x: box.x,
		y: box.y,
		width: Math.max(24, box.width),
		height: Math.max(box.fontSize * 1.4, box.height),
		rotation: 0,
		flow: "locked",
		text: box.text,
		fontFamily: "Helvetica, Arial, sans-serif",
		fontSize: box.fontSize,
		fontWeight: "normal",
		fontStyle: "normal",
		underline: false,
		fill: "#111827",
		lineHeight: 1.2,
		textAlign: "left",
	};
}

export async function openLocalPptxFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenPptxProgress) => void;
	},
): Promise<DocumentModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalPptxFile must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local PowerPoint file…" });
	const bytes = await file.arrayBuffer();

	onProgress?.({ phase: "parsing", message: "Parsing PPTX in your browser…" });
	const parsed = await parsePptxBytes(bytes, (i, total) =>
		onProgress?.({
			phase: "pages",
			page: i + 1,
			totalPages: total,
			message: `Reading slide ${i + 1} of ${total} locally…`,
		}),
	);
	const slideW = parsed.widthPt;
	const slideH = parsed.heightPt;

	const doc = createBlankDocument({
		id: options?.documentId,
		title: file.name.replace(/\.pptx$/i, "") || "Presentation",
		pageSize: {
			kind: "custom",
			widthPt: Math.round(slideW * 100) / 100,
			heightPt: Math.round(slideH * 100) / 100,
			unit: "pt",
		},
	});
	doc.pages = [];
	doc.elements = [];

	const pages: DocumentPage[] = [];
	parsed.slides.forEach((boxes, i) => {
		const pageId = newId("page");
		pages.push({ id: pageId, order: i });
		doc.elements.push(...boxes.map((box) => toTextElement(box, pageId)));
	});
	doc.pages = pages.length > 0 ? pages : [{ id: newId("page"), order: 0 }];

	const sourceAssetId = newId("asset");
	const sourceAsset: DocumentAsset = {
		id: sourceAssetId,
		mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		name: file.name,
		byteLength: bytes.byteLength,
	};
	doc.assets.push(sourceAsset);
	doc.sourceAssetId = sourceAssetId;
	doc.sourceKind = "pptx";
	doc.sourceFileName = file.name;
	await saveLocalAsset(doc.id, sourceAssetId, bytes);

	onProgress?.({ phase: "done", message: "Local PPTX ready." });
	return touchDocument(doc);
}
