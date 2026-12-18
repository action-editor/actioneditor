import type { AppRequest } from "@/src/web/http";
import { StorageFullError } from "@/lib/storage/usage";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { uploadForUser } from "@/lib/my-files/upload";

/**
 * POST /api/editor/shotstack-templates/upload-video
 *
 * FormData: file (processed video clip)
 * Auth: the signed-in user (the ae_session cookie).
 *
 * Uploads to the shared GHL location.
 * Returns { url } on success.
 */
export async function POST(request: AppRequest) {
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return Response.json({ error: "Invalid multipart form" }, { status: 400 });
	}
	const file = form.get("file");
	if (!(file instanceof Blob) || file.size === 0) {
		return Response.json({ error: "file is required" }, { status: 400 });
	}

	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;

	try {
		const bytes = await file.arrayBuffer();
		const filename = file instanceof File ? file.name : `processed-clip-${Date.now()}.mp4`;
		const result = await uploadForUser({
			role: "input",
			internalUserId: auth.internalUserId,
			contentType: file.type || "video/mp4",
			filename,
			bytes,
		});
		return Response.json({ url: result.url, storage: result.storage });
	} catch (err) {
		if (err instanceof StorageFullError) return err.toResponse();
		console.error("[upload-video] Upload failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Upload failed" },
			{ status: 500 },
		);
	}
}
