/**
 * lib/storage/app-upload.ts — the browser's one way to put a file in App Storage.
 *
 * The server hands out an upload target and the browser sends the bytes to it
 * as the request's whole body. For HighLevel the target is this site's own
 * relay (integrations/highlevel/upload-relay.ts): it streams the bytes on with
 * the location's token, which never reaches a tab, and holds none of them, so
 * a large recording is not capped by what a function can read into memory.
 * Every path that POSTed a form to `/api/editor/upload-to-shared-ghl` was.
 *
 * The proxy route is still there as a fallback. It writes My Files (the shared location),
 * not a connected HighLevel account — that is a different destination. It is
 * what runs when the direct attempt fails, and only then.
 *
 * Every caller goes through here rather than repeating the sequence. It was
 * repeated once, in the recorder, and the six other upload sites in the app each
 * skipped the direct attempt entirely and went straight to the capped route.
 */

/** What the server returns for HighLevel: its own relay's address (with a signed ticket), never a token. */
interface UploadTarget {
	storage?: undefined;
	upload_url: string;
	folder_id: string;
	location_id: string;
	fallback_message?: string;
}

/**
 * Any other account store an install keeps My Files in (lib/storage/account):
 * PUT the file, then report `upload_ref` to the ledger route, which answers
 * the file's address. No change here for a new store.
 */
interface StorePutTarget {
	storage: "put";
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	upload_form?: DirectUploadForm;
	file_url: string;
	store: string;
	upload_ref: string;
	/** Set when the file goes somewhere other than the usual store ("Your storage is full — saved to … instead."). */
	fallback_message?: string;
}

import {
	type SourcePart,
	shouldSplit,
} from "@/lib/bulk-generate/source-parts";
import { type SampledFile, sampleFile } from "@/lib/source/bundle/fingerprint";
import { sendDirectUpload, sendHighLevelUpload } from "@/lib/storage/direct-upload";
import { showUploadNotice } from "@/lib/storage/upload-notice";
import { currentWorkflowSave } from "@/lib/storage/workflow-save-context";
import { uploadForWorkflowSave } from "@/lib/storage/workflow-save-upload";
import type { DirectUploadForm } from "@/lib/storage/providers/writer";

export interface AppStorageUpload {
	/**
	 * Permanent public URL of the stored file.
	 *
	 * Can be empty: HighLevel sometimes accepts an upload and returns no URL. The
	 * bytes are stored in that case, so re-uploading them would only duplicate a
	 * file that already exists — and for a recording, through a function that would
	 * reject it for size anyway. Callers that need a URL must check for one.
	 */
	url: string;
	/** HighLevel file id, when the provider gave one. Needed to delete it later. */
	mediaId: string | null;
	/** True when the direct attempt failed and the bytes went through the function. */
	viaProxy: boolean;
	/** Another store's id (a folder of the person's own) when HighLevel did not keep it. */
	storage?: "ghl" | (string & {});
	/**
	 * Set when the file was too large to store whole and was split into overlapping
	 * parts. `url` and `mediaId` then describe part 1, which is the logical source;
	 * the manifest is what lets a reader resolve a time window to the part holding
	 * it. A caller that records the upload somewhere of its own should carry these
	 * across, or the remaining parts are invisible to everything downstream.
	 */
	parts?: SourcePart[];
	totalDurationSec?: number;
	/**
	 * Set when the file was saved somewhere other than the usual store, the
	 * line to tell the person ("Your storage is full — saved to … instead.").
	 * Already shown as a notice in the editor (lib/storage/upload-notice.ts).
	 */
	notice?: string;
}

export interface AppStorageUploadOptions {
	blob: Blob;
	filename: string;
	/** Defaults to the blob's own type, then to a generic binary type. */
	contentType?: string;
	/**
	 * Server-side purpose tag. `clone-sample` carries an audio-only MIME rule and a
	 * 10 MB cap, which {@link assertClonesample} applies here as well — the direct
	 * path bypasses the route that used to be the only thing enforcing them.
	 */
	purpose?: "clone-sample";
	/**
	 * Signed recorder token, for the standalone recorder. It can open in Safari via
	 * an iOS webview pop-out, where the first-party cookie may not persist, so the
	 * token is the only credential it has.
	 */
	recorderToken?: string;
	/** Overrides for hosts that mount these routes at a different path. */
	targetUrl?: string;
	proxyUrl?: string;
	/** Descriptive ledger tag: 'asset' | 'recording' | 'tts' | … */
	kind?: string;
	/**
	 * The file is something the person made here (an export from the editor):
	 * the server sends it to the folder they chose for what they make, when
	 * they chose one. Left out: an upload, which follows their uploads folder.
	 */
	made?: boolean;
}

export const MAX_CLONE_SAMPLE_BYTES = 10 * 1024 * 1024;

const DEFAULT_TARGET_URL = "/api/editor/shared-ghl-upload-target";
const DEFAULT_PROXY_URL = "/api/editor/upload-to-shared-ghl";
const LEDGER_URL = "/api/editor/record-direct-upload";

/**
 * The rules the proxy route enforces for a voice-clone sample.
 *
 * Duplicated on the client on purpose: the direct path never reaches that route,
 * so without this the cap and the audio-only rule would simply stop applying to
 * the upload they were written for.
 */
function assertCloneSample(blob: Blob, contentType: string): void {
	if (blob.size > MAX_CLONE_SAMPLE_BYTES) {
		throw new Error(
			`Clone sample too large (${Math.round(blob.size / 1024 / 1024)} MB). Max ${MAX_CLONE_SAMPLE_BYTES / 1024 / 1024} MB.`,
		);
	}
	if (contentType && !contentType.startsWith("audio/")) {
		throw new Error(`Clone samples must be audio (got ${contentType})`);
	}
}

/** Pull the URL and file id out of HighLevel's response, which varies by field. */
function readGhlResponse(json: Record<string, unknown>): {
	url: string;
	mediaId: string | null;
} {
	const pick = (...keys: string[]): string | null => {
		for (const key of keys) {
			const value = json[key];
			if (typeof value === "string" && value) return value;
		}
		return null;
	};
	return {
		url: pick("url", "fileUrl") ?? "",
		mediaId: pick("fileId", "_id", "id"),
	};
}

/**
 * Note the object in the storage ledger.
 *
 * Carries no bytes — just the identity a later delete needs. The proxy route
 * records this server-side; a direct upload has to say so itself, or the object
 * exists in HighLevel with nothing in our records pointing at it and the
 * reconcile pass can never clean it up.
 *
 * Best-effort: an upload that worked must not fail on bookkeeping.
 *
 * `sampled` is the size and sampled fingerprint of what was stored (of the
 * whole file, for part 1 of a split upload; null for the other parts). The
 * server keeps it on the file's identity.
 */
async function recordUpload(
	upload: { url: string; mediaId: string | null; locationId: string },
	options: AppStorageUploadOptions,
	contentType: string,
	sampled: SampledFile | null,
): Promise<void> {
	try {
		await fetch(LEDGER_URL, {
			method: "POST",
			credentials: "include",
			headers: {
				"Content-Type": "application/json",
				...(options.recorderToken
					? { "x-recorder-token": options.recorderToken }
					: {}),
			},
			body: JSON.stringify({
				url: upload.url,
				mediaId: upload.mediaId,
				locationId: upload.locationId,
				filename: options.filename,
				contentType,
				sizeBytes: options.blob.size,
				kind: options.kind ?? "asset",
				...(sampled ? { sampled } : {}),
				// Says which folder a kept copy belongs in (the outputs folder for an export).
				...(options.made ? { made: true } : {}),
			}),
		});
	} catch (err) {
		console.warn("[app-storage-upload] Ledger record failed:", err);
	}
}

/** Storage is full (HTTP 413). Not retried through the proxy, which would refuse it too. */
export class StorageFullUploadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StorageFullUploadError";
	}
}

/** Ask for an upload target. `fallback` says HighLevel just failed: the answer is then a folder of the person's own storage, or nothing. */
async function fetchUploadTarget(
	options: AppStorageUploadOptions,
	fallback: boolean,
): Promise<UploadTarget | StorePutTarget | null> {
	try {
		const res = await fetch(options.targetUrl ?? DEFAULT_TARGET_URL, {
			method: "POST",
			credentials: "include",
			headers: {
				"Content-Type": "application/json",
				...(options.recorderToken ? { "x-recorder-token": options.recorderToken } : {}),
			},
			body: JSON.stringify({
				filename: options.filename,
				contentType: options.contentType ?? options.blob.type ?? null,
				sizeBytes: options.blob.size,
				...(fallback ? { fallback: true } : {}),
				...(options.made ? { made: true } : {}),
			}),
		});
		if (res.status === 413) {
			const body = (await res.json().catch(() => ({}))) as { error?: string };
			throw new StorageFullUploadError(body.error || "Storage is full");
		}
		if (!res.ok) return null;
		return (await res.json()) as UploadTarget | StorePutTarget;
	} catch (err) {
		if (err instanceof StorageFullUploadError) throw err;
		return null;
	}
}

/**
 * Why this tab's own upload to a store's address did not go through, kept for
 * the proxy to be told: a file the server then keeps somewhere else is
 * reported with this, not with the server's own reason.
 */
interface DirectFailure {
	reason?: string;
}

/** Browser → another account store's own address, then the ledger route confirms it. */
async function uploadToStoreTarget(
	target: StorePutTarget,
	options: AppStorageUploadOptions,
	contentType: string,
	failure: DirectFailure,
): Promise<AppStorageUpload | null> {
	try {
		const put = await sendDirectUpload(target, options.blob, { name: options.filename });
		if (!put.ok) {
			console.warn(`[app-storage-upload] ${target.store} upload failed (${put.status})`);
			failure.reason = `It refused the upload from your browser (${put.status}).`;
			return null;
		}
		const res = await fetch(LEDGER_URL, {
			method: "POST",
			credentials: "include",
			headers: {
				"Content-Type": "application/json",
				...(options.recorderToken ? { "x-recorder-token": options.recorderToken } : {}),
			},
			body: JSON.stringify({
				upload_ref: target.upload_ref,
				filename: options.filename,
				contentType,
				sizeBytes: options.blob.size,
				kind: options.kind ?? "asset",
				...(options.made ? { made: true } : {}),
			}),
		});
		const json = (await res.json().catch(() => ({}))) as { url?: string };
		if (!res.ok) return null;
		return { url: json.url || target.file_url, mediaId: null, viaProxy: false, storage: target.store, ...(target.fallback_message ? { notice: target.fallback_message } : {}) };
	} catch (err) {
		console.warn(`[app-storage-upload] ${target.store} upload error:`, err);
		failure.reason ??= "Your browser could not reach it.";
		return null;
	}
}

/**
 * Browser → our relay → HighLevel. When that fails, try next: a folder the
 * person chose in their own storage. Another store's own address when the
 * install keeps My Files there. Returns null if every direct attempt fails.
 */
async function uploadDirect(
	options: AppStorageUploadOptions,
	contentType: string,
	sampled: SampledFile | null,
	failure: DirectFailure,
): Promise<AppStorageUpload | null> {
	try {
		const target = await fetchUploadTarget(options, false);
		if (!target?.upload_url) return null;
		if (target.storage === "put") return uploadToStoreTarget(target, options, contentType, failure);
		// The relay stores the bytes under the user's own folder (the ticket's);
		// their own location has no per-user folder, and none is named for it.
		// A request that could not be made counts as refused: a host that takes
		// no body this large may close the connection instead of answering.
		const uploadRes = await sendHighLevelUpload(target, options.blob, {
			// Prefixed so two uploads of the same filename don't collide in the folder.
			name: `${Date.now()}_${options.filename}`,
			filename: options.filename,
			contentType,
		}).catch((err: unknown) => {
			console.warn("[app-storage-upload] Direct upload could not be sent:", err);
			return null;
		});
		if (!uploadRes?.ok) {
			const detail = uploadRes ? await uploadRes.text().catch(() => "") : "";
			console.warn(
				`[app-storage-upload] Direct upload failed (${uploadRes?.status ?? "no answer"}): ${detail}`,
			);
			// HighLevel (or the relay to it) refused it: a folder of the person's own
			// storage when they chose one, rather than the size-capped proxy.
			const fallback = await fetchUploadTarget(options, true);
			return fallback?.storage === "put" ? uploadToStoreTarget(fallback, options, contentType, failure) : null;
		}

		const { url, mediaId } = readGhlResponse(
			(await uploadRes.json().catch(() => ({}))) as Record<string, unknown>,
		);
		// A stored file with no URL is still stored: report it rather than falling
		// back, which would upload the same bytes a second time. Nothing to record
		// in the ledger without the URL it joins on.
		const notice = target.fallback_message ? { notice: target.fallback_message } : {};
		if (!url) return { url: "", mediaId, viaProxy: false, ...notice };

		void recordUpload(
			{ url, mediaId, locationId: target.location_id },
			options,
			contentType,
			sampled,
		);
		return { url, mediaId, viaProxy: false, ...notice };
	} catch (err) {
		if (err instanceof StorageFullUploadError) throw err;
		console.warn("[app-storage-upload] Direct upload error:", err);
		return null;
	}
}

/** The old path: bytes through the function. Subject to its body-size limit. */
async function uploadViaProxy(
	options: AppStorageUploadOptions,
	contentType: string,
	failure: DirectFailure = {},
): Promise<AppStorageUpload> {
	const form = new FormData();
	form.append("file", options.blob, options.filename);
	form.append("filename", options.filename);
	form.append("content_type", contentType);
	if (options.purpose) form.append("purpose", options.purpose);
	if (options.made) form.append("made", "1");
	if (failure.reason) form.append("direct_failed", failure.reason);

	const res = await fetch(options.proxyUrl ?? DEFAULT_PROXY_URL, {
		method: "POST",
		credentials: "include",
		body: form,
	});
	const json = (await res.json().catch(() => ({}))) as {
		url?: string;
		mediaId?: string | null;
		error?: string;
		fallback_message?: string;
	};
	if (!res.ok || !json.url) {
		throw new Error(json.error || `Upload failed (${res.status})`);
	}
	return { url: json.url, mediaId: json.mediaId ?? null, viaProxy: true, ...(json.fallback_message ? { notice: json.fallback_message } : {}) };
}

/**
 * Upload a file to App Storage, directly where possible.
 *
 * @throws if both the direct upload and the proxy fallback fail, and for a
 * `clone-sample` that breaks the audio/size rules.
 */
export async function uploadToAppStorage(
	options: AppStorageUploadOptions,
): Promise<AppStorageUpload> {
	if (options.blob.size <= 0) throw new Error("Empty file");
	const contentType =
		options.contentType || options.blob.type || "application/octet-stream";
	if (options.purpose === "clone-sample") {
		assertCloneSample(options.blob, contentType);
	}

	const descriptor = {
		name: options.filename,
		size: options.blob.size,
		type: contentType,
	};
	if (shouldSplit(descriptor)) return uploadSplit(options, contentType);

	// Three megabytes read, whatever the size; null when they cannot be.
	return uploadWhole(options, contentType, await sampleFile(options.blob));
}

/**
 * One upload attempt: direct, then the proxy if that failed. `sampled` goes
 * to the ledger with a direct upload; the proxy route records its own.
 */
async function uploadWhole(
	options: AppStorageUploadOptions,
	contentType: string,
	sampled: SampledFile | null,
): Promise<AppStorageUpload> {
	// A HighLevel workflow's job: the file goes where its save stamp says, or the upload
	// fails (lib/storage/workflow-save.ts). Neither the direct attempt nor the proxy is tried.
	const workflowSave = currentWorkflowSave();
	if (workflowSave !== undefined) {
		const saved = await uploadForWorkflowSave(workflowSave, {
			blob: options.blob,
			filename: options.filename,
			contentType,
			kind: options.kind ?? "asset",
		});
		return { url: saved.url, mediaId: saved.fileId, viaProxy: false, storage: saved.storageType };
	}
	const failure: DirectFailure = {};
	const direct = await uploadDirect(options, contentType, sampled, failure);
	const stored = direct ?? (await uploadViaProxy(options, contentType, failure));
	showUploadNotice(stored.notice);
	return stored;
}

/**
 * Store a file too large to go whole as a set of overlapping parts.
 *
 * The provider caps a single file well below the size of an hour-long screen
 * recording, and the proxy fallback caps it far lower still, so without this a
 * long take simply fails at the end of the recording that produced it. Splitting
 * is imported lazily because it pulls in ffmpeg's WASM glue, which no ordinary
 * upload should pay for.
 */
async function uploadSplit(
	options: AppStorageUploadOptions,
	contentType: string,
): Promise<AppStorageUpload> {
	const { registerPartsManifest, uploadFileChunked } = await import(
		"@/lib/upload/chunked"
	);
	const file =
		options.blob instanceof File
			? options.blob
			: new File([options.blob], options.filename, { type: contentType });

	const firstPart: { stored?: AppStorageUpload } = {};
	const result = await uploadFileChunked({
		file,
		registerManifest: (manifest) =>
			registerPartsManifest("SharedStorage", manifest),
		// `whole` is the whole file's measurement, given with part 1 only.
		upload: async (part, index, _total, whole) => {
			const stored = await uploadWhole(
				{ ...options, blob: part, filename: part.name, contentType: part.type },
				part.type,
				whole,
			);
			if (index === 0) firstPart.stored = stored;
			return { fileId: stored.mediaId ?? "", url: stored.url };
		},
	});

	return {
		url: result.url ?? "",
		mediaId: result.fileId || (firstPart.stored?.mediaId ?? null),
		viaProxy: firstPart.stored?.viaProxy ?? false,
		parts: result.parts,
		totalDurationSec: result.totalDurationSec,
	};
}
