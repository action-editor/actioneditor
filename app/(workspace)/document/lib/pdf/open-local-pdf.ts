/**
 * Open a local PDF File entirely in the browser (pdf.js).
 * Bytes stay in memory / IndexedDB — nothing is uploaded.
 *
 * Model coordinates are PDF points (scale 1). The underlay PNG is rasterized
 * sharper than 1×; its stored width/height are the MediaBox, not pixel size.
 */

import { saveLocalAsset } from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type {
	DocumentAsset,
	DocumentModel,
	DocumentPage,
	DocumentPageSize,
	ShapeElement,
	TextElement,
} from "../model/types";
import {
	operatorListToShapeElements,
	PDFJS_OPS,
} from "./pdf-shapes";
import { textContentToElements } from "./pdf-text";
import {
	getPdfJs,
	type PdfJsModule,
	pdfjsDocumentParams,
} from "./pdfjs-browser";

export type OpenLocalPdfProgress = {
	phase: "reading" | "parsing" | "pages" | "done";
	page?: number;
	totalPages?: number;
	message: string;
};

export function pageSizeFromMediaBox(
	widthPt: number,
	heightPt: number,
): DocumentPageSize {
	const w = Math.round(widthPt * 100) / 100;
	const h = Math.round(heightPt * 100) / 100;
	return { kind: "custom", widthPt: w, heightPt: h, unit: "pt" };
}

type PdfPage = {
	getViewport: (opts: { scale: number }) => {
		width: number;
		height: number;
		transform: number[];
		convertToViewportPoint: (x: number, y: number) => number[];
	};
	render: (params: {
		canvasContext: CanvasRenderingContext2D;
		viewport: { width: number; height: number };
		canvas: HTMLCanvasElement;
		background?: string;
		intent?: string;
	}) => { promise: Promise<void> };
	getTextContent: () => Promise<{
		items: Array<unknown>;
		styles?: Record<
			string,
			{
				ascent?: number;
				descent?: number;
				fontFamily?: string;
				vertical?: boolean;
			}
		>;
	}>;
	getOperatorList?: () => Promise<{
		fnArray: ArrayLike<number>;
		argsArray: ArrayLike<unknown>;
	}>;
};

/**
 * Chrome HTML→PDF hairlines are ~1 CSS px before a ~0.24 page CTM (~0.24pt).
 * 1.5× (~108 dpi) drops stepper rings and icons; 3–4× keeps them.
 */
export function underlayRenderScale(devicePixelRatio = 1): number {
	return Math.min(4, Math.max(3, devicePixelRatio * 2));
}

async function renderPageUnderlay(
	page: PdfPage,
	scale: number,
): Promise<ArrayBuffer> {
	const viewport = page.getViewport({ scale });
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.floor(viewport.width));
	canvas.height = Math.max(1, Math.floor(viewport.height));
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Could not create canvas for PDF page render");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);

	await page.render({
		canvasContext: ctx,
		viewport,
		canvas,
		background: "#ffffff",
		intent: "print",
	}).promise;

	const blob = await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(
			(b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))),
			"image/png",
		);
	});
	return blob.arrayBuffer();
}

async function extractTextElements(
	page: PdfPage,
	pageId: string,
): Promise<TextElement[]> {
	const content = await page.getTextContent();
	const viewport = page.getViewport({ scale: 1 });
	return textContentToElements(content, viewport, pageId);
}

async function extractShapeElements(
	page: PdfPage,
	pageId: string,
): Promise<ShapeElement[]> {
	if (!page.getOperatorList) return [];
	try {
		const list = await page.getOperatorList();
		const viewport = page.getViewport({ scale: 1 });
		return operatorListToShapeElements(list, viewport, pageId, PDFJS_OPS);
	} catch {
		return [];
	}
}

export async function openLocalPdfFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenLocalPdfProgress) => void;
	},
): Promise<DocumentModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalPdfFile must run in the browser");
	}

	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local file…" });

	const bytes = await file.arrayBuffer();
	const doc = createBlankDocument({
		id: options?.documentId,
		title: file.name.replace(/\.pdf$/i, "") || "Opened PDF",
	});
	doc.pages = [];

	const sourceAssetId = newId("asset");
	const sourceAsset: DocumentAsset = {
		id: sourceAssetId,
		mime: "application/pdf",
		name: file.name,
		byteLength: bytes.byteLength,
	};
	doc.assets.push(sourceAsset);
	doc.sourcePdfAssetId = sourceAssetId;
	doc.sourceAssetId = sourceAssetId;
	doc.sourceKind = "pdf";
	doc.sourceFileName = file.name;
	doc.kind = "pages";
	await saveLocalAsset(doc.id, sourceAssetId, bytes);

	onProgress?.({ phase: "parsing", message: "Parsing PDF in your browser…" });
	const pdfjs = await getPdfJs();
	const pdf = await pdfjs.getDocument({
		data: new Uint8Array(bytes),
		...pdfjsDocumentParams(),
		// Do not run embedded PDF JavaScript (GHSA-hq66-cqwq-w95j).
		enableScripting: false,
	} as Parameters<PdfJsModule["getDocument"]>[0]).promise;

	const firstPage = (await pdf.getPage(1)) as unknown as PdfPage;
	const baseViewport = firstPage.getViewport({ scale: 1 });
	doc.pageSize = pageSizeFromMediaBox(baseViewport.width, baseViewport.height);

	const renderScale = underlayRenderScale(window.devicePixelRatio || 1);
	const allElements: DocumentModel["elements"] = [];
	const pages: DocumentPage[] = [];

	for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
		onProgress?.({
			phase: "pages",
			page: pageNum,
			totalPages: pdf.numPages,
			message: `Rendering page ${pageNum} of ${pdf.numPages} locally…`,
		});

		const page = (await pdf.getPage(pageNum)) as unknown as PdfPage;
		const pageId = newId("page");
		const underlayAssetId = newId("asset");
		const png = await renderPageUnderlay(page, renderScale);
		const pageViewport = page.getViewport({ scale: 1 });

		const underlayAsset: DocumentAsset = {
			id: underlayAssetId,
			mime: "image/png",
			name: `${file.name} · page ${pageNum}`,
			byteLength: png.byteLength,
		};
		doc.assets.push(underlayAsset);
		await saveLocalAsset(doc.id, underlayAssetId, png);

		pages.push({
			id: pageId,
			order: pageNum - 1,
			underlay: {
				assetId: underlayAssetId,
				width: pageViewport.width,
				height: pageViewport.height,
			},
		});

		const texts = await extractTextElements(page, pageId);
		const shapes = await extractShapeElements(page, pageId);
		allElements.push(...texts, ...shapes);
	}

	doc.pages = pages;
	doc.elements = allElements;

	onProgress?.({ phase: "done", message: "Local PDF ready." });
	return touchDocument(doc);
}
