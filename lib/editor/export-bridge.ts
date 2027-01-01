/**
 * openreel-export-bridge.ts — Uploads rendered video/audio to the account's
 * storage, as the upload routes direct (lib/storage/account): HighLevel
 * (through this site's relay), the person's own destination, or any other
 * store's own address (`target: "put"`). Never this install's Supabase.
 *
 * When a GHL location context is available the client sends the blob to the
 * relay address our resolve-upload-target endpoint answers
 * (integrations/highlevel/upload-relay.ts). The server streams it on to
 * HighLevel's medias API with the location's token, which never reaches the
 * tab, and holds none of the bytes, so HighLevel hosts the file natively.
 *
 * Without a resolve endpoint the presign endpoint is asked instead; it answers
 * the same targets. After the upload, confirm-upload registers the render row.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { sendDirectUpload, sendHighLevelUpload } from "@/lib/storage/direct-upload";
import { currentWorkflowSave } from "@/lib/storage/workflow-save-context";
import { uploadForWorkflowSave } from "@/lib/storage/workflow-save-upload";
import type { DirectUploadForm } from "@/lib/storage/providers/writer";
import { getEditorHost } from "@/packages/editor-host";
import {
	hashCaptionWords,
	hashString,
	readCaptionMeta,
	textToSrtSingleCue,
	wordsToSrtPerWord,
	writeCaptionMeta,
	writeCaptionSrtFallback,
	type CaptionWord,
} from "@/lib/caption/srt";

/**
 * The surface's form fields for an upload route (a HighLevel location and
 * company), without the experience id the context still carries for other
 * code: the upload routes take none.
 */
function uploadFormFields(context: Pick<MediaEditorContext, "browserRenderFields">): Record<string, string> {
	return { ...(context.browserRenderFields ?? {}) };
}

export interface ExportProgress {
	phase: string;
	progress: number;
	complete: boolean;
	error: string | null;
	fileUrl?: string;
	storageType?: string;
}

type ProgressCallback = (state: ExportProgress) => void;

const COPY_FAILED = (label: string) =>
	`The copy for ${label} was refused (check the bucket's CORS rules and the connection's permissions); the export itself is saved.`;

// ── GHL upload (through this site's relay) ───────────────────────────────────
// Not on the seam yet: the presign answer's `target` ("ghl", "destination", "put") picks the upload in this
// file, and the result's `storageType` is tested for "ghl" in the message below, keep in
// step with lib/upload/presigned.ts and lib/storage/account/index.ts.

interface ResolveGhlResult {
	target: "ghl";
	/** This site's relay, with a signed ticket: never HighLevel's address, never a token. */
	upload_url: string;
	location_id: string;
	company_id: string | null;
	/**
	 * Folder to upload into. Always set for the app-owned shared location, where
	 * it keeps each user's media separated.
	 */
	folder_id?: string | null;
	copy_to?: DestinationOffer;
	destination_problem?: string;
	/** An earlier account store was passed over (lib/storage/account offerAccountUpload). */
	fallback_message?: string;
}

/** An upload address in the person's own storage (lib/storage/output-destination.ts). */
interface DestinationOffer {
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	upload_form?: DirectUploadForm;
	output_token: string;
	provider: string;
	label: string;
}

/** The person's own destination holds the output: nothing goes to account storage. */
interface ResolveDestinationResult extends DestinationOffer {
	target: "destination";
	render_id: string;
}

interface UploadOutcome {
	fileUrl: string;
	storageType: string;
	fallbackMessage?: string;
	/** Where the person's own destination is, when the file (or its copy) went there. */
	savedTo?: string;
}

/** PUT the blob to an offered address; false when the provider or the browser refused. */
async function putToDestination(blob: Blob, offer: DestinationOffer): Promise<boolean> {
	try {
		const res = await sendDirectUpload(offer, blob);
		return res.ok;
	} catch {
		// A bucket whose CORS rules do not allow this site fails here, before any answer.
		return false;
	}
}

/** "Keep a copy": the second upload, to the person's own destination. Its token when it arrived. */
async function putCopy(blob: Blob, offer: DestinationOffer | undefined, onProgress: ProgressCallback): Promise<string | undefined> {
	if (!offer) return undefined;
	onProgress({ phase: `Copying to ${offer.label}...`, progress: 96, complete: false, error: null });
	return (await putToDestination(blob, offer)) ? offer.output_token : undefined;
}

function joinMessages(...parts: Array<string | null | undefined>): string | undefined {
	return parts.filter(Boolean).join(" ") || undefined;
}

const DESTINATION_FAILED = (label: string) =>
	`Could not save to ${label} (the upload was refused: check the bucket's CORS rules and the connection's permissions), so this was saved to your account storage instead.`;

/**
 * Upload straight to the person's own destination and register the render.
 * A refused upload falls back to account storage and says so.
 */
async function uploadToOwnDestination(
	blob: Blob,
	filename: string,
	contentType: string,
	resolved: ResolveDestinationResult,
	templateId: string,
	context: MediaEditorContext,
	onProgress: ProgressCallback,
): Promise<UploadOutcome> {
	const mb = (blob.size / 1e6).toFixed(1);
	onProgress({ phase: `Uploading to ${resolved.label} (${mb} MB)...`, progress: 92, complete: false, error: null });
	const fallBack = async (): Promise<UploadOutcome> => {
		const out = await uploadViaPresigned(blob, filename, contentType, templateId, context, onProgress, true);
		return { ...out, fallbackMessage: [DESTINATION_FAILED(resolved.label), out.fallbackMessage].filter(Boolean).join(" ") };
	};
	if (!context.confirmUploadUrl || !(await putToDestination(blob, resolved))) return fallBack();

	onProgress({ phase: "Registering render...", progress: 98, complete: false, error: null });
	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const confirmRes = await fetch(`${context.confirmUploadUrl}${qs}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			file_url: "",
			file_path: "",
			render_id: resolved.render_id,
			template_id: templateId,
			content_type: contentType,
			size_bytes: blob.size,
			source: "openreel",
			output_token: resolved.output_token,
			...uploadFormFields(context),
		}),
	});
	const confirmJson = (await confirmRes.json().catch(() => ({}))) as { file_url?: string; storage_type?: string; error?: string };
	if (!confirmRes.ok || !confirmJson.file_url) {
		console.warn("[export-bridge] destination confirm failed, falling back:", confirmJson.error);
		return fallBack();
	}
	return { fileUrl: confirmJson.file_url, storageType: confirmJson.storage_type || resolved.provider, savedTo: resolved.label };
}

/**
 * Any other account store (lib/storage/account): PUT to its address, then
 * confirm with `upload_ref`. Lets a new store work with no change here.
 */
interface ResolvePutResult {
	target: "put";
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	upload_form?: DirectUploadForm;
	file_url: string;
	store: string;
	upload_ref: string;
	render_id: string;
	copy_to?: DestinationOffer;
	destination_problem?: string;
	fallback_message?: string;
}

type ResolveResult = ResolveGhlResult | ResolveDestinationResult | ResolvePutResult;

/** Upload to an account store's own address and register the render. */
async function uploadToAccountStore(
	blob: Blob,
	filename: string,
	contentType: string,
	resolved: ResolvePutResult,
	templateId: string,
	context: MediaEditorContext,
	onProgress: ProgressCallback,
): Promise<UploadOutcome> {
	if (!context.confirmUploadUrl) throw new Error("Upload endpoints not configured");
	const mb = (blob.size / 1e6).toFixed(1);
	onProgress({ phase: `Uploading ${filename} (${mb} MB)...`, progress: 92, complete: false, error: null });
	const putRes = await sendDirectUpload(resolved, blob, { name: filename });
	if (!putRes.ok) throw new Error(`Direct upload failed (${putRes.status})`);

	const copyToken = await putCopy(blob, resolved.copy_to, onProgress);
	onProgress({ phase: "Finalizing...", progress: 98, complete: false, error: null });
	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const confirmRes = await fetch(`${context.confirmUploadUrl}${qs}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			file_url: resolved.file_url,
			file_path: "",
			render_id: resolved.render_id,
			template_id: templateId,
			content_type: contentType,
			size_bytes: blob.size,
			source: "openreel",
			upload_ref: resolved.upload_ref,
			...(copyToken ? { copy_token: copyToken } : {}),
			...uploadFormFields(context),
		}),
	});
	const confirmJson = (await confirmRes.json().catch(() => ({}))) as {
		file_url?: string;
		storage_type?: string;
		fallback_message?: string;
		error?: string;
	};
	if (!confirmRes.ok) throw new Error(confirmJson.error || `Confirm failed (${confirmRes.status})`);
	return {
		fileUrl: confirmJson.file_url || resolved.file_url,
		storageType: confirmJson.storage_type || resolved.store,
		savedTo: copyToken ? resolved.copy_to?.label : undefined,
		fallbackMessage: joinMessages(
			// Confirm repeats the offer's fallback line (and adds the copy's) from upload_ref.
			confirmJson.fallback_message || resolved.fallback_message,
			resolved.copy_to && !copyToken ? COPY_FAILED(resolved.copy_to.label) : resolved.destination_problem,
		),
	};
}

async function uploadDirectToGhl(
	blob: Blob,
	filename: string,
	resolved: ResolveGhlResult,
	templateId: string,
	context: MediaEditorContext,
	onProgress: ProgressCallback,
): Promise<UploadOutcome> {
	const mb = (blob.size / 1e6).toFixed(1);
	onProgress({ phase: `Uploading ${filename} to HighLevel (${mb} MB)...`, progress: 92, complete: false, error: null });

	// The folder is the ticket's (`resolved.folder_id`); none is named here.
	const res = await sendHighLevelUpload(resolved, blob, { name: filename, contentType: blob.type || undefined });

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`GHL media upload failed (${res.status}): ${text || res.statusText}`);
	}

	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	const mediaId =
		(typeof json.fileId === "string" && json.fileId) ||
		(typeof json._id === "string" && json._id) ||
		(typeof json.id === "string" && json.id) ||
		"";
	const ghlUrl =
		(typeof json.url === "string" && json.url) ||
		(typeof json.fileUrl === "string" && json.fileUrl) ||
		"";

	if (!ghlUrl) {
		throw new Error("GHL upload succeeded but response did not include a URL");
	}

	const copyToken = await putCopy(blob, resolved.copy_to, onProgress);

	onProgress({ phase: "Registering render...", progress: 98, complete: false, error: null });

	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const confirmRes = await fetch(`${context.confirmUploadUrl}${qs}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			...(copyToken ? { copy_token: copyToken } : {}),
			file_url: ghlUrl,
			file_path: "",
			render_id: crypto.randomUUID(),
			template_id: templateId,
			content_type: blob.type || "video/mp4",
			size_bytes: blob.size,
			source: "openreel",
			ghl_direct: true,
			ghl_url: ghlUrl,
			ghl_media_id: mediaId,
			ghl_location_id: resolved.location_id,
			ghl_company_id: resolved.company_id,
			...uploadFormFields(context),
		}),
	});

	if (!confirmRes.ok) {
		const confirmJson = (await confirmRes.json().catch(() => ({}))) as { error?: string };
		console.warn("[export-bridge] confirm after GHL upload failed:", confirmJson.error);
	}

	return {
		fileUrl: ghlUrl,
		storageType: "ghl",
		savedTo: copyToken ? resolved.copy_to?.label : undefined,
		fallbackMessage: joinMessages(
			resolved.fallback_message,
			resolved.copy_to && !copyToken ? COPY_FAILED(resolved.copy_to.label) : resolved.destination_problem,
		),
	};
}

// ── Ask the presign endpoint where the file goes ─────────────────────────────

async function uploadViaPresigned(
	blob: Blob,
	filename: string,
	contentType: string,
	templateId: string,
	context: MediaEditorContext,
	onProgress: ProgressCallback,
	/** The person's own destination just refused this file: ask for account storage. */
	skipDestination = false,
	/**
	 * The upload to the address account storage answered (HighLevel's relay, a
	 * store's "put") just failed: ask only for what may keep it after that (a
	 * folder of the person's own), so the same bytes never go to that store twice.
	 */
	failedAlready: { store: string; error: unknown } | null = null,
): Promise<UploadOutcome> {
	if (!context.presignedUploadUrl || !context.confirmUploadUrl) {
		throw new Error("Presigned upload endpoints not configured");
	}

	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";

	onProgress({ phase: "Preparing upload...", progress: 90, complete: false, error: null });

	const presignRes = await fetch(`${context.presignedUploadUrl}${qs}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			filename,
			content_type: contentType,
			size_bytes: blob.size,
			template_id: templateId,
			output_destination: true,
			...(skipDestination ? { skip_output_destination: true } : {}),
			...(failedAlready ? { failed_already: true } : {}),
			...uploadFormFields(context),
		}),
	});

	const resolved = (await presignRes.json().catch(() => ({}))) as ResolveResult;
	// Nothing may keep it ("choose a folder in Settings", storage full): that is the message to show.
	if (!presignRes.ok) {
		const error = (resolved as unknown as { error?: unknown }).error;
		throw new Error(typeof error === "string" && error ? error : `Upload failed (${presignRes.status})`);
	}

	if (failedAlready) {
		// An install whose only store is the one that failed answers it again: the first failure stands.
		const again = resolved.target === "ghl" ? "highlevel" : resolved.target === "put" ? resolved.store : null;
		if (again && again === failedAlready.store) {
			throw failedAlready.error instanceof Error ? failedAlready.error : new Error(String(failedAlready.error));
		}
	}

	if (resolved.target === "destination") {
		return uploadToOwnDestination(blob, filename, contentType, resolved, templateId, context, onProgress);
	}
	if (resolved.target === "ghl") {
		return uploadDirectToGhl(blob, filename, resolved as ResolveGhlResult, templateId, context, onProgress);
	}
	if (resolved.target === "put") {
		return uploadToAccountStore(blob, filename, contentType, resolved, templateId, context, onProgress);
	}
	throw new Error("This page is an older version. Reload it and export again.");
}

// ── Public entry point ───────────────────────────────────────────────────────

export async function exportAndUpload(opts: {
	exportBlob: Blob;
	format: string;
	templateId: string;
	context: MediaEditorContext;
	onProgress: ProgressCallback;
}): Promise<void> {
	const { exportBlob, format, templateId, context, onProgress } = opts;

	const ext = format === "mov" ? "mov" : format === "webm" ? "webm" : "mp4";
	const contentType = exportBlob.type || `video/${ext}`;
	const filename = `render.${ext}`;

	// A HighLevel workflow's job: the render goes where its save stamp says, or the export
	// fails (lib/storage/workflow-save.ts). None of the places below is asked.
	const workflowSave = currentWorkflowSave();
	if (workflowSave !== undefined) {
		const mb = (exportBlob.size / 1e6).toFixed(1);
		onProgress({ phase: `Uploading ${filename} (${mb} MB)...`, progress: 92, complete: false, error: null });
		const saved = await uploadForWorkflowSave(workflowSave, { blob: exportBlob, filename, contentType, templateId, kind: "render" });
		onProgress({
			phase: saved.storageType === "ghl" ? "Uploaded to HighLevel Media Library." : "Saved to the workflow's Hugging Face bucket.",
			progress: 100,
			complete: true,
			error: null,
			fileUrl: saved.url,
			storageType: saved.storageType,
		});
		return;
	}

	let result: UploadOutcome;

	if (context.resolveUploadTargetUrl) {
		onProgress({ phase: "Resolving upload destination...", progress: 88, complete: false, error: null });

		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";

		try {
			const resolveRes = await fetch(`${context.resolveUploadTargetUrl}${qs}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					filename,
					content_type: contentType,
					size_bytes: exportBlob.size,
					template_id: templateId,
					// This client understands `target: "destination"` and `copy_to`.
					output_destination: true,
					...uploadFormFields(context),
				}),
			});

			const resolved = (await resolveRes.json().catch(() => ({}))) as ResolveResult;

			if (resolveRes.ok && resolved.target === "destination") {
				result = await uploadToOwnDestination(exportBlob, filename, contentType, resolved, templateId, context, onProgress);
			} else if (resolveRes.ok && resolved.target === "ghl") {
				try {
					result = await uploadDirectToGhl(
						exportBlob, filename, resolved as ResolveGhlResult,
						templateId, context, onProgress,
					);
				} catch (ghlErr) {
					// Try next: a folder the person chose in their own storage (the site's
					// own storage never stands in for HighLevel), else the upload fails and says so.
					console.warn("[export-bridge] HighLevel upload failed, asking for the next place:", ghlErr);
					result = await uploadViaPresigned(exportBlob, filename, contentType, templateId, context, onProgress, false, {
						store: "highlevel",
						error: ghlErr,
					});
				}
			} else if (resolveRes.ok && resolved.target === "put") {
				try {
					result = await uploadToAccountStore(exportBlob, filename, contentType, resolved, templateId, context, onProgress);
				} catch (putErr) {
					console.warn("[export-bridge] account store upload failed, asking for the next place:", putErr);
					result = await uploadViaPresigned(exportBlob, filename, contentType, templateId, context, onProgress, false, {
						store: resolved.store,
						error: putErr,
					});
				}
			} else {
				result = await uploadViaPresigned(exportBlob, filename, contentType, templateId, context, onProgress);
			}
		} catch (resolveErr) {
			console.warn("[export-bridge] resolve-upload-target failed, falling back to presigned:", resolveErr);
			result = await uploadViaPresigned(exportBlob, filename, contentType, templateId, context, onProgress);
		}
	} else {
		result = await uploadViaPresigned(exportBlob, filename, contentType, templateId, context, onProgress);
	}

	const dest = result.savedTo && result.storageType !== "ghl"
		? `Saved to ${result.savedTo}.`
		: `${result.storageType === "ghl" ? "Uploaded to HighLevel Media Library." : "Uploaded to storage."}${result.savedTo ? ` A copy is in ${result.savedTo}.` : ""}`;

	onProgress({
		phase: `${dest}${result.fallbackMessage ? ` ${result.fallbackMessage}` : ""}`,
		progress: 100,
		complete: true,
		error: null,
		fileUrl: result.fileUrl,
		storageType: result.storageType,
	});
}

// ── Lightweight blob upload (for TTS audio, etc.) ────────────────────────────

/**
 * Upload a media blob (audio, image, etc.) and return its public URL.
 *
 * A guest has nowhere to upload to: the URL is a `blob:` one for this tab, and
 * nothing leaves the device. Every caller imports the blob into the project
 * too, so the guest's save keeps it in IndexedDB under a `local://` src
 * (assignLocalMediaUrls in packages/actioneditor-editor/services/local-projects.ts).
 *
 * Priority:
 *   1. Direct browser → HighLevel, with imageUploadUrl / videoUploadUrl as its
 *      own fallback. Those routes carry the bytes through a function, so they are
 *      subject to its body-size limit; going direct first is what lets a large
 *      asset upload at all.
 *   2. resolveUploadTargetUrl — GHL-direct for GHL surfaces. Also registers a
 *      render row, which is why it is not the primary path for a plain asset.
 *   3. presignedUploadUrl — the same targets, asked of the presign endpoint (last resort).
 */
export async function uploadMediaBlob(opts: {
	blob: Blob;
	filename: string;
	contentType: string;
	templateId: string;
	context: MediaEditorContext;
}): Promise<string> {
	const { blob, filename, contentType, context } = opts;
	if (!getEditorHost().storage.account) return URL.createObjectURL(blob);

	// A HighLevel workflow's job: the stamp's place or a failure, with none of the steps below.
	const workflowSave = currentWorkflowSave();
	if (workflowSave !== undefined) {
		const saved = await uploadForWorkflowSave(workflowSave, {
			blob,
			filename,
			contentType,
			templateId: opts.templateId,
			kind: contentType.startsWith("audio/") ? "tts" : "asset",
		});
		return saved.url;
	}

	// ── 1. Use the dedicated upload endpoints (GHL-first via account storage) ──
	const isImage = contentType.startsWith("image/");
	const isAudio = contentType.startsWith("audio/");
	const uploadUrl = isImage
		? context.imageUploadUrl
		: (!isAudio ? context.videoUploadUrl : context.imageUploadUrl);

	try {
		const { url } = await uploadToAppStorage({
			blob,
			filename,
			contentType,
			kind: isAudio ? "tts" : "asset",
			// Surface-appropriate fallback: a GHL surface has its own upload route,
			// and the helper's default is the app one.
			proxyUrl: uploadUrl ?? undefined,
		});
		// An empty URL means the file stored but the provider named no URL. This
		// caller has to return one, so keep going rather than hand back nothing.
		if (url) return url;
	} catch (err) {
		console.warn("[export-bridge] App Storage upload failed:", err);
	}

	// ── 2. GHL-direct via resolve-upload-target (GHL surfaces) ──
	if (context.resolveUploadTargetUrl) {
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		try {
			const resolveRes = await fetch(`${context.resolveUploadTargetUrl}${qs}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					filename,
					content_type: contentType,
					size_bytes: blob.size,
					template_id: opts.templateId,
					...uploadFormFields(context),
				}),
			});
			const resolved = (await resolveRes.json().catch(() => ({}))) as ResolveResult;

			if (resolveRes.ok && resolved.target === "ghl") {
				try {
					const r = await uploadDirectToGhl(
						blob, filename, resolved as ResolveGhlResult,
						opts.templateId, context, () => {},
					);
					return r.fileUrl;
				} catch {
					// fall through to presigned
				}
			}
			if (resolveRes.ok && resolved.target === "put") {
				try {
					const r = await uploadToAccountStore(blob, filename, contentType, resolved, opts.templateId, context, () => {});
					if (r.fileUrl) return r.fileUrl;
				} catch {
					// fall through to presigned
				}
			}
		} catch {
			// fall through
		}
	}

	// ── 3. The presign endpoint (last resort) ──
	if (context.presignedUploadUrl) {
		const r = await uploadViaPresigned(blob, filename, contentType, opts.templateId, context, () => {});
		return r.fileUrl;
	}

	throw new Error("No upload endpoint configured");
}

// ── Caption SRT upload (rich-caption src) ────────────────────────────────────

// HighLevel rejects `.srt` uploads, but ShotStack classifies the caption src by
// content (not extension), so we host the SRT body as a `.txt`/text-plain file.
const SRT_CONTENT_TYPE = "text/plain";
const SRT_FILE_EXT = "txt";

/** The caption files this page has uploaded, by template and hash, for the saves after the one that did (as `hostedHere` in lib/narration/sync.ts). */
const srtsUploadedHere = new Map<string, string>();

interface EditAsset {
	type?: string;
	src?: string;
	text?: string;
	words?: unknown;
	[key: string]: unknown;
}

function resolveClipLength(val: unknown): number {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const n = Number(val);
		if (Number.isFinite(n)) return n;
	}
	return 5;
}

/**
 * Browser-side counterpart to `processTemplateCaptionsForSave`: generate a
 * per-word SRT for every caption clip, upload it to HighLevel, and rewrite the
 * asset to `rich-caption` with `src` set. Stores the SRT URL + hash in the
 * inert `__CFS_CAPTION_*` merge metadata so the server save hook de-dupes
 * (reuses the URL) instead of re-uploading. Mutates `edit` in place; best-effort.
 *
 * Not for a guest: the SRT is for a render on our servers, and the URL it
 * writes into the edit would be a `blob:` one that dies with the tab.
 */
export async function uploadCaptionSrtsForEdit(
	edit: Record<string, unknown>,
	templateId: string,
	context: MediaEditorContext,
): Promise<void> {
	if (!getEditorHost().storage.account) return;
	const timeline = edit?.timeline as { tracks?: unknown } | undefined;
	const tracks = timeline && Array.isArray(timeline.tracks) ? (timeline.tracks as Array<{ clips?: unknown }>) : [];
	if (tracks.length === 0) return;

	let srtIndex = 0;
	for (let ti = 0; ti < tracks.length; ti++) {
		const clips = Array.isArray(tracks[ti]?.clips) ? (tracks[ti].clips as Array<{ asset?: EditAsset; length?: unknown }>) : [];
		for (let ci = 0; ci < clips.length; ci++) {
			const clip = clips[ci];
			const asset = clip?.asset;
			const type = typeof asset?.type === "string" ? asset.type.toLowerCase() : "";
			if (!asset || (type !== "caption" && type !== "rich-caption")) continue;

			const meta = readCaptionMeta(edit, ti, ci);
			let words: CaptionWord[] = [];
			if (Array.isArray(meta?.words) && meta!.words!.length > 0) {
				words = meta!.words as CaptionWord[];
			} else if (Array.isArray(asset.words) && (asset.words as unknown[]).length > 0) {
				words = asset.words as CaptionWord[];
			}

			const text = typeof asset.text === "string" ? asset.text : "";
			const clipLen = resolveClipLength(clip.length);
			const srt = words.length > 0 ? wordsToSrtPerWord(words) : textToSrtSingleCue(text, clipLen);
			if (!srt) continue;

			const wordHash = words.length > 0 ? hashCaptionWords(words) : hashString(`${text}|${Math.round(clipLen * 1000)}`);

			// De-dupe: caption already uploaded with the same content.
			if (meta?.srtHash === wordHash && meta?.srtUrl) {
				asset.type = "rich-caption";
				asset.src = meta.srtUrl;
				delete asset.words;
				srtIndex += 1;
				continue;
			}

			try {
				const key = `${templateId}|${wordHash}`;
				const url =
					srtsUploadedHere.get(key) ??
					(await uploadMediaBlob({
						blob: new Blob([srt], { type: SRT_CONTENT_TYPE }),
						filename: `caption-${wordHash}.${SRT_FILE_EXT}`,
						contentType: SRT_CONTENT_TYPE,
						templateId,
						context,
					}));
				if (!url) continue;
				srtsUploadedHere.set(key, url);

				asset.type = "rich-caption";
				asset.src = url;
				delete asset.words;
				writeCaptionMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, ti, ci, {
					...(meta ?? {}),
					words,
					srtHash: wordHash,
					srtUrl: url,
				});
				writeCaptionSrtFallback(edit as { merge?: Array<{ find: string; replace: unknown }> }, srtIndex, url);
				srtIndex += 1;
			} catch (err) {
				console.warn(`[export-bridge] caption SRT upload failed (track ${ti} clip ${ci}):`, err);
			}
		}
	}
}

