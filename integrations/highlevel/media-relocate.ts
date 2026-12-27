/**
 * Move a HighLevel media file to another folder: copy, confirm, repoint, delete.
 *
 * HighLevel has no working move. `POST /medias/{id}` and
 * `PUT /medias/update-files` both answer "updated" and leave `parentId` alone,
 * so the file is uploaded again into the destination and the original deleted.
 * That gives it a new id and a new URL, and everything that saved either is
 * pointed at the copy (lib/storage/ref-rewrite.ts) before the original goes.
 *
 * Order, so a failure never loses the file:
 *   1. copy every part into the destination;
 *   2. confirm HighLevel lists each copy there; any miss deletes the copies
 *      made so far and the original is untouched;
 *   3. repoint references and the storage ledger from old to new. When the
 *      database refuses before any reference points at the copies, they are
 *      deleted as in 2. Once some do, the copies and the originals both stay;
 *   4. delete the originals. A failed delete leaves a duplicate, reported.
 *
 * A split upload moves as a unit: part 1 plus every `.partNofM` sibling named
 * in its manifest.
 *
 * A move changes what every account saved about a file, and deletes with a
 * token that, in My Files, opens everybody's folders. The file's id and its
 * manifest are what a browser sent. So a part is moved only when HighLevel's own
 * listing has it in the folder the move starts from, which the caller has
 * checked is the mover's, or our index of the mover's own files has it, and
 * its address is the one listed there, never one that was sent. A listed
 * address can still be another file's: an entry made as a link plays from
 * wherever it was made of. Only one with the file's own id in it, or the one
 * our record of its upload has, is pointed at the copy.
 *
 * With SOURCE_IDENTITY_WRITE on, each copy joins its original's file between
 * 2 and 3, and each original's address stops naming it once deleted
 * (lib/source/identity-write.ts).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { ghlIndexScope, indexedFile, markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { parseManifest } from "@/lib/bulk-generate/source-parts";
import { myFilesHeld } from "@/lib/my-files/held";
import { listGhlFolderChildren as listGhlFolder } from "./media-list";
import {
	deleteGhlMediaWithToken as deleteGhlMedia,
	uploadToGhlMediaLibrary as uploadToGhl,
} from "./media-upload";
import { fileIdsToMove, movedFileName } from "@/lib/source/file-move";
import { identityCopied, identityGone } from "@/lib/source/identity-write";
import { rekeyMovedFileQuietly } from "@/lib/source/store/rekey";
import { ghlFileLedgerUrls, moveGhlLedgerRow } from "@/lib/storage/object-ledger";
import { rewriteStorageRefs, StorageRefRewriteError } from "@/lib/storage/ref-rewrite";
import { highLevelFileIdFromUrl } from "@/lib/storage/urls";
import { readUrlBytes, UrlReadError } from "@/lib/util/url-bytes";

/** The HighLevel calls a move makes, under the names of the functions they stand in for (tests). */
export interface RelocateDeps {
	listGhlFolderChildren?: typeof listGhlFolder;
	uploadToGhlMediaLibrary?: typeof uploadToGhl;
	deleteGhlMediaWithToken?: typeof deleteGhlMedia;
	/** One part's bytes from its address. {@link readPartBytes} unless a test gives its own. */
	readPartBytes?: (url: string) => Promise<ArrayBuffer>;
}

/** The most read of one part to move it: over the 500 MB HighLevel takes for a file. */
const MOVE_PART_MAX_BYTES = 512 * 1024 * 1024;

/**
 * One part's bytes, from the address HighLevel lists it at: a hosted import is
 * listed at whatever address it was imported from, so nothing but a public one
 * is asked, each redirect checked (lib/util/url-bytes.ts).
 */
async function readPartBytes(url: string): Promise<ArrayBuffer> {
	return (await readUrlBytes(url, { cap: MOVE_PART_MAX_BYTES, timeoutMs: 240_000 })).bytes;
}

export interface RelocateTarget {
	token: string;
	locationId: string;
	/**
	 * Where the file is now: a folder the mover may move files out of. A file
	 * listed in it is taken to be theirs. Empty is the location root.
	 */
	fromFolderId: string;
	/** Where it goes. Empty is the location root. */
	toFolderId: string;
}

export interface RelocatedPart {
	oldId: string;
	newId: string;
	oldUrl: string;
	newUrl: string;
}

export interface RelocateResult {
	/** Part 1's new id: what the file is called from now on. */
	mediaId: string;
	url: string;
	parts: RelocatedPart[];
	referencesUpdated: number;
	/** Originals HighLevel would not delete. They are duplicates, nothing points at them. */
	leftovers: string[];
}

interface PartToMove {
	id: string;
	name: string;
	url: string;
	contentType: string;
}

/** A file's URL and type, read off its folder listing. */
async function findListed(
	target: RelocateTarget,
	folderId: string,
	id: string,
	name: string,
	listGhlFolderChildren: typeof listGhlFolder,
): Promise<{ url: string; contentType: string } | null> {
	// A name query in the shared location also returns other users' files.
	// Only an exact id in this folder is used, and nothing is shown to anyone.
	// Once a name has been deleted, HighLevel's search stops finding new files
	// with that name (a move back to where a file just left), so a miss falls
	// back to listing the whole folder. There a row that names no folder is in
	// the one listed: HighLevel leaves it out of some (media-list.ts).
	for (const query of [name, undefined]) {
		const listed = await listGhlFolderChildren({
			token: target.token,
			locationId: target.locationId,
			parentId: folderId,
			query,
			kinds: ["file"],
		});
		const hit = listed.items.find(
			(item) => item.id === id && ((item.parentId ?? "") === folderId || (!query && item.parentId == null)),
		);
		if (hit?.url) return { url: hit.url, contentType: hit.contentType };
	}
	return null;
}

/**
 * A file that is not in the folder the move starts from (a hidden part can be
 * in another, and an AI app may not say which), as our own listings last saw
 * it: in the mover's own My Files folder, or in this location of theirs.
 */
async function findIndexed(
	supabase: SupabaseClient,
	userId: string,
	locationId: string,
	id: string,
): Promise<{ url: string; contentType: string } | null> {
	const scope = ghlIndexScope(userId, locationId);
	// A row under a person's id alone does not say whose folder the file is in.
	if (scope.provider === "SharedStorage" && !(await myFilesHeld(supabase, userId, [id])).has(id)) return null;
	const file = await indexedFile(supabase, scope, id);
	return file?.url ? { url: file.url, contentType: file.contentType } : null;
}

/** The manifest HighLevel parts were registered under, keyed by part 1's id. */
async function loadManifest(supabase: SupabaseClient, fileId: string) {
	const { data } = await supabase
		.from("external_media_transcripts")
		.select("parts_json")
		.in("provider", ["SharedStorage", "HighLevel"])
		.eq("provider_file_id", fileId)
		.not("parts_json", "is", null)
		.limit(1)
		.maybeSingle();
	return parseManifest(data?.parts_json);
}

function contentTypeFor(name: string, listed: string): string {
	if (listed) return listed;
	const ext = name.split(".").pop()?.toLowerCase() ?? "";
	if (["jpg", "jpeg"].includes(ext)) return "image/jpeg";
	if (ext === "png") return "image/png";
	if (ext === "webp") return "image/webp";
	if (ext === "mp4" || /^part\d/.test(ext)) return "video/mp4";
	if (ext === "mp3") return "audio/mpeg";
	if (ext === "wav") return "audio/wav";
	return "application/octet-stream";
}

export async function relocateGhlMedia(opts: {
	supabase: SupabaseClient;
	userId: string;
	target: RelocateTarget;
	mediaId: string;
	/** The name the user sees (part 1's). */
	name: string;
	/**
	 * The label the file is listed under: "SharedStorage" in My Files,
	 * "HighLevel" in a location of the user's own. Its identity is kept under
	 * that address; without it, none is written.
	 */
	provider?: "SharedStorage" | "HighLevel";
}, deps: RelocateDeps = {}): Promise<RelocateResult> {
	const { supabase, target } = opts;
	const {
		listGhlFolderChildren = listGhlFolder,
		uploadToGhlMediaLibrary = uploadToGhl,
		deleteGhlMediaWithToken = deleteGhlMedia,
		readPartBytes: readPart = readPartBytes,
	} = deps;
	const from = target.fromFolderId.trim();
	const to = target.toFolderId.trim();

	const manifest = await loadManifest(supabase, opts.mediaId);
	const ids = fileIdsToMove(opts.mediaId, manifest);
	const parts: PartToMove[] = [];
	for (const id of ids) {
		const name = movedFileName(opts.name, id, manifest);
		const listed =
			(await findListed(target, from, id, name, listGhlFolderChildren)) ??
			(await findIndexed(supabase, opts.userId, target.locationId, id));
		if (!listed) throw new Error(`Could not find ${name} in that folder to move it`);
		parts.push({ id, name, url: listed.url, contentType: contentTypeFor(name, listed.contentType) });
	}

	// 1–2. Copy and confirm every part before anything else changes.
	const copies: Array<{ part: PartToMove; newId: string; newUrl: string; bytes: number }> = [];
	/** Deletes the copies made so far; returns the ids HighLevel would not delete. */
	const dropCopies = async (): Promise<string[]> => {
		const kept: string[] = [];
		for (const copy of copies) {
			try {
				await deleteGhlMediaWithToken({
					token: target.token,
					locationId: target.locationId,
					mediaId: copy.newId,
				});
			} catch {
				kept.push(copy.newId);
			}
		}
		return kept;
	};
	try {
		for (const part of parts) {
			let bytes: ArrayBuffer;
			try {
				bytes = await readPart(part.url);
			} catch (err) {
				if (!(err instanceof UrlReadError)) throw err;
				throw new Error(`Could not read ${part.name} (${err.status ?? err.message})`);
			}
			const copy = await uploadToGhlMediaLibrary({
				internalUserId: opts.userId,
				locationId: target.locationId,
				filename: part.name,
				contentType: part.contentType,
				bytes,
				parentId: to || null,
			});
			copies.push({ part, newId: copy.mediaId, newUrl: copy.url, bytes: bytes.byteLength });
			let landed = await findListed(target, to, copy.mediaId, part.name, listGhlFolderChildren);
			if (!landed) {
				await new Promise((r) => setTimeout(r, 2000));
				landed = await findListed(target, to, copy.mediaId, part.name, listGhlFolderChildren);
			}
			if (!landed) {
				throw new Error(`HighLevel took ${part.name} but does not list it in that folder`);
			}
		}
	} catch (err) {
		await dropCopies();
		throw err;
	}

	// Each copy names its original's file (SOURCE_IDENTITY_WRITE). Before the
	// repoint: after it, the copy carries the records and reads as a file of
	// its own. Never throws.
	if (opts.provider) {
		for (const copy of copies) {
			await identityCopied(
				supabase,
				{ provider: opts.provider, fileId: copy.part.id },
				{ provider: opts.provider, fileId: copy.newId },
				{ what: "HighLevel move", userId: opts.userId },
			);
		}
	}

	// 3. Repoint every part's URLs and id, all in one pass over each column,
	// each part's URLs before its id. The listing gives a part's URL as
	// files.leadconnectorhq.com/file/{id}/{name}. An upload before 2026-11-10
	// was answered with assets.cdn.filesafe.space/{location}/media/{uuid}, and
	// that address is what its saved references and its ledger row hold. It
	// does not contain the media id, so neither the listing's URL nor the id
	// matches it, and once the original is deleted it answers 404 (seen
	// 2026-11-18). The ledger rows found by the media id give it: each saved
	// address that is not the listing's is a third pair, to the copy's URL. A
	// URL is the file's own address, so it is rewritten wherever it is saved,
	// as the listing's is. What a link plays from is not: it goes on playing
	// for whoever has it. A ledger that cannot be read leaves the two pairs,
	// and the move goes on.
	let savedUrls = new Map<string, string[]>();
	try {
		savedUrls = await ghlFileLedgerUrls(supabase, {
			userId: opts.userId,
			locationId: target.locationId,
			mediaIds: copies.map((copy) => copy.part.id),
		});
	} catch (err) {
		console.warn(
			`[ghl-media-move] ${copies.map((copy) => copy.part.id).join(", ")}: ledger not read, so references saved under an upload's own address are not repointed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const ownUrls = (part: PartToMove): string[] => {
		const saved = savedUrls.get(part.id) ?? [];
		const listed = highLevelFileIdFromUrl(part.url) === part.id.toLowerCase() ? [part.url] : [];
		return [...new Set([...listed, ...saved])];
	};
	let referencesUpdated = 0;
	try {
		const rewrite = await rewriteStorageRefs(
			supabase,
			copies.flatMap((copy) => [
				...ownUrls(copy.part)
					.filter((url) => url !== copy.newUrl)
					.map((url) => [url, copy.newUrl] as const),
				[copy.part.id, copy.newId] as const,
			]),
			{ userId: opts.userId },
		);
		referencesUpdated = rewrite.rowsUpdated;
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		const prefix = `Moved, but could not update references: ${why}.`;
		if (!(err instanceof StorageRefRewriteError) || !err.changedNothing) {
			// Some saved rows may name the copies now and the rest the originals:
			// deleting either would break what names it. Both stay, and a second
			// rewrite with the same pairs would finish the job.
			const pointed = err instanceof StorageRefRewriteError ? err.rowsUpdated : 0;
			const lost = !(err instanceof StorageRefRewriteError) || err.answerLost;
			const already =
				pointed === 0
					? "Saved rows may already point at the copy"
					: `${pointed} saved ${pointed === 1 ? "row already points" : "rows already point"} at the copy${lost ? ", and more may" : ""}`;
			// The copy is in the destination folder now: our index is behind until a listing.
			await markGhlStorageChanged(supabase, opts.userId, target.locationId);
			throw new Error(`${prefix} ${already}, so the copy and the original are both kept.`);
		}
		// The database refused before anything named the copies: they go as
		// at step 2, with the names identity gave them, and the file stays
		// where it was. A copy HighLevel would not delete keeps its name: it is
		// the same bytes.
		const kept = await dropCopies();
		if (opts.provider) {
			for (const copy of copies) {
				if (kept.includes(copy.newId)) continue;
				await identityGone(
					supabase,
					{ provider: opts.provider, fileId: copy.newId },
					{ what: "HighLevel move" },
				);
			}
		}
		await markGhlStorageChanged(supabase, opts.userId, target.locationId);
		const stays = "Nothing referred to the copy yet, so the file stays where it was";
		throw new Error(
			kept.length
				? `${prefix} ${stays}; HighLevel would not delete ${kept.length === 1 ? "the copy" : "the copies"} ${kept.join(", ")} in the destination folder, which nothing refers to.`
				: `${prefix} ${stays} and the copy was deleted.`,
		);
	}
	for (const copy of copies) {
		// The file's records in the source store are named by its id: they follow it.
		await rekeyMovedFileQuietly(supabase, copy.part.id, copy.newId);
		// The ledger row follows the bytes, so storage use stays the same. Found
		// by media id as well as URL: the listing's URL is often not the one the
		// upload recorded. Never throws.
		await moveGhlLedgerRow(
			{
				userId: opts.userId,
				locationId: target.locationId,
				from: { mediaId: copy.part.id, url: ownUrls(copy.part)[0] ?? "" },
				to: {
					mediaId: copy.newId,
					url: copy.newUrl,
					filename: copy.part.name,
					contentType: copy.part.contentType,
					sizeBytes: copy.bytes,
				},
			},
			supabase,
		);
	}

	// 4. Only now does the original go.
	const leftovers: string[] = [];
	for (const copy of copies) {
		try {
			await deleteGhlMediaWithToken({
				token: target.token,
				locationId: target.locationId,
				mediaId: copy.part.id,
			});
		} catch (err) {
			leftovers.push(
				`${copy.part.name}: ${err instanceof Error ? err.message : String(err)}`,
			);
			continue;
		}
		// The original's address holds nothing now. Never throws.
		if (opts.provider) {
			await identityGone(
				supabase,
				{ provider: opts.provider, fileId: copy.part.id },
				{ what: "HighLevel move" },
			);
		}
	}

	// Files have new ids and a new folder: our index is behind until a listing.
	await markGhlStorageChanged(supabase, opts.userId, target.locationId);

	const first = copies[0];
	return {
		mediaId: first.newId,
		url: first.newUrl,
		parts: copies.map((c) => ({
			oldId: c.part.id,
			newId: c.newId,
			oldUrl: c.part.url,
			newUrl: c.newUrl,
		})),
		referencesUpdated,
		leftovers,
	};
}
