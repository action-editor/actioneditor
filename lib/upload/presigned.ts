import { ensureAccountLibraryId } from "@/lib/account/library";
import { confirmAccountUpload, MyFilesError, offerAccountUpload } from "@/lib/storage/account";
import { StorageQuotaError } from "@/lib/storage/quota";
import { StorageFullError } from "@/lib/storage/usage";
import { ledgerHeldByAnother, recordStorageObject, reportedKind } from "@/lib/storage/object-ledger";
import { confirmDestinationUpload, describeDestinationFallback, destinationUploadFor } from "@/lib/storage/output-destination";
import { confirmWorkflowUpload, offerWorkflowUpload, requireWorkflowSave, WorkflowSaveError, workflowSaveFolder } from "@/lib/storage/workflow-save";
import { getServiceSupabase } from "@/lib/supabase/service";
import { visibleTemplateOrFilter } from "@/lib/editor/template-routes";

/** Map a MIME type to a file extension. */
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

interface AuthResult {
	ok: true;
	internalUserId: string;
}

// ────────────────────────────────────────────────────────────────────────────
// PRESIGNED UPLOAD — Step 1: Get an upload destination
// ────────────────────────────────────────────────────────────────────────────
//
// Despite the name, this step resolves *where* to upload, not just a Supabase
// signed URL. HighLevel is preferred for everyone — the user's own subaccount
// when they connected one, otherwise the app-owned shared location — because it
// yields permanent media URLs and doesn't draw down a Supabase storage cap. Only
// when HighLevel is unavailable (or the user explicitly prefers our storage) do
// we mint a Supabase signed upload URL and enforce the storage quota.
//
// Responses are discriminated by `target`, and the client
// (`lib/editor/export-bridge.ts`) branches on it.

export interface PresignedInput {
	filename: string;
	content_type: string;
	size_bytes: number;
	template_id: string;
	/**
	 * Set by a client that understands `target: "destination"` and `copy_to`
	 * (lib/editor/export-bridge.ts), for a finished export. Other callers of
	 * these routes (working media, narration) always get account storage.
	 */
	output_destination?: boolean;
	/**
	 * Set by the client after an upload to the person's own destination failed
	 * (a bucket's CORS rules, a revoked key): answer with account storage.
	 */
	skip_output_destination?: boolean;
	/**
	 * Set by the client after its upload to the address this route answered
	 * (HighLevel's relay, another store's "put") failed: answer only with what
	 * may keep the file after that, a folder the person chose in their own
	 * storage (lib/storage/account `failedAlready`), never the same store again.
	 */
	failed_already?: boolean;
	project_id?: string | null;
	private?: boolean;
	/** GHL context (optional). */
	locationId?: string | null;
	companyId?: string | null;
	/**
	 * The save stamp of the HighLevel workflow job this file is made by, as the
	 * job's arguments hold it (lib/storage/workflow-save.ts). Present: the file
	 * goes to the stamp's place or the request is refused. Nothing else here
	 * applies then: no account store, no destination of the person's, no fallback.
	 */
	workflow_save?: unknown;
	/** With workflow_save: the bucket folder the file is for ("renders", "sources", else "files"). */
	workflow_folder?: string;
}

/** What a refused or failed workflow save answers: its own status and the cause, in the routes' error shape. */
function workflowSaveRefusal(err: unknown): Response {
	if (err instanceof WorkflowSaveError) return Response.json({ error: err.message, code: "workflow_save" }, { status: err.status });
	console.error("[workflow-save] failed:", err);
	return Response.json({ error: err instanceof Error ? err.message : "The workflow's file was not saved", code: "workflow_save" }, { status: 500 });
}

/** The label an export of the open editor is uploaded under when it names no saved template (services/mcp-export-ops.ts). */
export const EDITOR_EXPORT_LABEL = "editor-export";

/**
 * The person's own output destination, ahead of account storage
 * (lib/storage/output-destination.ts). Wraps a route's own answer:
 * - the provider file is the output: answers `target: "destination"` with an
 *   address the tab or box PUTs to, and `respond` is never called;
 * - keep a copy: the route's own answer, plus `copy_to` for a second upload;
 * - a destination that is set but unusable: the route's own answer, plus
 *   `destination_problem` to show.
 */
export async function withOutputDestination(
	body: PresignedInput,
	internalUserId: string,
	respond: () => Promise<Response>,
): Promise<Response> {
	// A HighLevel workflow's file goes where its stamp says, never to a destination of the person's.
	if (body.workflow_save !== undefined) return respond();
	if (!body.output_destination || body.skip_output_destination || !body.template_id) return respond();
	const supabase = getServiceSupabase();
	let offer: Awaited<ReturnType<typeof destinationUploadFor>>;
	const renderId = crypto.randomUUID();
	try {
		// An agent's export of the open editor names no saved template
		// (EDITOR_EXPORT_LABEL): it is still something the person made.
		let title: string | null = null;
		if (body.template_id !== EDITOR_EXPORT_LABEL) {
			const { data: template } = await supabase
				.from("shotstack_templates")
				.select("id, name")
				.eq("id", body.template_id)
				.or(await visibleTemplateOrFilter(internalUserId))
				.maybeSingle();
			// Not theirs: the route's own answer says so.
			if (!template) return respond();
			title = (template.name as string | null) ?? null;
		}
		offer = await destinationUploadFor(supabase, internalUserId, {
			title,
			id: renderId,
			ext: mimeToExt(body.content_type || "video/mp4"),
			contentType: body.content_type || "video/mp4",
		});
	} catch (err) {
		// A destination must never block an export.
		console.error("[output-destination] not offered:", err);
		return respond();
	}
	if (offer.primary) {
		return Response.json({
			ok: true,
			target: "destination",
			...offer.primary,
			render_id: renderId,
			content_type: body.content_type || "video/mp4",
			template_id: body.template_id,
		});
	}
	const res = await respond();
	if (!res.ok || (!offer.copy && !offer.problem)) return res;
	const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	if (!json) return Response.json({ error: "Upload destination could not be read" }, { status: 500 });
	return Response.json({
		...json,
		...(offer.copy ? { copy_to: offer.copy } : {}),
		...(offer.problem ? { destination_problem: describeDestinationFallback("your storage destination", offer.problem) } : {}),
	});
}

const TEMPLATE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A non-template upload label ("editor-export", "editor-voiceover", "export-source"): lowercase words and dashes only. */
export function isUploadLabel(id: string): boolean {
	return !TEMPLATE_UUID.test(id) && /^[a-z][a-z0-9-]{0,39}$/.test(id);
}

export async function handlePresignedUpload(
	body: PresignedInput,
	auth: AuthResult,
): Promise<Response> {
	const { internalUserId } = auth;
	const { filename, content_type, size_bytes, template_id } = body;
	const isPrivate = body.private === true;

	// A stamp that does not check out refuses the request before anything else is read.
	let workflowSave: ReturnType<typeof requireWorkflowSave> | null = null;
	if (body.workflow_save !== undefined) {
		try {
			workflowSave = requireWorkflowSave(body.workflow_save, internalUserId);
		} catch (err) {
			return workflowSaveRefusal(err);
		}
	}
	const supabase = getServiceSupabase();

	if (!filename || !template_id) {
		return Response.json(
			{ error: "filename and template_id are required" },
			{ status: 400 },
		);
	}

	// Resolve project
	// Files land in the caller's own library, whatever project id is sent.
	const project_id = await ensureAccountLibraryId(supabase, internalUserId);
	const owner_id = internalUserId;

	// Verify template access (owner, built-in, or tagged on a shared project).
	// Agent uploads with no saved template (an MCP export, a narration) send a
	// short label such as "editor-export"; it only names a folder under the
	// caller's own path, so there is no template to check.
	if (!isUploadLabel(template_id)) {
		const orVis = await visibleTemplateOrFilter(internalUserId);
		const { data: templateRow, error: templateErr } = await supabase
			.from("shotstack_templates")
			.select("id")
			.eq("id", template_id)
			.or(orVis)
			.maybeSingle();
		if (templateErr || !templateRow) {
			return Response.json({ error: "Template not found" }, { status: 404 });
		}
	}

	const ext = mimeToExt(content_type || "video/mp4");
	const renderId = crypto.randomUUID();

	// A HighLevel workflow's file: the stamp's place, or the failure. The account's stores are not asked.
	if (workflowSave) {
		try {
			const offer = await offerWorkflowUpload(internalUserId, workflowSave, {
				name: filename,
				contentType: content_type || "video/mp4",
				sizeBytes: typeof size_bytes === "number" ? size_bytes : 0,
				folder: workflowSaveFolder(body.workflow_folder),
			});
			return Response.json({
				ok: true,
				...offer,
				render_id: renderId,
				content_type: content_type || "video/mp4",
				project_id,
				owner_id,
				template_id,
				private: isPrivate,
			});
		} catch (err) {
			return workflowSaveRefusal(err);
		}
	}

	// The account's stores, in order (lib/storage/account): by default HighLevel
	// (a location of its own, else its folder in the shared one), then our
	// bucket. A store that fails to offer passes to the next; only our buckets
	// check the cap here, as they always have.
	try {
		const { offer } = await offerAccountUpload(
			{
				userId: internalUserId,
				activeGhlContext: { locationId: body.locationId ?? null, companyId: body.companyId ?? null },
				pathPrefix: `${owner_id}/${project_id}/generations/${template_id}`,
				private: isPrivate,
				quota: { ownerId: owner_id, addBytes: typeof size_bytes === "number" ? size_bytes : 0 },
				where: "presigned-upload",
			},
			{
				name: `${Date.now()}_${renderId}.${ext}`,
				contentType: content_type || "video/mp4",
				sizeBytes: typeof size_bytes === "number" ? size_bytes : 0,
				downloadName: filename || `render.${ext}`,
			},
			body.failed_already === true ? { failedAlready: true } : {},
		);
		return Response.json({
			ok: true,
			...offer,
			render_id: renderId,
			content_type: content_type || "video/mp4",
			project_id,
			owner_id,
			template_id,
			private: isPrivate,
		});
	} catch (err) {
		if (err instanceof StorageQuotaError || err instanceof StorageFullError) return err.toResponse();
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to create upload URL" },
			// "Not saved: choose a folder in Settings" keeps its own status (502, 415).
			{ status: err instanceof MyFilesError ? err.status : 500 },
		);
	}
}

// ────────────────────────────────────────────────────────────────────────────
// CONFIRM UPLOAD — Step 2: Register in DB + optional GHL import
// ────────────────────────────────────────────────────────────────────────────

export interface ConfirmInput {
	file_url: string;
	file_path: string;
	render_id: string;
	template_id: string;
	content_type?: string;
	size_bytes?: number;
	project_id?: string | null;
	private?: boolean;
	/** GHL context. */
	locationId?: string | null;
	companyId?: string | null;
	/** Extra snapshot data to store on the render row. */
	edit_snapshot?: Record<string, unknown> | null;
	/** Surface identifier (e.g. "browser", "editor"). */
	source?: string;
	/** When true, the client already uploaded directly to GHL — skip re-upload. */
	ghl_direct?: boolean;
	ghl_url?: string;
	ghl_media_id?: string;
	ghl_location_id?: string;
	ghl_company_id?: string;
	/** The file went to the person's own destination: the token the upload was offered with. */
	output_token?: string;
	/** A second copy went to the person's own destination (keep a copy). */
	copy_token?: string;
	/** The file went to an account store's `"put"` offer: its signed reference. */
	upload_ref?: string;
	/** As PresignedInput.workflow_save: the file must be in the stamp's place, shown by `upload_ref` or `ghl_receipt`. */
	workflow_save?: unknown;
	/** With workflow_save: the upload relay's signed receipt for a file sent to HighLevel. */
	ghl_receipt?: string;
	/** With workflow_save: what the file is, for the ledger ("render", "asset", "tts", "source"). Only a render gets a render row. */
	kind?: string;
	/** With workflow_save: the file's own name, for the ledger. */
	filename?: string;
}

/**
 * Confirm for a HighLevel workflow's file: it is recorded only when it is in the
 * stamp's place (lib/storage/workflow-save.ts), and no copy is made anywhere else.
 */
async function confirmWorkflowSave(body: ConfirmInput, auth: AuthResult): Promise<Response> {
	const { internalUserId } = auth;
	const { render_id, template_id, content_type } = body;
	let kept: Awaited<ReturnType<typeof confirmWorkflowUpload>>;
	try {
		const save = requireWorkflowSave(body.workflow_save, internalUserId);
		if (!template_id || !render_id) throw new WorkflowSaveError(400, "template_id and render_id are required");
		kept = await confirmWorkflowUpload(internalUserId, save, { upload_ref: body.upload_ref, ghl_receipt: body.ghl_receipt });
	} catch (err) {
		return workflowSaveRefusal(err);
	}
	const supabase = getServiceSupabase();
	const project_id = await ensureAccountLibraryId(supabase, internalUserId);
	const kind = typeof body.kind === "string" && /^[a-z][a-z0-9-]{0,29}$/.test(body.kind) ? reportedKind(body.kind) : "render";
	const sizeBytes = typeof body.size_bytes === "number" ? body.size_bytes : kept.sizeBytes;
	if (kind === "render") {
		const { error: insertErr } = await supabase.from("shotstack_renders").insert({
			user_id: internalUserId,
			shotstack_render_id: render_id,
			request_json: {
				source: body.source || "browser",
				template_id,
				...(typeof kept.meta.ghl_location_id === "string" ? { ghl_location_id: kept.meta.ghl_location_id } : {}),
				edit_snapshot: body.edit_snapshot ?? {},
			},
			status: "ready",
			output_url: kept.url,
			// Zero is correct, not unfinished: the render ran on the workflow's own machine (the
			// agency's or location's), so there is no vendor cost to attribute.
			credits_used: 0,
			env: "browser",
			storage_type: kept.storageType,
			storage_meta: kept.meta,
		});
		if (insertErr) {
			console.error("[confirm-upload] shotstack_renders insert", insertErr);
			return Response.json({ error: insertErr.message }, { status: 500 });
		}
	}
	// Awaited, as below: the host stops what is still running once the answer is sent.
	await recordStorageObject({
		...kept.ledger,
		userId: internalUserId,
		url: kept.url,
		filename: typeof body.filename === "string" ? body.filename.slice(0, 255) : null,
		contentType: content_type || null,
		sizeBytes,
		kind,
		projectId: project_id ?? null,
		templateId: template_id ?? null,
	});
	return Response.json({
		ok: true,
		shotstack_render_id: render_id,
		file_url: kept.url,
		// HighLevel's file id, or the bucket file's path.
		file_id: [kept.meta.ghl_media_id, kept.meta.key].find((v): v is string => typeof v === "string" && v !== "") ?? null,
		storage_type: kept.storageType,
		fallback_reason: null,
		fallback_message: null,
		project_id,
		template_id,
		owner_id: internalUserId,
		private: body.private ?? false,
	});
}

export async function handleConfirmUpload(
	body: ConfirmInput,
	auth: AuthResult,
): Promise<Response> {
	// A HighLevel workflow's file: its own confirm, and nothing below runs.
	if (body.workflow_save !== undefined) return confirmWorkflowSave(body, auth);

	const supabase = getServiceSupabase();
	const { internalUserId } = auth;
	const { file_url, file_path, render_id, template_id, content_type } = body;
	const locationId = body.locationId || null;
	const companyId = body.companyId || null;

	if ((!file_url && !body.output_token && !body.upload_ref) || !template_id || !render_id) {
		return Response.json(
			{ error: "file_url, template_id, and render_id are required" },
			{ status: 400 },
		);
	}

	// Re-verify project access
	// Files land in the caller's own library, whatever project id is sent.
	const project_id = await ensureAccountLibraryId(supabase, internalUserId);
	const owner_id = internalUserId;

	// Where the file went: an account store's address (upload_ref), the
	// person's own destination (output_token), or HighLevel straight from the
	// tab (ghl_direct). Nothing else is offered any more: this install's
	// Supabase takes no person's files,
	// so a bare file_url is a page from before then, and is not recorded on its word.
	if (!body.upload_ref && !body.output_token && !(body.ghl_direct && body.ghl_url)) {
		return Response.json(
			{ error: "This page is an older version. Reload it and export again.", code: "reload" },
			{ status: 409 },
		);
	}
	let storageType = "";
	let storageMeta: Record<string, unknown> = {};
	/** A fallback already worded by the store chain when it offered the upload. */
	let offerFallbackMessage: string | null = null;
	let finalFileUrl = file_url;

	let inOwnStorage = false;
	let storeLedger: Awaited<ReturnType<typeof confirmAccountUpload>> = null;
	if (body.upload_ref) {
		// The tab uploaded to an account store's own address: that store says
		// whether the file is there and what it left behind.
		storeLedger = await confirmAccountUpload(internalUserId, body.upload_ref);
		if (!storeLedger) {
			return Response.json(
				{ error: "The file was not found in account storage. Export again.", code: "upload_missing" },
				{ status: 409 },
			);
		}
		storageType = storeLedger.storageType;
		finalFileUrl = storeLedger.url;
		storageMeta = storeLedger.meta;
		offerFallbackMessage = storeLedger.fallbackMessage ?? null;
	} else if (body.output_token) {
		// The tab uploaded to the person's own destination: the provider file is
		// the output once we have seen it there ourselves.
		const confirmed = await confirmDestinationUpload(supabase, internalUserId, body.output_token);
		if (!confirmed) {
			return Response.json(
				{ error: "The file was not found in your storage destination. Export again.", code: "destination_missing" },
				{ status: 409 },
			);
		}
		inOwnStorage = true;
		storageType = confirmed.provider;
		finalFileUrl = confirmed.fileUrl;
		storageMeta = confirmed.meta;
	} else if (body.ghl_direct && body.ghl_url) {
		// Client already uploaded directly to GHL — just record the result.
		storageType = "ghl";
		finalFileUrl = body.ghl_url;
		storageMeta = {
			ghl_location_id: body.ghl_location_id || locationId,
			ghl_company_id: body.ghl_company_id || companyId,
			ghl_media_id: body.ghl_media_id || "",
			ghl_direct_upload: true,
		};
	}

	// Keep a copy: account storage holds the output, and the destination's copy
	// is noted on the row when it is really there. A missing copy is said, not fatal.
	let copyMessage: string | null = null;
	if (body.copy_token && !inOwnStorage) {
		const copy = await confirmDestinationUpload(supabase, internalUserId, body.copy_token).catch(() => null);
		if (copy) storageMeta = { ...storageMeta, copy: copy.meta, copy_url: copy.fileUrl };
		else copyMessage = "The copy for your storage destination did not arrive; the export itself is saved.";
	}

	// Insert render row
	const { error: insertErr } = await supabase.from("shotstack_renders").insert({
		user_id: owner_id,
		shotstack_render_id: render_id,
		request_json: {
			source: body.source || "browser",
			template_id,
			...(locationId ? { ghl_location_id: locationId } : {}),
			...(companyId ? { ghl_company_id: companyId } : {}),
			edit_snapshot: body.edit_snapshot ?? {},
		},
		status: "ready",
		output_url: finalFileUrl,
		// Zero is correct, not unfinished: the render ran in the user's browser, so
		// there is no vendor cost to attribute. See docs/mcp/local-ai-inventory.md.
		credits_used: 0,
		env: "browser",
		storage_type: storageType,
		storage_meta: storageMeta,
	});
	// The render row keeps the URL; the ledger keeps what a delete needs. Both,
	// because a render can be superseded while its bytes live on. A file in the
	// person's own storage is not ours to count or clean up.
	// Awaited: this is the last work before the answer, and the host stops what
	// is still running once the answer is sent (lib/util/wait-until.ts), so an
	// un-awaited write here was never made and the export went uncounted.
	if (storeLedger) await recordStorageObject({
		...storeLedger.ledger,
		userId: owner_id,
		url: finalFileUrl,
		contentType: content_type || null,
		sizeBytes: typeof body.size_bytes === "number" ? body.size_bytes : null,
		kind: "render",
		projectId: project_id ?? null,
		templateId: template_id ?? null,
	});
	// The address and the file id are the tab's word: another account's upload stays as recorded.
	else if (storageType === "ghl" && !(await ledgerHeldByAnother(owner_id, finalFileUrl, (storageMeta.ghl_media_id as string) || null))) await recordStorageObject({
		userId: owner_id,
		provider: storageType,
		url: finalFileUrl,
		ghlMediaId: (storageMeta.ghl_media_id as string) || null,
		ghlLocationId: (storageMeta.ghl_location_id as string) || null,
		contentType: content_type || null,
		sizeBytes: typeof body.size_bytes === "number" ? body.size_bytes : null,
		kind: "render",
		projectId: project_id ?? null,
		templateId: template_id ?? null,
	});

	if (insertErr) {
		console.error("[confirm-upload] shotstack_renders insert", insertErr);
		return Response.json({ error: insertErr.message }, { status: 500 });
	}

	return Response.json({
		ok: true,
		shotstack_render_id: render_id,
		file_url: finalFileUrl,
		storage_type: storageType,
		fallback_reason: null,
		fallback_message: [offerFallbackMessage, copyMessage].filter(Boolean).join(" ") || null,
		project_id,
		template_id,
		owner_id,
		private: body.private ?? false,
	});
}
