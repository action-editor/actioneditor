import { uploadForUser } from "@/lib/my-files/upload";
import { MyFilesError } from "@/lib/storage/account";
import { StorageQuotaError } from "@/lib/storage/quota";
import { StorageFullError } from "@/lib/storage/usage";

/**
 * A picture added to a template in the editor (both editors:
 * /api/editor/… and the HighLevel one, /api/ghl/…), kept in the person's My
 * Files like any upload: HighLevel, or a folder they chose in their own
 * storage, never this install's Supabase.
 * Counted against their storage; a full account goes to their own folder or
 * is refused with the upgrade offer.
 *
 * Answers { url, storage, notice? }, or { error } with the status.
 */
export async function uploadTemplateImage(params: {
	internalUserId: string;
	contentType: string;
	filename: string;
	bytes: ArrayBuffer;
	where: string;
}): Promise<Response> {
	const { internalUserId, contentType, filename, bytes } = params;
	if (bytes.byteLength === 0) return Response.json({ error: "File is empty" }, { status: 400 });
	if (!contentType.startsWith("image/")) {
		return Response.json({ error: `Unsupported image type: ${contentType || "unknown"}` }, { status: 400 });
	}
	try {
		const result = await uploadForUser({ role: "input", internalUserId, contentType, filename, bytes });
		return Response.json({
			url: result.url,
			storage: result.storage,
			...(result.fallbackMessage ? { notice: result.fallbackMessage } : {}),
		});
	} catch (err) {
		if (err instanceof StorageFullError || err instanceof StorageQuotaError) return err.toResponse();
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		console.error(`[${params.where}] Upload failed:`, err);
		return Response.json({ error: err instanceof Error ? err.message : "Upload failed" }, { status: 500 });
	}
}
