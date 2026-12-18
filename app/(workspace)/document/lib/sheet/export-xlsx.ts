/**
 * Export a WorkbookModel to .xlsx entirely in the browser. The writing is
 * lib/document/export-xlsx.ts (the server uses it too).
 */
import { exportWorkbookToXlsxBytes } from "@/lib/document/export-xlsx";
import { displayCell } from "./formula/evaluate";
import type { WorkbookModel } from "./types";

export async function exportWorkbookToXlsxBlob(
	wb: WorkbookModel,
): Promise<Blob> {
	return new Blob([await exportWorkbookToXlsxBytes(wb, displayCell)], {
		type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	});
}
