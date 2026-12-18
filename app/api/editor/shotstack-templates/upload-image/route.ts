import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { uploadTemplateImage } from "@/lib/template/image-upload";

/**
 * POST /api/editor/shotstack-templates/upload-image
 *
 * FormData: file
 * Auth: the signed-in user (the ae_session cookie).
 *
 * Kept in the person's My Files (lib/template/image-upload.ts).
 * Returns { url, storage, notice? } on success.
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

	const bytes = await file.arrayBuffer();
	const filename = file instanceof File ? file.name : `upload-${Date.now()}.png`;
	return uploadTemplateImage({
		internalUserId: auth.internalUserId,
		contentType: file.type || "image/png",
		filename,
		bytes,
		where: "editor upload-image",
	});
}
