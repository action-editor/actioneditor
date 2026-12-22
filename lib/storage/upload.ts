import { OWN_STORE_ID, storeAccountFile, type AccountStored } from "@/lib/storage/account";
import type { ResolveStorageInput, StorageTarget } from "@/lib/storage/destination";
import { recordStorageObject } from "@/lib/storage/object-ledger";
import { describeDestinationFallback, uploadToDestination } from "@/lib/storage/output-destination";
import type { ShareProvider } from "@/lib/storage/providers/types";
import { getServiceSupabase } from "@/lib/supabase/service";

export interface StorageQuotaCheck {
	ownerId: string;
	addBytes: number;
}

export interface PerformUploadInput {
	resolve: ResolveStorageInput;
	/** Stable storage-path prefix inside the supabase bucket, e.g. `${owner}/generations/${templateId}`. */
	supabasePathPrefix: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	/** When true, use the private supabase bucket and return a signed URL. */
	privateSupabase?: boolean;
	/** Optional GHL Media Library folder id. */
	ghlParentId?: string | null;
	/** For the storage ledger: 'render' | 'thumbnail' | 'product-lab' | … */
	ledgerKind?: string;
	/**
	 * Set for a finished render or export: it goes to the person's own output
	 * destination when they set one (lib/storage/output-destination.ts).
	 * Thumbnails and working files never do. `title` names the file there.
	 */
	output?: { title?: string | null; id: string };
	/**
	 * `"output"`: a generated file (not a render: those use `output`), which
	 * goes to the person's own output destination when they chose one
	 * (lib/storage/account/connection-store.ts). Left out: account storage.
	 */
	role?: "output";
	/**
	 * Storage quota to enforce, if any. Checked lazily — only when the upload
	 * actually lands in a Supabase bucket. Callers must not check the quota
	 * up-front: `users.max_storage_bytes` governs our buckets only, so a user
	 * with a zero-byte cap (a lifetime buyer, or a free user) would be
	 * wrongly rejected for an upload destined for HighLevel.
	 *
	 * Throws `StorageQuotaError` when the cap would be exceeded.
	 */
	quota?: StorageQuotaCheck;
}

export interface PerformUploadResult {
	fileUrl: string;
	/**
	 * A storage plugin's stored value (`ShareProvider`: each plugin merges its
	 * own in) only for an `output` sent to the person's own destination.
	 */
	storageType: "supabase" | "ghl" | ShareProvider;
	storageMeta: Record<string, unknown>;
	fallbackReason?: "no_ghl_connection" | "no_location" | "upload_failed" | "storage_full";
	/**
	 * When fallbackReason === 'upload_failed', this carries the underlying
	 * exception message (e.g. "GHL media upload failed (401): Unauthorized") so
	 * the API caller can surface it to the user. Not stored separately on the
	 * row — `storageMeta.ghl_upload_error` already captures it.
	 */
	fallbackDetail?: string;
	/** The account stores' labels when the file fell back: for describeFallback. */
	fallbackStores?: { from?: string; to?: string; own?: boolean };
	/** The person's own destination was set but not used, or its copy failed: what to tell them. */
	destinationMessage?: string;
}

/**
 * Store a file for an account: the person's own output destination for an
 * `output`, else account storage (lib/storage/account: the preferred store,
 * then the install's fallback store when it fails). Centralised so
 * browser-render, thumbnail upload, and future upload surfaces all behave
 * identically.
 *
 * Throws `StorageQuotaError` if `input.quota` is set and the upload lands in
 * our buckets over the cap, and `StorageFullError` for the shared HighLevel cap.
 */
export async function performStorageUpload(input: PerformUploadInput): Promise<PerformUploadResult> {
	// The person's own destination first. Without "keep a copy" the provider
	// file is the output: nothing goes to account storage, the ledger or the cap.
	let destinationMessage: string | undefined;
	let copy: { meta: Record<string, unknown>; fileUrl: string } | null = null;
	if (input.output) {
		const ext = input.filename.includes(".") ? (input.filename.split(".").pop() as string) : "bin";
		const sent = await uploadToDestination(getServiceSupabase(), input.resolve.internalUserId, {
			...input.output,
			ext,
			contentType: input.contentType,
			bytes: input.bytes,
		}).catch((e) => ({ output: null, keepCopy: false, label: null, problem: e instanceof Error ? e.message : String(e) }));
		if (sent.output && !sent.keepCopy) {
			return { fileUrl: sent.output.fileUrl, storageType: sent.output.provider, storageMeta: sent.output.meta };
		}
		if (sent.output) copy = { meta: sent.output.meta, fileUrl: sent.output.fileUrl };
		else if (sent.problem) destinationMessage = describeDestinationFallback(sent.label ?? "your storage destination", sent.problem);
	}
	const result = await performStorageUploadUnrecorded(input);
	if (copy) result.storageMeta = { ...result.storageMeta, copy: copy.meta, copy_url: copy.fileUrl };
	if (destinationMessage) result.destinationMessage = destinationMessage;
	// Usage and cleanup both read the ledger; never awaited, never fails the upload.
	// A file in the person's own destination is not ours to count or clean up.
	const { ledger, ...answer } = result;
	if (!ledger) return answer;
	// Awaited: the host stops work still running once the answer is sent (lib/util/wait-until.ts). Never throws.
	await recordStorageObject({
		...ledger,
		userId: input.resolve.internalUserId,
		url: result.fileUrl,
		filename: input.filename,
		contentType: input.contentType,
		sizeBytes: input.bytes.byteLength,
		kind: input.ledgerKind ?? null,
		projectId: input.resolve.projectId ?? null,
	});
	return answer;
}

async function performStorageUploadUnrecorded(
	input: PerformUploadInput,
): Promise<PerformUploadResult & { ledger: AccountStored["ledger"] }> {
	// The account's preferred store, then the install's fallback store
	// (lib/storage/account).
	const stored = await storeAccountFile(
		{
			userId: input.resolve.internalUserId,
			activeGhlContext: input.resolve.activeGhlContext,
			pathPrefix: input.supabasePathPrefix,
			private: input.privateSupabase,
			folderId: input.ghlParentId ?? null,
			quota: input.quota,
			...(input.role ? { role: input.role } : {}),
			where: "performStorageUpload",
		},
		{ name: input.filename, contentType: input.contentType, bytes: input.bytes },
	);
	return {
		fileUrl: stored.url,
		storageType: stored.storageType as PerformUploadResult["storageType"],
		storageMeta: stored.meta,
		...(stored.fallbackReason ? { fallbackReason: stored.fallbackReason } : {}),
		...(stored.fallbackDetail ? { fallbackDetail: stored.fallbackDetail } : {}),
		...(stored.fallbackReason ? { fallbackStores: { from: stored.fallbackFrom, to: stored.label, ...(stored.store === OWN_STORE_ID ? { own: true } : {}) } } : {}),
		ledger: stored.ledger,
	};
}

/** Re-export for downstream consumers. */
export type { StorageTarget };
