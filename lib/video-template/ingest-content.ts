/**
 * video-template/ingest-content.ts — Collect source content for a video template.
 *
 * Classifies selected source files into images, plain-text blocks (spreadsheets,
 * Word and PowerPoint files read as text), and PDF text (extracted
 * client-side). Video/audio files are ignored here (the clip pipeline
 * handles those). The result feeds the deck planner and PDF-RAG index.
 */

import { officeKindOf } from "@/lib/doc-parse/kinds";
import type { IngestedContent, IngestedImage } from "./types";
import { extractPdfText } from "./pdf-rag";

export interface SelectedSourceFile {
	fileId: string;
	name: string;
	url?: string;
	provider?: string;
	contentType?: string;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const PDF_EXT = /\.pdf$/i;
const TEXT_EXT = /\.(txt|md|markdown|json|rtf)$/i;

function isImage(f: SelectedSourceFile): boolean {
	return IMAGE_EXT.test(f.name) || (f.contentType?.startsWith("image/") ?? false);
}
function isPdf(f: SelectedSourceFile): boolean {
	return PDF_EXT.test(f.name) || f.contentType === "application/pdf";
}
function isText(f: SelectedSourceFile): boolean {
	return TEXT_EXT.test(f.name) || (f.contentType?.startsWith("text/") ?? false);
}

export interface IngestOptions {
	/** The topic / prompt that anchors the deck. */
	topic: string;
	/** Selected source files from the Source Content picker. */
	files: SelectedSourceFile[];
	/** Pasted/typed free-form content to use as additional context. */
	pastedText?: string;
	/** Extract + include PDF text for RAG grounding. */
	includePdf?: boolean;
	/** Progress callback (0–1) for the ingestion step. */
	onProgress?: (fraction: number, message: string) => void;
}

/**
 * Ingest selected source files into an {@link IngestedContent} bundle.
 * Network/parse failures for individual files are non-fatal.
 */
export async function ingestSourceContent(opts: IngestOptions): Promise<IngestedContent> {
	const { topic, files, pastedText, includePdf = true, onProgress } = opts;

	const images: IngestedImage[] = [];
	const textBlocks: string[] = [];
	const pdfTexts: string[] = [];

	if (pastedText && pastedText.trim()) textBlocks.push(pastedText.trim());

	const total = files.length || 1;
	let done = 0;

	for (const f of files) {
		try {
			if (isImage(f) && f.url) {
				images.push({ url: f.url, name: f.name });
			} else if (isPdf(f) && f.url && includePdf) {
				onProgress?.(done / total, `Reading ${f.name}…`);
				const blob = await (await fetch(f.url)).blob();
				const text = await extractPdfText(blob);
				if (text.trim()) pdfTexts.push(text.trim());
			} else if (officeKindOf(f.name, f.contentType) && f.url) {
				onProgress?.(done / total, `Reading ${f.name}…`);
				const kind = officeKindOf(f.name, f.contentType)!;
				const { officeFileToText } = await import("@/lib/doc-parse/to-text");
				const bytes = await (await fetch(f.url)).arrayBuffer();
				const text = await officeFileToText(bytes, kind);
				if (text.trim()) textBlocks.push(`## ${f.name}\n${text.trim()}`);
			} else if (isText(f) && f.url) {
				onProgress?.(done / total, `Reading ${f.name}…`);
				const text = await (await fetch(f.url)).text();
				if (text.trim()) textBlocks.push(text.trim());
			}
		} catch (err) {
			console.warn(`[video-template] Failed to ingest "${f.name}":`, err);
		}
		done++;
		onProgress?.(done / total, `Ingested ${done}/${total}`);
	}

	return {
		topic: topic.trim(),
		textBlocks,
		images,
		pdfText: pdfTexts.length > 0 ? pdfTexts.join("\n\n") : undefined,
	};
}
