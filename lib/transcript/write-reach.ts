/**
 * Who may write a transcript row (app/api/external-transcripts PATCH): the
 * rule, kept apart from the route so it can be tested on its own.
 *
 * external_media_transcripts is keyed by (provider, provider_file_id) alone,
 * and `created_by` says whose row it is: its claimant reads it from then on
 * (lib/media/access.ts listReadableTranscriptFileIds, "mine"), and a split
 * upload's parts manifest on it is proven against them before its parts join
 * (C7, lib/source/identity-write.ts provePartsHeld; scripts/join-split-parts.ts).
 *
 * So a write needs reach unless the row is the writer's own: reach to write
 * another account's row, and reach to claim one, new or written before
 * `created_by` existed. Reach is what reads the file's transcript
 * (listReadableTranscriptFileIds, with the source the caller names), or the
 * file at a path under the caller's own prefix (ownSupabaseAddress). A caller
 * that names no source while claiming a HighLevel file is taken to name
 * one of its own, as reading would take it had it named one (holdsProviderSource):
 * the browser's transcribe paths and the MCP relay save without naming one.
 * Not for a file that is somebody else's (lib/media/named-files.ts), under
 * whatever provider the write names it.
 *
 * A parts manifest of the file's own upload (its part 1 is this file) is
 * written only by the row's claimant, as app/api/upload-link/complete keeps a
 * row another account claimed: 403 for anyone else, with reach or not. And
 * nobody writes one that names somebody else's file among its parts: a press
 * on the file works on every part (lib/source/vision/enqueue.ts withSplitParts).
 *
 * Pure: the route hands in the reads.
 */

import { STORED_FILE_PROVIDERS } from "@/lib/media/named-files";
import { ownSupabaseAddress } from "@/lib/source/identity-write";
import { manifestOfFile } from "@/lib/source/part-time";
import { POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";

/**
 * Storage whose file ids name somebody's file: claiming a row of one needs
 * reach. Another provider keys a row by an id of its own making (a URL's hash
 * under "url" or "LocalBrowser"), and its first writer still claims it.
 */
export const CLAIMED_WITH_REACH: ReadonlySet<string> = STORED_FILE_PROVIDERS;

/** The providers whose reading reach takes the source a caller names (a HighLevel location). */
const NAMED_SOURCE_PROVIDERS: ReadonlySet<string> = new Set(["HighLevel"]);

export interface TranscriptWrite {
	userId: string;
	provider: string;
	fileId: string;
	/** The source the caller says the file was listed under, if it names one. */
	sourceId: string | null;
	/** The row's `created_by`, or null when there is no row or it was never claimed. */
	claimedBy: string | null;
	/** The `parts` the write carries (undefined: none). */
	parts: unknown;
}

export interface TranscriptWriteDeps {
	/** The ids among `fileIds` whose transcript the caller may read (listReadableTranscriptFileIds). */
	readable: (fileIds: string[], sourceId: string | null) => Promise<Set<string>>;
	/** Whether the caller holds a source of the write's provider (holdsProviderSource). */
	holdsSource: () => Promise<boolean>;
	/** Which of these files are somebody else's as far as the caller goes (othersFiles). */
	othersOf: (fileIds: string[]) => Promise<ReadonlySet<string>>;
}

export type TranscriptWriteVerdict =
	| { ok: true; reach: "own row" | "first writer" | "path" | "readable" | "own source" }
	| { ok: false; status: 403 | 404; error: string };

const NOT_FOUND: TranscriptWriteVerdict = { ok: false, status: 404, error: "File not found" };
const NOT_UPLOADER: TranscriptWriteVerdict = {
	ok: false,
	status: 403,
	error: "Only the account that uploaded this file can register its parts",
};

/** The files a manifest names beside `fileId`, however it is shaped. */
function otherParts(fileId: string, parts: unknown): string[] {
	const list = Array.isArray(parts) ? parts : (parts as { parts?: unknown } | null | undefined)?.parts;
	if (!Array.isArray(list)) return [];
	const ids = list.map((part) => (part as { fileId?: unknown } | null)?.fileId).filter((id) => id != null && id !== "");
	return [...new Set(ids.map(String))].filter((id) => id !== fileId);
}

/** Whether this write may go ahead, and on what grounds; reads nothing it does not need. */
export async function transcriptWriteVerdict(
	write: TranscriptWrite,
	deps: TranscriptWriteDeps,
): Promise<TranscriptWriteVerdict> {
	const verdict = await rowVerdict(write, deps);
	if (!verdict.ok) return verdict;
	const parts = otherParts(write.fileId, write.parts);
	return parts.length > 0 && (await deps.othersOf(parts)).size > 0 ? NOT_FOUND : verdict;
}

async function rowVerdict(write: TranscriptWrite, deps: TranscriptWriteDeps): Promise<TranscriptWriteVerdict> {
	const { userId, provider, fileId } = write;
	const somebodyElses = async () => (await deps.othersOf([fileId])).has(fileId);
	if (write.claimedBy === userId) return { ok: true, reach: "own row" };
	const othersRow = write.claimedBy !== null;
	if (!othersRow && !CLAIMED_WITH_REACH.has(provider)) return (await somebodyElses()) ? NOT_FOUND : { ok: true, reach: "first writer" };

	const sourceId = write.sourceId?.trim() || null;
	const reach = await (async (): Promise<TranscriptWriteVerdict> => {
		const own = ownSupabaseAddress(userId, POST_MEDIA_BUCKET_PUBLIC, fileId);
		if (own?.provider === provider && own.fileId === fileId) return { ok: true, reach: "path" };
		if ((await deps.readable([fileId], sourceId)).has(fileId)) return { ok: true, reach: "readable" };
		// Only a claim, and only with no source named: a named source is the one reading takes.
		if (!othersRow && !sourceId && NAMED_SOURCE_PROVIDERS.has(provider) && (await deps.holdsSource()) && !(await somebodyElses())) {
			return { ok: true, reach: "own source" };
		}
		return NOT_FOUND;
	})();
	if (!reach.ok) return reach;
	// A re-chunk's manifest (part 1 is a new copy) stays open to anyone with reach.
	if (othersRow && write.parts != null && manifestOfFile(fileId, write.parts)) return NOT_UPLOADER;
	return reach;
}
