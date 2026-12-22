import { cookies } from "@/src/web/request";
import { StorageFullError } from "@/lib/storage/usage";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { uploadToSharedMyFiles } from "@/lib/my-files/upload";

/**
 * POST /api/editor/upload-to-shared-ghl
 *
 * Fallback upload into **My Files** (the shared GHL location's per-user
 * folder). Does not try a connected HighLevel location first — that tree is
 * a different destination, and mixing the two is how a chosen My Files
 * folder came back empty.
 *
 * Request: multipart/form-data with `file`, `filename`, `content_type`, and
 * `made` ("1": an export from the editor, which follows the outputs folder)
 * Response: { url, storage, mediaId? }
 */
export async function POST(request: Request) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return Response.json({ error: "Invalid multipart form data" }, { status: 400 });
	}

	const file = form.get("file") as File | null;
	if (!file) {
		return Response.json({ error: "Missing 'file' field" }, { status: 400 });
	}

	const filename = (form.get("filename") as string) || file.name || "upload";
	const contentType = (form.get("content_type") as string) || file.type || "application/octet-stream";
	const purpose = String(form.get("purpose") || "");
	// Voice-clone samples: enforce audio MIME + 10 MB cap (client also checks).
	if (purpose === "clone-sample") {
		const maxBytes = 10 * 1024 * 1024;
		if (file.size > maxBytes) {
			return Response.json(
				{ error: `Clone sample too large (max ${maxBytes} bytes)` },
				{ status: 413 },
			);
		}
		if (contentType && !contentType.startsWith("audio/")) {
			return Response.json(
				{ error: "Clone samples must have an audio/* content type" },
				{ status: 400 },
			);
		}
	}
	const bytes = await file.arrayBuffer();

	try {
		const result = await uploadToSharedMyFiles({
			internalUserId: userId,
			filename,
			contentType,
			bytes,
			made: form.get("made") === "1",
			directFailed: typeof form.get("direct_failed") === "string" ? String(form.get("direct_failed")) : undefined,
		});

		return Response.json({
			url: result.url,
			storage: result.storage,
			mediaId: result.ghl?.mediaId || null,
			...(result.fallbackMessage ? { fallback_message: result.fallbackMessage } : {}),
		});
	} catch (err) {
		if (err instanceof StorageFullError) return err.toResponse();
		console.error("[upload-to-shared-ghl] Upload failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Upload failed" },
			{ status: 500 },
		);
	}
}
