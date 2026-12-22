"use client";

/**
 * local-source-bundle.ts — export one file from This computer as a zip of its
 * transcript, vision index, cards and clip ideas (optionally with the video),
 * and import such a zip back.
 *
 * The shapes and the matching rule are in `lib/source/bundle/format.ts`; this
 * file reads the browser's record, zips, unzips and writes. The zip library is
 * loaded on first use.
 */

import {
	BUNDLE_PATHS,
	type BundleData,
	type BundleEntries,
	BundleError,
	type BundleVision,
	buildBundleEntries,
	bundleDataPaths,
	bundleHasData,
	bundleZipName,
	bytesToFloats,
	floatsToBytes,
	matchBundleFile,
	readBundleEntries,
	readBundleManifest,
} from "@/lib/source/bundle/format";
import { sampledFingerprint } from "@/lib/source/bundle/fingerprint";
import type { SavedCards } from "@/lib/cards/tab-run";
import { noteId } from "@/lib/clip/links/types";
import {
	addLocalFiles,
	getLocalFile,
	type LocalSourceData,
	type LocalSourceRecord,
	type LocalVisionIndex,
	listLocalSources,
	patchLocalSourceData,
	readLocalCardMeaning,
	readLocalSource,
	readLocalSourceWithVectors,
	writeLocalCardMeaning,
} from "./local-sources";

/**
 * The zip is built and read in memory, so a video goes in only up to this
 * size. Above it the data is exported alone and the video is copied as a file.
 */
export const BUNDLE_MEDIA_MAX_BYTES = 1024 * 1024 * 1024;
const BUNDLE_ZIP_MAX_BYTES = BUNDLE_MEDIA_MAX_BYTES + 256 * 1024 * 1024;

export interface LocalExportInfo {
	name: string;
	size: number;
	/** A transcript, an index, cards or ideas exist. */
	hasData: boolean;
	hasTranscript: boolean;
	hasVision: boolean;
	/** False when the video is too large to go in a zip made in the browser. */
	canIncludeFile: boolean;
}

export async function localExportInfo(fileId: string): Promise<LocalExportInfo | null> {
	const row = await readLocalSource(fileId);
	if (!row) return null;
	const data = recordData(row);
	return {
		name: row.name,
		size: row.size,
		hasData: bundleHasData(data),
		hasTranscript: !!(row.transcript || row.transcriptEdits?.length),
		hasVision: !!row.vision,
		canIncludeFile: row.size > 0 && row.size <= BUNDLE_MEDIA_MAX_BYTES,
	};
}

/** A file on This computer as the data a bundle is built from. Read it with its vectors (readLocalSourceWithVectors) to carry them. */
export function localBundleData(row: LocalSourceRecord): BundleData {
	return recordData(row);
}

function recordData(row: LocalSourceRecord): BundleData {
	return {
		file: { name: row.name, size: row.size, type: row.type, lastModified: row.lastModified },
		transcript: row.transcript ?? null,
		transcriptEdits: row.transcriptEdits ?? null,
		clipIdeas: row.clipIdeas ?? null,
		vision: bundleVision(row.vision),
		cards: row.cards ?? null,
	};
}

/**
 * The vision as a bundle carries it: read with its vectors
 * (readLocalSourceWithVectors), so the `.f32` entries are the bytes the
 * vectors store keeps. The store's own note of its blocks stays out, and a
 * clip whose vectors could not be read goes without them.
 */
function bundleVision(vision: LocalVisionIndex | null | undefined): BundleVision | null {
	if (!vision) return null;
	const { vectors, clip, ...rest } = vision;
	// The store's note names the face model; an imported record keeps the one its bundle named.
	const faceModel = vectors?.faces?.model ?? (rest as { faceModel?: string | null }).faceModel ?? null;
	return { ...rest, faceModel, clip: clip?.embeddings ? { ...clip, embeddings: clip.embeddings } : null };
}

export interface LocalExportResult {
	blob: Blob;
	fileName: string;
	includedFile: boolean;
}

/** Build the zip. Throws a sentence for the person when there is nothing to export or the video cannot be read. */
export async function exportLocalSourceBundle(fileId: string, opts: { includeFile: boolean }): Promise<LocalExportResult> {
	const row = await readLocalSourceWithVectors(fileId);
	if (!row) throw new BundleError("That file is no longer on this computer's list.");
	const data = recordData(row);
	if (!opts.includeFile && !bundleHasData(data)) {
		throw new BundleError("This file has no transcript or vision index yet, so there is nothing to export.");
	}
	if (opts.includeFile && row.size > BUNDLE_MEDIA_MAX_BYTES) {
		throw new BundleError("This video is too large to put in a zip here. Export the data alone and copy the video itself.");
	}

	// The bytes are needed for the fingerprint, and for the zip when asked. A
	// file whose bytes cannot be read (permission not given) still exports its data.
	const media = await getLocalFile(fileId);
	if (opts.includeFile && !media) {
		throw new BundleError("The video could not be read from this computer. Export the data alone, or add the file again.");
	}
	data.file.fingerprint = media ? await sampledFingerprint(media) : null;

	// The cards' meaning vectors, when the person made the file searchable by meaning.
	const meaning = await readLocalCardMeaning(fileId).catch(() => null);
	if (meaning?.rows.length) {
		data.cardMeaning = {
			model: meaning.model,
			dim: meaning.dim,
			rows: meaning.rows.map(({ kind, t0, t1, textHash, snippet, own }) => ({ kind, t0, t1, textHash, snippet, ...(own ? { own } : {}) })),
			vectors: bytesToFloats(meaning.bytes),
		};
	}

	// Every card as the card view shows it, to read; the import builds them again from the data.
	try {
		const [{ readLocalCards }, { LOCAL_PROVIDER }] = await Promise.all([import("./cards-work"), import("./local-vision")]);
		const set = await readLocalCards({ provider: LOCAL_PROVIDER, fileId });
		if (set?.cards.length) data.cardList = { cards: set.cards, links: set.links };
	} catch {
		// The list is a convenience; the export goes on without it.
	}

	const built = buildBundleEntries(data, { includeMedia: opts.includeFile });
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	for (const [path, entry] of Object.entries(built.entries)) {
		zip.file(path, entry, { compression: "DEFLATE" });
	}
	// Video is already compressed: stored, not deflated.
	if (built.mediaPath && media) zip.file(built.mediaPath, media, { compression: "STORE" });
	const blob = await zip.generateAsync({ type: "blob", streamFiles: true });
	return { blob, fileName: bundleZipName(row.name), includedFile: !!built.mediaPath };
}

/** Hand a blob to the browser's downloads. */
export function saveBlobAs(blob: Blob, fileName: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	link.rel = "noopener";
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export interface LocalImportResult {
	fileId: string;
	name: string;
	/** The video came from the zip and was added to This computer. */
	addedFile: boolean;
	/** "transcript", "vision index", "cards", "clip ideas": what was put on the file. */
	sections: string[];
}

/** Read one export zip and put its data on the file it belongs to. Throws a sentence for the person. */
export async function importLocalSourceBundle(zipFile: File): Promise<LocalImportResult> {
	if (zipFile.size > BUNDLE_ZIP_MAX_BYTES) {
		throw new BundleError(`${zipFile.name} is too large to open here.`);
	}
	const { default: JSZip } = await import("jszip");
	let zip: InstanceType<typeof JSZip>;
	try {
		zip = await JSZip.loadAsync(zipFile);
	} catch {
		throw new BundleError(`${zipFile.name} is not a zip this editor can open.`);
	}
	const manifestEntry = zip.file(BUNDLE_PATHS.manifest);
	const manifest = readBundleManifest(manifestEntry ? await manifestEntry.async("string") : null);

	const entries: BundleEntries = { [BUNDLE_PATHS.manifest]: JSON.stringify(manifest) };
	for (const path of bundleDataPaths()) {
		const entry = zip.file(path);
		if (!entry) continue;
		entries[path] = path.endsWith(".f32") ? await entry.async("uint8array") : await entry.async("string");
	}
	const { data } = readBundleEntries(entries);

	// The file already here that this export belongs to, by content.
	const sameSize = (await listLocalSources()).filter((f) => f.size === manifest.file.size);
	const candidates = [];
	for (const f of sameSize) {
		const bytes = manifest.file.fingerprint ? await getLocalFile(f.id).catch(() => null) : null;
		candidates.push({ id: f.id, name: f.name, size: f.size, fingerprint: bytes ? await sampledFingerprint(bytes) : null });
	}
	let fileId = matchBundleFile(manifest.file, candidates);
	let addedFile = false;

	if (!fileId) {
		const mediaEntry = manifest.media ? zip.file(manifest.media) : null;
		if (!mediaEntry) {
			throw new BundleError(`Add ${manifest.file.name} to This computer first, then import its data. The export does not hold the video.`);
		}
		const bytes = await mediaEntry.async("blob");
		const file = new File([bytes], manifest.file.name, {
			type: manifest.file.type || "",
			lastModified: manifest.file.lastModified ?? Date.now(),
		});
		const { added, skipped } = await addLocalFiles([file]);
		if (!added.length) throw new BundleError(skipped[0] ?? `${manifest.file.name} could not be added.`);
		fileId = added[0].id;
		addedFile = true;
	}

	const patch: Partial<LocalSourceData> = {};
	const sections: string[] = [];
	if ("transcript" in data) {
		patch.transcript = data.transcript ?? null;
		patch.transcriptEdits = data.transcriptEdits ?? null;
		sections.push("transcript");
	}
	if (data.vision) {
		patch.vision = data.vision as LocalVisionIndex;
		sections.push("vision index");
	}
	if (data.cards) {
		patch.cards = data.cards as SavedCards;
		sections.push("cards");
	}
	if (data.clipIdeas) {
		patch.clipIdeas = data.clipIdeas;
		sections.push("clip ideas");
	}
	if (!sections.length && !addedFile) throw new BundleError("This export holds no transcript or vision data.");
	if (sections.length && !(await patchLocalSourceData(fileId, patch))) {
		throw new BundleError("The data could not be saved in this browser.");
	}
	// The cards' meaning vectors, under the ids of the file they land on. A card whose words differ here is made again by the button.
	if (data.cardMeaning) {
		const { LOCAL_PROVIDER } = await import("./local-vision");
		const m = data.cardMeaning;
		const rows = m.rows.map((r) => ({ ...r, id: noteId({ provider: LOCAL_PROVIDER, fileId, t0: r.t0, t1: r.t1 }) }));
		if (await writeLocalCardMeaning(fileId, { model: m.model, dim: m.dim, rows, bytes: floatsToBytes(m.vectors) })) sections.push("card search data");
	}
	// Files that share a face sort together; the imported faces join that.
	if (data.vision?.status === "done") {
		try {
			const { reclusterLocalFiles } = await import("./local-vision");
			await reclusterLocalFiles();
		} catch {
			/* grouping is a nicety; the data is in */
		}
	}
	// A renamed copy keeps the name it has here.
	const name = candidates.find((c) => c.id === fileId)?.name ?? manifest.file.name;
	return { fileId, name, addedFile, sections };
}
