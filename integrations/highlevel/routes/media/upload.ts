import { WORKFLOW_MACHINE_REFUSAL, workflowMachineOfRequest } from "@/lib/auth/workflow-machine-session";
import { GhlUploadRefusedError, streamToGhlMediaLibrary } from "../../media-upload";
import { isOwnSharedFolder } from "../../my-files";
import { sharedGhlLocationId } from "../../shared-storage";
import { GHL_UPLOAD_MAX_BYTES, readGhlUploadTicket, signGhlUploadReceipt, UploadSizeMismatchError } from "../../upload-relay";

/**
 * POST /api/ghl/media/upload?ticket=…&name=…&filename=…&size=…[&parent_id=…]
 *
 * The body is the file's bytes, nothing else. They are streamed on to
 * HighLevel's medias API with the location's token, which this route looks up
 * and never answers (../../upload-relay.ts says why, and how nothing is held
 * in memory).
 *
 * `ticket` is the credential: an upload route signed it for one account, one
 * location and folder, and the size it was asked about
 * (`/api/editor/shared-ghl-upload-target`, the export routes'
 * `target: "ghl"`, `/api/ghl/media/upload-target`). It is all a caller needs,
 * so the recorder's cookie-less window uploads the same way, and it grants
 * only this: a file into that account's folder, for an hour.
 *
 * `parent_id` names another folder of the same location. In the shared
 * location it must be inside the ticket's account's own folder, checked here:
 * the token would put a file anywhere, a browser's word must not.
 *
 * Response: { url, fileId, name, location_id, receipt? }; the caller reports it to the
 * ledger as it did when it uploaded to HighLevel itself. `receipt` signs what
 * was stored (../../upload-relay.ts), for a caller with no session of the
 * account to have it recorded (an upload link's page).
 * Errors: 401 (ticket), 403 (folder), 411/413/400 (size), HighLevel's own
 * status when it refuses the file, 502 when it cannot be reached.
 */
export async function POST(request: Request): Promise<Response> {
	return relayUpload(request);
}

export interface RelayUploadDeps {
	stream?: typeof streamToGhlMediaLibrary;
	isOwnSharedFolder?: typeof isOwnSharedFolder;
	sharedLocationId?: () => string | null;
	now?: () => number;
}

export async function relayUpload(request: Request, deps: RelayUploadDeps = {}): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const ticket = readGhlUploadTicket(params.get("ticket"), (deps.now ?? Date.now)());
	if (!ticket) {
		return Response.json({ error: "This upload address has expired. Try the upload again." }, { status: 401 });
	}
	// A HighLevel workflow machine's page uploads only with a ticket made for its step's save stamp
	// (lib/storage/workflow-save.ts): any other ticket it holds is for a place a workflow's file never goes.
	if (!ticket.workflow && workflowMachineOfRequest(request, (deps.now ?? Date.now)())) {
		return Response.json(WORKFLOW_MACHINE_REFUSAL, { status: 403 });
	}

	// A tab loaded before this route existed posts HighLevel's own form here,
	// with a token it no longer gets. Stored as it is, the form would be the file.
	const contentType = (request.headers.get("content-type") || "application/octet-stream").trim();
	if (/^multipart\//i.test(contentType)) {
		return Response.json({ error: "Send the file's bytes as the body. Reload the page and try again." }, { status: 400 });
	}
	if (!request.body) return Response.json({ error: "The request has no file" }, { status: 400 });

	const size = declaredSize(request.headers.get("content-length"), params.get("size"));
	if (size === "mismatch") {
		return Response.json({ error: "size does not match the request's length" }, { status: 400 });
	}
	if (size === null) return Response.json({ error: "The file's size is required" }, { status: 411 });
	if (size > GHL_UPLOAD_MAX_BYTES || (ticket.maxBytes !== null && size > ticket.maxBytes)) {
		return Response.json({ error: "The file is larger than this upload allows" }, { status: 413 });
	}

	const filename = cleanName(params.get("filename")) || cleanName(params.get("name")) || "file";
	const name = cleanName(params.get("name")) || filename;

	let parentId = ticket.folderId;
	const asked = (params.get("parent_id") ?? "").trim();
	if (asked && asked !== ticket.folderId) {
		const shared = ticket.locationId === (deps.sharedLocationId ?? sharedGhlLocationId)();
		try {
			if (shared && !(await (deps.isOwnSharedFolder ?? isOwnSharedFolder)(ticket.userId, asked))) {
				return Response.json({ error: "That folder is not in your files" }, { status: 403 });
			}
		} catch (err) {
			console.error("[ghl-media-upload] folder check failed:", err);
			return Response.json({ error: "Could not check that folder" }, { status: 502 });
		}
		parentId = asked;
	}

	try {
		const stored = await (deps.stream ?? streamToGhlMediaLibrary)({
			internalUserId: ticket.userId,
			locationId: ticket.locationId,
			name,
			filename,
			contentType,
			body: request.body,
			sizeBytes: size,
			parentId,
			signal: request.signal,
			...(ticket.workflow ? { workflow: true } : {}),
		});
		return Response.json({
			url: stored.url,
			fileId: stored.mediaId,
			name: stored.name,
			location_id: stored.locationId,
			...(stored.url && stored.mediaId
				? {
						receipt: signGhlUploadReceipt({
							userId: ticket.userId,
							locationId: stored.locationId,
							mediaId: stored.mediaId,
							url: stored.url,
							name: stored.name ?? name,
							sizeBytes: size,
						}),
					}
				: {}),
		});
	} catch (err) {
		if (err instanceof GhlUploadRefusedError) {
			console.warn("[ghl-media-upload] HighLevel refused the file:", err.message);
			// HighLevel's own 401 means our token, not the caller's ticket.
			const status = err.status === 401 || err.status === 403 ? 502 : err.status;
			return Response.json({ error: err.message }, { status: status >= 400 && status <= 599 ? status : 502 });
		}
		if (err instanceof UploadSizeMismatchError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		console.error("[ghl-media-upload] Failed:", err);
		// A size that was wrong surfaces as the request's own failure, with the mismatch as its cause.
		const cause = (err as { cause?: unknown } | null)?.cause;
		if (cause instanceof UploadSizeMismatchError) return Response.json({ error: cause.message }, { status: 400 });
		return Response.json({ error: err instanceof Error ? err.message : "Upload failed" }, { status: 502 });
	}
}

/** The body's size: the request's own length, else what the caller said; both must agree. */
function declaredSize(header: string | null, query: string | null): number | "mismatch" | null {
	const read = (raw: string | null): number | null => {
		if (raw === null || !/^\d+$/.test(raw.trim())) return null;
		const n = Number(raw);
		return Number.isSafeInteger(n) && n > 0 ? n : null;
	};
	const fromHeader = read(header);
	const fromQuery = read(query);
	if (fromHeader !== null && fromQuery !== null && fromHeader !== fromQuery) return "mismatch";
	return fromHeader ?? fromQuery;
}

/** A file name as one line, without a path. */
function cleanName(raw: string | null): string {
	return (raw ?? "")
		.replace(/[\r\n\0]/g, "")
		.replace(/[\\/]/g, "_")
		.trim()
		.slice(0, 255);
}
