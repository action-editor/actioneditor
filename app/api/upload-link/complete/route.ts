import type { AppRequest } from "@/src/web/http";
import { resolveLibraryTarget } from "@/lib/account/library";
import {
	isMultiPart,
	parseManifest,
	totalManifestBytes,
} from "@/lib/bulk-generate/source-parts";
import { othersFiles } from "@/lib/media/access";
import { identitySplitParts } from "@/lib/source/identity-write";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	normalizeSelectedFileSource,
	selectedFileCompositeKey,
} from "@/lib/pipeline/selected-files";
import { verifyUploadToken } from "@/lib/upload/auth";
import {
	getUploadLinkStatus,
	isLinkSession,
	notLinkSessionResponse,
	publicLinkStatus,
	releaseUploadPart,
} from "@/lib/upload/link-ledger";

/**
 * POST /api/upload-link/complete
 *
 * Called after the browser has put a file straight into storage. Records the
 * result where the link said it should land: the pipeline's selected sources
 * and/or a project's media library. This is also where a *failed* upload gives
 * its reservation back, so a dropped connection doesn't quietly eat the link's
 * budget.
 *
 * Body: { token, sessionId, ok, bytes, newFile, fileId?, url?, name?, contentType?, mediaType?, storage? }
 * `sessionId` must be the one the link was bound to by its first reserve.
 *
 * `storage: "account"` (the owner's My Files: HighLevel, else a folder of
 * their own) or `"own"` (the folder they chose for uploads in Settings): each
 * part was confirmed and put in the storage ledger by
 * /api/upload-link/part-target. It is recorded as a My Files source, `fileId`
 * being the id My Files lists. Included Storage (this install's Supabase) no
 * longer takes link uploads.
 */
export async function POST(request: AppRequest) {
	let body: {
		token?: string;
		sessionId?: string;
		ok?: boolean;
		bytes?: number;
		newFile?: boolean;
		fileId?: string;
		url?: string;
		name?: string;
		contentType?: string;
		mediaType?: "video" | "audio" | "image" | "document";
		parts?: unknown;
		totalDurationSec?: number;
		storage?: "account" | "own";
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const claims = verifyUploadToken(body.token);
	if (!claims) {
		return Response.json({ error: "invalid_upload_token" }, { status: 401 });
	}
	// Only the browser the link is bound to attaches files or takes refunds.
	// The token alone used to be enough, so a forwarded link could add any URL
	// to the pipeline and library from a browser the reserve step refused.
	if (!(await isLinkSession(claims, body.sessionId))) return notLinkSessionResponse();

	// Failed upload: refund and stop. Nothing landed, so nothing to attach.
	if (body.ok === false) {
		await releaseUploadPart(claims, {
			bytes: Number(body.bytes) || 0,
			newFile: body.newFile !== false,
		});
		const status = publicLinkStatus(await getUploadLinkStatus(claims));
		return Response.json({ ok: true, refunded: true, status });
	}

	const name = (body.name ?? "").trim();
	let url = (body.url ?? "").trim();
	if (!name) {
		return Response.json({ error: "name is required" }, { status: 400 });
	}

	// Only what the reserve could have handed out: the owner's My Files or
	// their own upload folder, each part recorded by part-target as it
	// landed. Anything else is a file the browser wants recorded in the
	// owner's library that never went through this link.
	if (body.storage !== "account" && body.storage !== "own") {
		return Response.json({ error: "storage must be account or own" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	const { data: landed } = url
		? await supabase
				.from("storage_objects")
				.select("url, ghl_media_id")
				.eq("user_id", claims.userId)
				.eq("kind", "upload-link")
				.eq("url", url)
				.limit(1)
				.maybeSingle()
		: { data: null };
	if (!landed) {
		return Response.json({ error: "That file did not arrive in the link owner's files" }, { status: 400 });
	}
	// A HighLevel file's id is the one its receipt recorded, not the browser's.
	// Where none was recorded, the browser's does not name somebody else's file.
	if (landed.ghl_media_id) body.fileId = String(landed.ghl_media_id);
	else if (body.fileId && (await othersFiles(supabase, claims.userId, [body.fileId])).has(body.fileId)) body.fileId = undefined;

	const attached: string[] = [];
	// Which source the file now lives in (My Files), for the manifest and pipeline rows.
	const sourceProvider = "SharedStorage";

	// ── Multi-part manifest ───────────────────────────────────────────────────
	// A file too large to store whole arrives as N overlapping parts. Without this
	// row the extra parts are unreachable and the source silently reads as just
	// part 1 — a two-hour recording truncated to its first twenty minutes.
	const manifest = parseManifest({
		parts: body.parts,
		totalDurationSec: body.totalDurationSec,
	});
	if (isMultiPart(manifest) && body.fileId) {
		const partsJson = {
			version: 1,
			totalDurationSec: manifest.totalDurationSec,
			totalBytes: totalManifestBytes(manifest.parts),
			parts: manifest.parts,
		};
		// The link's owner writes this manifest, and its parts are proven
		// against the row's claimant before they join (C7): a row another
		// account claimed keeps its own manifest, and an unclaimed row is
		// claimed for the owner. The file id is the browser's word.
		const { data: existing, error: claimError } = await supabase
			.from("external_media_transcripts")
			.select("created_by")
			.eq("provider", sourceProvider)
			.eq("provider_file_id", body.fileId)
			.maybeSingle();
		const claimedBy = (existing?.created_by as string | null | undefined) ?? null;
		const others = await othersFiles(supabase, claims.userId, manifest.parts.map((part) => part.fileId));
		if (claimError || (claimedBy && claimedBy !== claims.userId) || others.size > 0) {
			console.warn(
				`[upload-link/complete] a parts manifest was not saved: ${claimError ? `the file's row could not be read (${claimError.message})` : others.size > 0 ? "a part is another account's file" : "the file's row belongs to another account"}`,
			);
		} else {
			const { error } = await supabase.from("external_media_transcripts").upsert(
				{
					provider: sourceProvider,
					provider_file_id: body.fileId,
					filename: name,
					content_type: body.contentType || null,
					parts_json: partsJson,
					created_by: claims.userId,
				},
				{ onConflict: "provider,provider_file_id" },
			);
			if (!error) {
				attached.push("manifest");
				// The later parts join part 1's file at their starts (C7,
				// SOURCE_IDENTITY_WRITE). Never throws; the link's owner is the writer.
				await identitySplitParts(supabase, { provider: sourceProvider, fileId: body.fileId }, partsJson, {
					what: "upload link",
					userId: claims.userId,
				});
			}
		}
	}

	// ── Pipeline sources ──────────────────────────────────────────────────────
	// Same shape source_select_for_pipeline writes, so the file shows up selected
	// in the pipeline UI and is picked up by the next generate run.
	if (claims.pipelineId) {
		const { data: existing } = await supabase
			.from("pipeline_configs")
			.select("generation_settings, user_id")
			.eq("id", claims.pipelineId)
			.maybeSingle();
		if (existing && existing.user_id === claims.userId) {
			const gen =
				(existing.generation_settings as Record<string, unknown>) ?? {};
			const selectedFiles = {
				...((gen.selectedFiles as Record<string, unknown>) ?? {}),
			};
			const fileId = body.fileId || url;
			const n = normalizeSelectedFileSource(sourceProvider, sourceProvider, url);
			selectedFiles[selectedFileCompositeKey(n.sourceId, fileId)] = {
				fileId,
				sourceId: n.sourceId,
				provider: n.provider,
				name,
				url,
				contentType: body.contentType ?? null,
			};
			const { error } = await supabase
				.from("pipeline_configs")
				.update({
					generation_settings: { ...gen, selectedFiles },
					updated_at: new Date().toISOString(),
				})
				.eq("id", claims.pipelineId);
			if (!error) attached.push("pipeline");
		}
	}

	// ── Project media library ─────────────────────────────────────────────────
	// A link minted with a project asks for a library row too. It goes in the
	// uploader's own library, whatever project the link named.
	if (claims.projectId) {
		try {
			const target = await resolveLibraryTarget(
				supabase,
				claims.userId,
				claims.folderId,
			);
			const mediaType = body.mediaType ?? "video";
			const { error } = await supabase.from("library_items").insert({
				library_id: target.libraryId,
				user_id: claims.userId,
				// The table takes ghl, url (a folder of their own), supabase, box, share: "own" was refused.
				source: landed.ghl_media_id ? "ghl" : "url",
				source_id: body.fileId || null,
				name,
				media_type: mediaType,
				mime_type: body.contentType || null,
				file_size: Number(body.bytes) || null,
				url,
				folder_id: target.folderId,
			});
			if (!error) attached.push("project");
		} catch {
			// The file is safely in the library either way; the binding is a bonus.
		}
	}

	const status = publicLinkStatus(await getUploadLinkStatus(claims));
	return Response.json({ ok: true, attached, status });
}
