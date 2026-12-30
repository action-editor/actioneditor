import type { AppRequest } from "@/src/web/http";
import { StorageFullError } from "@/lib/storage/usage";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { uploadForUser } from "@/lib/my-files/upload";
import { TEMPLATE_THUMBNAIL_KIND } from "@/lib/storage/object-ledger";
import { removeReplacedThumbnail } from "@/lib/template/thumbnail-cleanup";
import { getServiceSupabase } from "@/lib/supabase/service";

const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024; // 2 MB safety cap
const ALLOWED_CONTENT_TYPES = ["image/png", "image/webp", "image/jpeg"];

/**
 * PUT /api/editor/shotstack-templates/:id/thumbnail
 *
 * FormData: file (PNG/WebP/JPEG)
 *
 * Uploads the captured Fabric-canvas thumbnail for a user-owned template.
 * Built-ins reject with 409; the clone-on-save flow captures the thumbnail
 * on the resulting copy instead.
 *
 * Uploads to the shared GHL location.
 */
export async function PUT(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const { id } = await params;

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
	const contentType = file.type || "image/png";
	if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
		return Response.json({ error: "Unsupported thumbnail content type" }, { status: 400 });
	}
	if (file.size > MAX_THUMBNAIL_BYTES) {
		return Response.json({ error: "Thumbnail exceeds 2 MB limit" }, { status: 413 });
	}

	const supabase = getServiceSupabase();

	// Confirm the caller owns a non-builtin template
	const { data: existing } = await supabase
		.from("shotstack_templates")
		.select("id, is_builtin, thumbnail_url")
		.eq("id", id)
		.eq("user_id", auth.internalUserId)
		.maybeSingle();
	if (!existing) {
		return Response.json({ error: "Template not found" }, { status: 404 });
	}
	if (existing.is_builtin) {
		return Response.json({ error: "Built-in templates cannot have thumbnails" }, { status: 409 });
	}

	try {
		const bytes = await file.arrayBuffer();
		const ext = contentType === "image/webp" ? "webp" : contentType === "image/jpeg" ? "jpg" : "png";
		const filename = `thumb_${id}.${ext}`;

		const result = await uploadForUser({
			role: "account",
			internalUserId: auth.internalUserId,
			contentType,
			filename,
			bytes,
			ledgerKind: TEMPLATE_THUMBNAIL_KIND,
		});

		const thumbnailUpdatedAt = new Date().toISOString();
		const { error: updateError } = await supabase
			.from("shotstack_templates")
			.update({
				thumbnail_url: result.url,
				thumbnail_updated_at: thumbnailUpdatedAt,
				thumbnail_storage_type: result.storage,
			})
			.eq("id", id)
			.eq("user_id", auth.internalUserId);
		if (updateError) {
			return Response.json({ error: updateError.message }, { status: 500 });
		}

		// The file this one replaces: every save made a new one and left the last.
		await removeReplacedThumbnail({
			userId: auth.internalUserId,
			templateId: id,
			previousUrl: (existing as { thumbnail_url?: string | null }).thumbnail_url,
			newUrl: result.url,
		});

		return Response.json({
			ok: true,
			thumbnail_url: result.url,
			thumbnail_updated_at: thumbnailUpdatedAt,
			storage_type: result.storage,
		});
	} catch (err) {
		if (err instanceof StorageFullError) return err.toResponse();
		console.error("[thumbnail] Upload failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Upload failed" },
			{ status: 500 },
		);
	}
}
