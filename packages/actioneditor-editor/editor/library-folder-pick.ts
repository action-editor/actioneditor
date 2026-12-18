/** Same sentinel as `SHARED_STORAGE_SOURCE_ID` — keep this file import-light for tests. */
const MY_FILES_SOURCE_ID = "__shared_storage__";

export type LibraryFolderProvider =
	| "HighLevel"
	| "SharedStorage";

export type LibraryFolderPick = {
	provider: LibraryFolderProvider;
	sourceId: string;
	/** Empty or `"0"` is that source’s root. */
	folderId: string;
	folderName: string;
	sourceName: string;
};

export function defaultLibraryFolderPick(): LibraryFolderPick {
	return {
		provider: "SharedStorage",
		sourceId: MY_FILES_SOURCE_ID,
		folderId: "",
		folderName: "My Files",
		sourceName: "My Files",
	};
}

export function isLibraryFolderRoot(pick: LibraryFolderPick): boolean {
	return !pick.folderId || pick.folderId === "0";
}

export function sameLibraryFolderPick(
	a: LibraryFolderPick,
	b: Pick<LibraryFolderPick, "provider" | "sourceId" | "folderId">,
): boolean {
	if (a.provider !== b.provider || a.sourceId !== b.sourceId) return false;
	const aRoot = isLibraryFolderRoot(a);
	const bRoot = !b.folderId || b.folderId === "0";
	return aRoot && bRoot ? true : a.folderId === b.folderId;
}

export function formatLibraryFolderLabel(pick: LibraryFolderPick): string {
	if (isLibraryFolderRoot(pick)) return pick.sourceName;
	return `${pick.sourceName} / ${pick.folderName}`;
}

/** Persist already copies keepers into My Files root — skip a second PUT. */
export function libraryFolderNeedsCopy(pick: LibraryFolderPick): boolean {
	return !(
		pick.provider === "SharedStorage" && isLibraryFolderRoot(pick)
	);
}

/**
 * Whether a generated image still has to be uploaded to `pick`.
 *
 * The My Files exemption above holds only for images a backend generated, since
 * it stored them on the way through. An image generated locally exists as bytes
 * in one browser tab and nowhere else, so no destination is exempt.
 */
export function generatedImageNeedsCopy(
	pick: LibraryFolderPick,
	origin: "cloud" | "local",
): boolean {
	return origin === "local" || libraryFolderNeedsCopy(pick);
}
