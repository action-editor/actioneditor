/**
 * Moving a source file between folders without minting a new file id.
 *
 * Transcripts, pipeline selections, shares, and parts manifests are keyed on
 * the provider id. A copy-and-reupload would orphan them, so these helpers
 * only describe a reparent. HighLevel's update endpoint accepts unknown
 * fields and still returns 200, so a response that does not report the new
 * parent is not a move.
 */

import {
	partFilename,
	type SourcePartsManifest,
} from "@/lib/bulk-generate/source-parts";

/**
 * Every provider id that has to move together.
 *
 * The visible file is part 1. Hidden `.partNofM` siblings stay in the old
 * folder unless their ids move too, and generation still finds them by id.
 */
export function fileIdsToMove(
	fileId: string,
	manifest: SourcePartsManifest | null | undefined,
): string[] {
	const ids: string[] = [];
	const add = (id: string) => {
		const trimmed = id.trim();
		if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
	};
	add(fileId);
	for (const part of manifest?.parts ?? []) add(part.fileId);
	return ids;
}

/**
 * The name to send with a HighLevel move.
 *
 * Part 1 keeps the name the user sees. Later parts keep their `.partNofM`
 * suffix — sending the logical name would rename the hidden sibling.
 */
export function movedFileName(
	fileName: string,
	fileId: string,
	manifest: SourcePartsManifest | null | undefined,
): string {
	const parts = manifest?.parts ?? [];
	if (parts.length < 2) return fileName;
	const index = parts.findIndex((part) => part.fileId === fileId);
	if (index <= 0) return fileName;
	return partFilename({ name: fileName, size: 0 }, index, parts.length);
}

export interface PartMoveFailure {
	fileId: string;
	error: string;
}

/**
 * Null when every id moved. Otherwise a message that names what moved and
 * what did not — never a success after only part 1.
 */
export function partMoveError(
	attempted: string[],
	failed: PartMoveFailure[],
): string | null {
	if (failed.length === 0) return null;
	const failedIds = new Set(failed.map((f) => f.fileId));
	const moved = attempted.filter((id) => !failedIds.has(id));
	if (moved.length === 0) {
		return failed[0]?.error || "Could not move that file";
	}
	const which = failed.map((f) => `${f.fileId}: ${f.error}`).join("; ");
	return `Moved ${moved.join(", ")} but not ${which}`;
}

/**
 * My Files root is the user's own folder, never the shared location root.
 * An empty destination means that folder.
 */
export function sharedStorageDestination(
	rootFolderId: string,
	requested: string | null | undefined,
): string {
	const root = rootFolderId.trim();
	const dest = requested?.trim() || "";
	if (!dest || dest === "0" || dest === root) return root;
	return dest;
}
