import type { AppRequest } from "@/src/web/http";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { uploadTemplateImage } from "@/lib/template/image-upload";

/**
 * POST /api/ghl/shotstack-templates/upload-image
 *
 * FormData: file, locationId?, companyId?
 * Auth via ae_session cookie; GHL linkage re-verified when
 * locationId or companyId is provided.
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
	const locationId = String(form.get("locationId") ?? "") || null;
	const companyId = String(form.get("companyId") ?? "") || null;
	const file = form.get("file");
	if (!(file instanceof Blob) || file.size === 0) {
		return Response.json({ error: "file is required" }, { status: 400 });
	}

	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;

	const bytes = await file.arrayBuffer();
	const filename = file instanceof File ? file.name : `upload-${Date.now()}.png`;
	return uploadTemplateImage({
		internalUserId: auth.internalUserId,
		contentType: file.type || "image/png",
		filename,
		bytes,
		where: "ghl upload-image",
	});
}
