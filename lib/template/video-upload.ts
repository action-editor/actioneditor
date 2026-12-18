import { getOwnerStorageStats, StorageQuotaError } from "@/lib/storage/quota";
import { performStorageUpload } from "@/lib/storage/upload";
import { StorageFullError } from "@/lib/storage/usage";
import { getServiceSupabase } from "@/lib/supabase/service";

const ALLOWED_VIDEO_TYPES = new Set([
	"video/mp4",
	"video/webm",
	"video/quicktime",
	"video/x-matroska",
	"video/x-msvideo",
]);

export type VideoUploadResult =
	| {
			ok: true;
			url: string;
			availableBytes: number;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			/** Set when storage is full, for the upgrade prompt. */
			storage?: { usedBytes: number; maxBytes: number };
	  };

/**
 * Upload a preprocessed video clip to account storage: the chain
 * (lib/storage/account), so the account's HighLevel location (the page's own
 * when it sent one) first, else our bucket under the per-owner cap. Recorded
 * in the storage ledger.
 */
export async function uploadTemplateVideo(params: {
	internalUserId: string;
	contentType: string;
	filename: string;
	bytes: ArrayBuffer;
	/** The HighLevel location the page is in, ahead of the account's saved one. */
	locationId?: string;
	companyId?: string;
}): Promise<VideoUploadResult> {
	const { internalUserId, contentType, filename, bytes, locationId, companyId } = params;

	if (!ALLOWED_VIDEO_TYPES.has(contentType) && !contentType.startsWith("video/")) {
		return {
			ok: false,
			status: 400,
			error: `Unsupported video type: ${contentType}. Allowed: ${[...ALLOWED_VIDEO_TYPES].join(", ")}`,
		};
	}
	if (bytes.byteLength === 0) {
		return { ok: false, status: 400, error: "File is empty" };
	}

	const safe = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
	try {
		const stored = await performStorageUpload({
			resolve: { internalUserId, activeGhlContext: locationId ? { locationId, companyId: companyId ?? null } : null },
			supabasePathPrefix: `${internalUserId}/processed-clips/${Date.now()}`,
			filename: safe,
			contentType,
			bytes,
			ledgerKind: "processed-clip",
			quota: { ownerId: internalUserId, addBytes: bytes.byteLength },
		});
		// Room left is only ours to say for our own bucket.
		const availableBytes =
			stored.storageType === "supabase" ? (await getOwnerStorageStats(getServiceSupabase(), internalUserId)).availableBytes : -1;
		return { ok: true, url: stored.fileUrl, availableBytes: Math.max(-1, availableBytes) };
	} catch (e) {
		if (e instanceof StorageQuotaError || e instanceof StorageFullError) {
			const usage = e instanceof StorageFullError ? { usedBytes: e.usedBytes, maxBytes: e.maxBytes } : e.usage;
			return {
				ok: false,
				status: 413,
				error: `Not enough storage for ${formatBytes(bytes.byteLength)}. ${e.message}`,
				...(usage ? { storage: usage } : {}),
			};
		}
		return { ok: false, status: 500, error: e instanceof Error ? e.message : String(e) };
	}
}

function formatBytes(n: number): string {
	if (n <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	let value = n;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value < 10 ? value.toFixed(2) : value < 100 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
