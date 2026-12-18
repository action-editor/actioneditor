/**
 * Unified local file open facade for pages + workbook editors.
 */

import type { DocumentModel } from "../model/types";
import { openLocalPdfFile } from "../pdf/open-local-pdf";
import { openLocalDelimitedFile } from "../sheet/open-delimited";
import { openLocalXlsFile } from "../sheet/open-xls";
import { openLocalXlsxFile } from "../sheet/open-xlsx";
import type { WorkbookModel } from "../sheet/types";
import {
	type DetectedOfficeFormat,
	detectOfficeFormat,
	isPagesFormat,
	isWorkbookFormat,
} from "./detect-office-format";

export type OpenLocalProgress = {
	phase: string;
	message: string;
	page?: number;
	totalPages?: number;
};

export type OpenLocalResult =
	| { kind: "pages"; document: DocumentModel; format: DetectedOfficeFormat }
	| { kind: "workbook"; workbook: WorkbookModel; format: DetectedOfficeFormat };

export class UnsupportedLocalFormatError extends Error {
	format: DetectedOfficeFormat;
	constructor(format: DetectedOfficeFormat, message: string) {
		super(message);
		this.name = "UnsupportedLocalFormatError";
		this.format = format;
	}
}

export async function openLocalOfficeFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenLocalProgress) => void;
	},
): Promise<OpenLocalResult> {
	const format = await detectOfficeFormat(file);
	const onProgress = options?.onProgress;

	if (format === "unknown") {
		throw new UnsupportedLocalFormatError(
			format,
			`Could not detect a supported local format for “${file.name}”.`,
		);
	}

	if (isWorkbookFormat(format)) {
		if (format === "csv" || format === "tsv") {
			const workbook = await openLocalDelimitedFile(file, {
				documentId: options?.documentId,
				delimiter: format === "tsv" ? "\t" : ",",
				onProgress,
			});
			return { kind: "workbook", workbook, format };
		}
		if (format === "xlsx") {
			const workbook = await openLocalXlsxFile(file, {
				documentId: options?.documentId,
				onProgress,
			});
			return { kind: "workbook", workbook, format };
		}
		const workbook = await openLocalXlsFile(file, {
			documentId: options?.documentId,
			onProgress,
		});
		return { kind: "workbook", workbook, format };
	}

	if (!isPagesFormat(format)) {
		throw new UnsupportedLocalFormatError(
			format,
			`Unsupported local format: ${format}`,
		);
	}

	if (format === "pdf") {
		const document = await openLocalPdfFile(file, {
			documentId: options?.documentId,
			onProgress,
		});
		return { kind: "pages", document, format };
	}

	if (format === "docx") {
		const { openLocalDocxFile } = await import("../docx/open-local-docx");
		const document = await openLocalDocxFile(file, {
			documentId: options?.documentId,
			onProgress,
		});
		return { kind: "pages", document, format };
	}

	if (format === "txt" || format === "md") {
		const { openLocalTextFile } = await import("../txt/open-local-text");
		const document = await openLocalTextFile(file, {
			documentId: options?.documentId,
			markdown: format === "md",
			onProgress,
		});
		return { kind: "pages", document, format };
	}

	if (format === "pptx") {
		const { openLocalPptxFile } = await import("../pptx/open-local-pptx");
		const document = await openLocalPptxFile(file, {
			documentId: options?.documentId,
			onProgress,
		});
		return { kind: "pages", document, format };
	}

	if (format === "doc") {
		const { openLocalDocBinary } = await import("../legacy/open-local-doc");
		const document = await openLocalDocBinary(file, {
			documentId: options?.documentId,
			onProgress,
		});
		return { kind: "pages", document, format };
	}

	// ppt
	const { openLocalPptBinary } = await import("../legacy/open-local-ppt");
	const document = await openLocalPptBinary(file, {
		documentId: options?.documentId,
		onProgress,
	});
	return { kind: "pages", document, format };
}
