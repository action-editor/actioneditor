/**
 * lib/upload/chunked.ts — the one place that decides whether an upload is split.
 *
 * A provider caps a single file at 500 MB, and a multi-gigabyte source cannot be
 * decoded in one piece anyway, so anything larger is cut into overlapping
 * stream-copy parts and the set is treated as one logical source (see
 * lib/bulk-generate/source-parts.ts). Every upload path in the app calls through
 * here and supplies only a sink that puts one file somewhere; the split decision,
 * the part naming, the container choice, and the manifest registration are all
 * this module's business.
 *
 * That split is the point. Before it, each upload surface reimplemented the
 * decision or — far more often — skipped it, so a large recording, a large
 * presenter asset or a large upload each failed in its own way. A
 * new upload path can now only be written one way, and test/chunked-upload.test.ts
 * fails if one reaches for a raw provider POST instead.
 */

import {
	type SourcePart,
	SPLIT_THRESHOLD_BYTES,
	partContainer,
	partFilename,
	shouldSplit,
	totalManifestBytes,
} from "@/lib/bulk-generate/source-parts";
import { apiAuthHeaders } from "@/lib/auth/api-headers";
import { metasToManifestParts, splitFileIntoParts } from "@/lib/media/split";
import { type SampledFile, sampleFile } from "@/lib/source/bundle/fingerprint";

/**
 * Where one file goes. Called once for a small upload, N times for a split one.
 * `whole` is the size and sampled fingerprint of the whole file, given with
 * part 1 only (which stands in for the file) and null for every other part,
 * for a sink that reports the upload to the storage ledger.
 */
export type UploadOnePart = (
	part: File,
	index: number,
	total: number,
	whole: SampledFile | null,
) => Promise<{ fileId: string; url?: string }>;

export interface ChunkedUpload {
	/**
	 * The logical id of the upload: the provider id of part 1, which stands in for
	 * the whole source everywhere downstream.
	 */
	fileId: string;
	/** The original filename, not a part name. */
	name: string;
	url?: string;
	contentType?: string;
	/** Only present when the file was large enough to split. */
	parts?: SourcePart[];
	/** Duration across every part, in seconds, for a split upload. */
	totalDurationSec?: number;
}

export interface ChunkedUploadOptions {
	file: File;
	upload: UploadOnePart;
	/**
	 * Records the manifest that makes N provider files read as one source. Without
	 * it a split upload still works as N files, but nothing can resolve a clip
	 * window to the part holding it — so callers that own a source should supply it.
	 */
	registerManifest?: (manifest: {
		logicalFileId: string;
		filename: string;
		parts: SourcePart[];
		totalDurationSec: number;
	}) => Promise<void>;
	threshold?: number;
	onProgress?: (message: string) => void;
}

/**
 * Upload a file, splitting it into parts first if it is too large to go whole.
 *
 * @throws when the split produces no part with a provider id, since there would
 * then be no logical id to register anything under.
 */
export async function uploadFileChunked(
	options: ChunkedUploadOptions,
): Promise<ChunkedUpload> {
	const { file, upload, onProgress } = options;
	const threshold = options.threshold ?? SPLIT_THRESHOLD_BYTES;
	// Three megabytes read, whatever the size; null when they cannot be.
	const whole = await sampleFile(file);

	if (!shouldSplit(file, threshold)) {
		const one = await upload(file, 0, 1, whole);
		return {
			fileId: one.fileId,
			name: file.name,
			url: one.url,
			contentType: file.type || undefined,
		};
	}

	const container = partContainer(file);
	const { parts: metas, totalDurationSec } = await splitFileIntoParts(file, {
		onProgress,
		outputExt: container.ext,
		outputContentType: container.contentType,
		onPart: async (blob, _meta, index, total) => {
			const partFile = new File([blob], partFilename(file, index, total), {
				type: container.contentType,
			});
			onProgress?.(`Uploading part ${index + 1}/${total}…`);
			// Only part 1 carries the whole file's measurement: a later part's own
			// bytes are a piece of it.
			const up = await upload(partFile, index, total, index === 0 ? whole : null);
			return { fileId: up.fileId, url: up.url };
		},
	});

	const parts = metasToManifestParts(metas);
	const logical = parts[0];
	if (!logical?.fileId) throw new Error("Split produced no uploadable parts");

	if (options.registerManifest) {
		onProgress?.("Registering source manifest…");
		await options.registerManifest({
			logicalFileId: logical.fileId,
			filename: file.name,
			parts,
			totalDurationSec,
		});
	}

	return {
		fileId: logical.fileId,
		name: file.name,
		url: logical.url,
		contentType: file.type || container.contentType,
		parts,
		totalDurationSec,
	};
}

/**
 * Register a parts manifest against the shared transcripts table.
 *
 * Keyed on `(provider, providerFileId)` with part 1's id as the logical file id,
 * which is the same key transcripts and clip ideas already use — so a source that
 * gets re-chunked keeps everything that pointed at it.
 */
export async function registerPartsManifest(
	provider: string,
	manifest: {
		logicalFileId: string;
		filename: string;
		parts: SourcePart[];
		totalDurationSec: number;
	},
): Promise<void> {
	const res = await fetch("/api/external-transcripts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
		credentials: "include",
		body: JSON.stringify({
			provider,
			providerFileId: manifest.logicalFileId,
			filename: manifest.filename,
			parts: {
				version: 1,
				totalDurationSec: manifest.totalDurationSec,
				// The provider only knows each part's own size, so the size of the
				// logical source has to be recorded here, at split time.
				totalBytes: totalManifestBytes(manifest.parts),
				parts: manifest.parts,
			},
		}),
	});
	if (!res.ok) {
		throw new Error(`Failed to register parts manifest (${res.status})`);
	}
}
