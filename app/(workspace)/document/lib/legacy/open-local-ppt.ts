/**
 * Open legacy .ppt (OLE) locally via CFB + best-effort text extraction.
 * Each chunk of text becomes a page/slide.
 */
import * as CFB from "cfb";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type {
	DocumentAsset,
	DocumentModel,
	DocumentPage,
	TextElement,
} from "../model/types";
import { extractTextFromOleStream, findStream } from "./extract-ole-text";

export type OpenPptProgress = {
	phase: "reading" | "parsing" | "pages" | "done";
	message: string;
};

function chunkParagraphs(paragraphs: string[], maxPerSlide = 8): string[][] {
	const slides: string[][] = [];
	for (let i = 0; i < paragraphs.length; i += maxPerSlide) {
		slides.push(paragraphs.slice(i, i + maxPerSlide));
	}
	return slides.length > 0 ? slides : [[""]];
}

export async function openLocalPptBinary(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenPptProgress) => void;
	},
): Promise<DocumentModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalPptBinary must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local .ppt file…" });
	const bytes = new Uint8Array(await file.arrayBuffer());

	onProgress?.({
		phase: "parsing",
		message: "Parsing legacy PowerPoint locally…",
	});
	const cfb = CFB.parse(bytes);
	const names = cfb.FileIndex.map((f) => f.name);
	const streamName = findStream(names, [
		"powerpoint document",
		"pp40",
		"current user",
		"pictures",
	]);
	// Prefer the main PowerPoint Document stream when present.
	const main =
		findStream(names, ["powerpoint document"]) ??
		streamName ??
		names.find((n) => n && !n.startsWith("\u0005"));
	if (!main) {
		throw new Error(
			"Could not read this .ppt file. Re-save as .pptx and open that locally.",
		);
	}
	const entry = CFB.find(cfb, main);
	const content = entry?.content;
	if (!content) {
		throw new Error("Legacy .ppt stream was empty or unreadable.");
	}
	const streamBytes =
		content instanceof Uint8Array
			? content
			: new Uint8Array(content as ArrayLike<number>);
	const paragraphs = extractTextFromOleStream(streamBytes);
	if (paragraphs.length === 0) {
		throw new Error(
			"No readable text found in this .ppt. Re-save as .pptx for better fidelity.",
		);
	}

	onProgress?.({ phase: "pages", message: "Building slides from extracted text…" });
	const slideW = 720;
	const slideH = 540;
	const doc = createBlankDocument({
		id: options?.documentId,
		title: file.name.replace(/\.ppt$/i, "") || "Presentation",
		pageSize: {
			kind: "custom",
			widthPt: slideW,
			heightPt: slideH,
			unit: "pt",
		},
	});
	doc.pages = [];
	doc.elements = [];

	const slides = chunkParagraphs(paragraphs, 8);
	const pages: DocumentPage[] = [];
	const elements: TextElement[] = [];
	slides.forEach((lines, slideIndex) => {
		const pageId = newId("page");
		pages.push({ id: pageId, order: slideIndex });
		let y = 48;
		lines.forEach((line, idx) => {
			const fontSize = idx === 0 ? 28 : 18;
			elements.push({
				id: newId("el"),
				type: "text",
				pageId,
				x: 48,
				y,
				width: slideW - 96,
				height: fontSize * 1.4,
				rotation: 0,
				flow: "locked",
				text: line,
				fontFamily: "Helvetica, Arial, sans-serif",
				fontSize,
				fontWeight: idx === 0 ? "bold" : "normal",
				fontStyle: "normal",
				underline: false,
				fill: "#111827",
				lineHeight: 1.2,
				textAlign: "left",
			});
			y += fontSize * 1.6 + 8;
		});
	});
	doc.pages = pages;
	doc.elements = elements;

	const sourceAssetId = newId("asset");
	const sourceAsset: DocumentAsset = {
		id: sourceAssetId,
		mime: "application/vnd.ms-powerpoint",
		name: file.name,
		byteLength: bytes.byteLength,
	};
	doc.assets.push(sourceAsset);
	doc.sourceAssetId = sourceAssetId;
	doc.sourceKind = "ppt";
	doc.sourceFileName = file.name;
	await saveLocalAsset(doc.id, sourceAssetId, bytes);

	onProgress?.({
		phase: "done",
		message: "Legacy .ppt opened locally (lossy). Export will be .pptx/.pdf/.docx.",
	});
	return touchDocument(doc);
}
