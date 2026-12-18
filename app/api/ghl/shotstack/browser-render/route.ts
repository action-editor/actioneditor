import type { AppRequest } from "@/src/web/http";
import { StorageFullError } from "@/lib/storage/usage";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { StorageQuotaError } from "@/lib/storage/quota";
import { describeFallback } from "@/lib/storage/destination";
import { performStorageUpload } from "@/lib/storage/upload";
import { getServiceSupabase } from "@/lib/supabase/service";
import { visibleTemplateOrFilter } from "@/lib/editor/template-routes";

/** Allow up to 100 MB uploads (browser-rendered videos can be large). */
export const maxDuration = 120; // seconds: this route's time budget

/** Map a MIME type to a file extension. Handles audio, video, and image. */
function mimeToExt(mime: string): string {
	const m = mime.toLowerCase();
	if (m.includes("webm")) return "webm";
	if (m.includes("wav")) return "wav";
	if (m.includes("audio/mp4") || m.includes("m4a")) return "m4a";
	if (m.includes("audio/mpeg") || m.includes("mp3")) return "mp3";
	if (m.includes("audio/ogg")) return "ogg";
	if (m.includes("image/png")) return "png";
	if (m.includes("image/jpeg") || m.includes("image/jpg")) return "jpg";
	if (m.includes("image/webp")) return "webp";
	return "mp4";
}

/**
 * POST /api/ghl/shotstack/browser-render
 *
 * Mirror of /api/editor/shotstack/browser-render for the GHL Custom Page surface.
 * The active `locationId`/`companyId` (from the GHL Custom Page context) are
 * passed through to the resolver so an upload initiated from inside GHL
 * defaults to that location's Media Library.
 */
export async function POST(request: AppRequest) {
	console.warn("[DEPRECATED] POST /api/ghl/shotstack/browser-render — use /api/ghl/shotstack/presigned-upload + /api/ghl/shotstack/confirm-upload instead (the file never passes through the app's server)");
	const supabase = getServiceSupabase();
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return Response.json({ error: "Invalid multipart form" }, { status: 400 });
	}
	const template_id = String(form.get("template_id") ?? "");
	const locationId = String(form.get("locationId") ?? "") || null;
	const companyId = String(form.get("companyId") ?? "") || null;
	const isPrivate = form.get("private") === "true" || form.get("private") === "on";
	const file = form.get("file");
	if (!template_id) {
		return Response.json({ error: "template_id is required" }, { status: 400 });
	}
	if (!(file instanceof Blob) || file.size === 0) {
		return Response.json({ error: "file is required" }, { status: 400 });
	}

	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;
	const { internalUserId } = auth;

	// Renders land in the caller's own library, whatever project id is sent.
	const project_id = await ensureAccountLibraryId(supabase, internalUserId);
	const owner_id = internalUserId;

	const orVis = await visibleTemplateOrFilter(internalUserId);
	const { data: templateRow, error: templateErr } = await supabase
		.from("shotstack_templates")
		.select("id, edit, user_id, is_builtin")
		.eq("id", template_id)
		.or(orVis)
		.maybeSingle();
	if (templateErr || !templateRow) {
		return Response.json({ error: "Template not found" }, { status: 404 });
	}

	// Derive extension and content type from the blob's MIME. The client may also
	// send an explicit `content_type` form field (e.g. audio exports send "audio/wav").
	const rawType = file.type && file.type !== "application/octet-stream" ? file.type : "";
	const clientType = String(form.get("content_type") ?? "").trim();
	const contentType = rawType || clientType || "video/mp4";
	const ext = mimeToExt(contentType);
	const fileBuffer = await file.arrayBuffer();

	const renderId = crypto.randomUUID();
	const timestamp = Date.now();
	const filename = `${timestamp}_${renderId}.${ext}`;

	let uploadResult;
	try {
		uploadResult = await performStorageUpload({
			ledgerKind: "render",
			// A finished export: the person's own output destination, when they set one.
			output: { id: renderId },
			resolve: {
				internalUserId,
				projectId: project_id,
				// Active GHL context from the Custom Page — resolver uses it first
				// when picking a location for GHL uploads.
				activeGhlContext: { locationId, companyId },
			},
			supabasePathPrefix: `${owner_id}/${project_id}/generations/${template_id}`,
			filename,
			contentType,
			bytes: fileBuffer,
			privateSupabase: isPrivate,
			// Enforced only if this lands in Supabase; HighLevel doesn't touch our cap.
			quota: {
				ownerId: owner_id,
				addBytes: fileBuffer.byteLength,
			},
		});
	} catch (err) {
		if (err instanceof StorageFullError) return err.toResponse();
		if (err instanceof StorageQuotaError) return err.toResponse();
		return Response.json({ error: err instanceof Error ? err.message : "Upload failed" }, { status: 500 });
	}

	const { error: insertErr } = await supabase.from("shotstack_renders").insert({
		user_id: owner_id,
		shotstack_render_id: renderId,
		request_json: {
			source: "browser",
			template_id,
			ghl_location_id: locationId,
			ghl_company_id: companyId,
			edit_snapshot: templateRow.edit ?? {},
		},
		status: "ready",
		output_url: uploadResult.fileUrl,
		// Zero is correct, not unfinished: the render ran in the user's browser, so
		// there is no vendor cost to attribute. See docs/mcp/local-ai-inventory.md.
		credits_used: 0,
		env: "browser",
		storage_type: uploadResult.storageType,
		storage_meta: uploadResult.storageMeta,
	});
	if (insertErr) {
		console.error("[ghl browser-render] shotstack_renders insert", insertErr);
		return Response.json({ error: insertErr.message }, { status: 500 });
	}

	return Response.json({
		ok: true,
		shotstack_render_id: renderId,
		file_url: uploadResult.fileUrl,
		storage_type: uploadResult.storageType,
		fallback_reason: uploadResult.fallbackReason ?? null,
		fallback_message: uploadResult.fallbackReason
			? `${describeFallback(uploadResult.fallbackReason, uploadResult.fallbackStores)}${uploadResult.fallbackDetail ? ` (${uploadResult.fallbackDetail})` : ""}`
			: (uploadResult.destinationMessage ?? null),
		project_id,
		template_id,
		owner_id,
		private: isPrivate,
	});
}
