/**
 * A pipeline source file's bytes, read in this browser: a This computer file
 * from IndexedDB, any other from its public address. Shared by on-device
 * Generate Ideas (local-doc-ideas.ts) and Merge Data's From Sources import.
 */

export interface SourceFileRef {
	fileId: string;
	provider?: string;
	name?: string;
	url?: string;
	contentType?: string;
}

/** The file's bytes, or null when this browser cannot reach it. Throws on a failed fetch. */
export async function fetchSourceFileBlob(ref: SourceFileRef): Promise<Blob | null> {
	if (ref.provider === "Local") {
		const { getLocalFile } = await import("./local-sources");
		return (await getLocalFile(ref.fileId)) ?? null;
	}
	// Another source's file with a public address. Never our own API: a guest is not let through.
	if (!ref.url || !/^https?:/i.test(ref.url)) return null;
	const url = new URL(ref.url, location.origin);
	if (url.origin === location.origin && url.pathname.startsWith("/api/")) return null;
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Could not download ${ref.name || "that file"} (HTTP ${res.status}).`);
	return res.blob();
}
