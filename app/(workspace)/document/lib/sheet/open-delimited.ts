/**
 * Open CSV/TSV entirely in the browser via papaparse.
 */
import { newId } from "../model/ids";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankWorkbook, touchWorkbook } from "./create-workbook";
import { recomputeSheet } from "./formula/evaluate";
import { parseDelimitedText } from "./parse-delimited";
import type { WorkbookModel } from "./types";

export type OpenDelimitedProgress = {
	phase: "reading" | "parsing" | "done";
	message: string;
};

export async function openLocalDelimitedFile(
	file: File,
	options?: {
		documentId?: string;
		delimiter?: "," | "\t";
		onProgress?: (p: OpenDelimitedProgress) => void;
	},
): Promise<WorkbookModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalDelimitedFile must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local spreadsheet…" });

	const text = await file.text();
	const delimiter =
		options?.delimiter ??
		(file.name.toLowerCase().endsWith(".tsv") ||
		file.name.toLowerCase().endsWith(".tab")
			? "\t"
			: ",");

	onProgress?.({ phase: "parsing", message: "Parsing rows locally…" });
	const parsed = parseDelimitedText(text, delimiter);

	const wb = createBlankWorkbook({
		id: options?.documentId,
		title: file.name.replace(/\.(csv|tsv|tab)$/i, "") || "Spreadsheet",
	});
	const sheet = wb.sheets[0]!;
	sheet.name = "Sheet1";
	sheet.rowCount = parsed.rowCount;
	sheet.colCount = parsed.colCount;
	sheet.cells = recomputeSheet({
		...sheet,
		cells: parsed.cells,
	});

	const sourceAssetId = newId("asset");
	const bytes = await file.arrayBuffer();
	wb.sourceAssetId = sourceAssetId;
	wb.sourceFileName = file.name;
	wb.sourceKind = delimiter === "\t" ? "tsv" : "csv";
	await saveLocalAsset(wb.id, sourceAssetId, bytes);

	const warn = parsed.warnings[0];
	onProgress?.({
		phase: "done",
		message: warn ?? "Local spreadsheet ready.",
	});
	return touchWorkbook(wb);
}
