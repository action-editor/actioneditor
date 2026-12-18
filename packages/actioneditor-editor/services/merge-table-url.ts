/**
 * generate_videos_from_csv { fileUrl }: fetch a CSV, TSV or Excel file in this
 * browser and pick the sheet to import (lib/bulk-generate/read-table.ts).
 */

import {
	pickTableSheet,
	readTableFile,
	type TableSheet,
	tableImportName,
	tableKindOf,
} from "@/lib/bulk-generate/read-table";
import { MAX_OFFICE_BYTES } from "@/lib/doc-parse/kinds";

export async function readTableFromUrl(
	fileUrl: string,
	fileName?: string,
	sheet?: string,
): Promise<{ sheet: TableSheet; name: string }> {
	let url: URL;
	try {
		url = new URL(fileUrl);
	} catch {
		throw new Error("fileUrl must be a full https address.");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error("fileUrl must be a full https address.");
	}
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Could not fetch that file (HTTP ${res.status}).`);
	const declared = Number(res.headers.get("content-length"));
	if (declared > MAX_OFFICE_BYTES) {
		throw new Error(`That file is over ${MAX_OFFICE_BYTES / 1024 / 1024} MB.`);
	}
	const blob = await res.blob();
	const pathName = decodeURIComponent(url.pathname.split("/").pop() ?? "");
	const name = fileName?.trim() || pathName || "spreadsheet";
	const type = res.headers.get("content-type") ?? blob.type;
	// A name with no table extension falls back to the response's content type.
	const named = tableKindOf(name) ? name : tableKindOf(pathName) ? pathName : name;
	if (!tableKindOf(named, type)) {
		throw new Error("That file is not a CSV, TSV or Excel file. Pass fileName if its address hides the extension.");
	}
	const file = new File([blob], named, { type });
	const read = await readTableFile(file);
	const picked = pickTableSheet(read, sheet);
	return { sheet: picked, name: tableImportName(read, picked) };
}
