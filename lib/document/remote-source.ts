/**
 * Optional link from a local (IndexedDB) document back to the cloud file
 * it was opened from. Used to upload a new version after editing.
 */
export type DocumentRemoteSource = {
	filename: string;
	url?: string;
	fileId?: string;
	provider?: string;
	sourceId?: string;
	parentFolderId?: string;
	contentType?: string;
};

export function canSaveRemoteSource(
	src?: DocumentRemoteSource | null,
): boolean {
	if (!src?.provider) return false;
	return src.provider === "HighLevel" || src.provider === "SharedStorage";
}

function stem(filename: string): string {
	const dot = filename.lastIndexOf(".");
	return (dot > 0 ? filename.slice(0, dot) : filename).trim() || "document";
}

export function remoteSaveFileName(
	remote: DocumentRemoteSource,
	title: string,
	ext: "docx" | "xlsx",
): string {
	const base = title.trim() || stem(remote.filename);
	return `${base.replace(/[\\/:*?"<>|]+/g, "-")}.${ext}`;
}

export function remoteSourceFromSearchParams(
	params: URLSearchParams,
): DocumentRemoteSource | null {
	const filename = params.get("name")?.trim();
	if (!filename) return null;
	const url = params.get("url")?.trim() || undefined;
	const fileId = params.get("fileId")?.trim() || undefined;
	if (!url && !fileId) return null;
	return {
		filename,
		url,
		fileId,
		provider: params.get("provider")?.trim() || undefined,
		sourceId: params.get("sourceId")?.trim() || undefined,
		parentFolderId: params.get("parentFolderId")?.trim() || undefined,
		contentType: params.get("contentType")?.trim() || undefined,
	};
}
