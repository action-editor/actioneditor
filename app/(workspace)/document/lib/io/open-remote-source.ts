/**
 * Fetch a Sources / My Files document and import it into on-device IndexedDB.
 */

import { saveLocalDocument } from "../local/document-idb";
import { openLocalOfficeFile } from "./open-local-file";
import type { DocumentRemoteSource } from "./remote-source";

export { remoteSourceFromSearchParams } from "./remote-source";

export async function resolveRemoteSourceUrl(
	ref: DocumentRemoteSource,
): Promise<string> {
	const direct = ref.url?.trim();
	if (direct) return direct;
	throw new Error("No download URL for this file");
}

export async function fetchRemoteSourceFile(
	ref: DocumentRemoteSource,
): Promise<File> {
	const url = await resolveRemoteSourceUrl(ref);
	const res = await fetch(url, { credentials: "omit" });
	if (!res.ok) {
		throw new Error(`Could not download “${ref.filename}” (${res.status})`);
	}
	const blob = await res.blob();
	const type = ref.contentType || blob.type || "application/octet-stream";
	return new File([blob], ref.filename, { type });
}

export async function importRemoteSourceToLocalEditor(
	ref: DocumentRemoteSource,
	onProgress?: (message: string) => void,
): Promise<{ id: string; kind: "pages" | "workbook" }> {
	onProgress?.(`Downloading “${ref.filename}”…`);
	const file = await fetchRemoteSourceFile(ref);
	onProgress?.(`Opening “${ref.filename}” in the local editor…`);
	const result = await openLocalOfficeFile(file, {
		onProgress: (p) => onProgress?.(p.message),
	});
	if (result.kind === "workbook") {
		const workbook = { ...result.workbook, remoteSource: ref };
		await saveLocalDocument(workbook);
		return { id: workbook.id, kind: "workbook" };
	}
	const document = { ...result.document, remoteSource: ref };
	await saveLocalDocument(document);
	return { id: document.id, kind: "pages" };
}
