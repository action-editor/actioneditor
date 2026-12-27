/**
 * Where a HighLevel workflow's files are kept: the one place its signed save stamp
 * names (lib/fleet/workflow-stamp.ts), or nowhere.
 *
 * A workflow step runs as a person, but the agency or the location that installed the
 * app pays for it, storage included. So a job that carries a save stamp does not go
 * through the account's stores (lib/storage/account): not this site's shared HighLevel
 * location, not another location of the person's, not a folder they chose in Settings.
 * Its files go to:
 *
 * - `highlevel`: the media library of the location the workflow belongs to, written
 *   with that location's own token (integrations/highlevel, `workflow: true`). This
 *   site's own shared location is refused there, unless the operator turned workflows
 *   on for it (GHL_WORKFLOWS_ON_SHARED_LOCATION=1): then they chose to host those
 *   files, which go in the account's folder there and count as its other files do.
 * - `huggingface`: the `action-editor-workflows` bucket of the Hugging Face account the
 *   agency or the location connected (integrations/highlevel-workflows/save.ts).
 *
 * There is no fallback. A token that ran out, HighLevel answering 429, a bucket that
 * refuses the write: the upload fails with that reason, and the job with it, so the
 * workflow step takes Failed.
 *
 * Neither place counts against the account's storage cap: a HighLevel row's `counted`
 * is true only for the shared location (the storage_objects trigger), and a bucket's
 * row says `counted: false`.
 *
 * Server only. The page's half is lib/storage/workflow-save-upload.ts.
 */

import { type GhlUploadReceipt, readGhlUploadReceipt, resolveGhlUploadHandoff, uploadToGhlMediaLibrary } from "@/integrations/highlevel";
import { WORKFLOW_MACHINE_REFUSAL, workflowMachineOfRequest } from "@/lib/auth/workflow-machine-session";
import { verifyWorkflowSave, type WorkflowSave } from "@/lib/fleet/workflow-stamp";
import { isSharedGhlLocation } from "@/lib/ghl/shared-location";
import { signState, verifyState } from "@/lib/ghl/sso";
import type { AccountStored } from "@/lib/storage/account/types";
import { appOrigin, outputFileUrl, outputToken, workflowConnectionId, workflowConnectionScope } from "@/lib/storage/output-destination";
import type { DirectUploadForm, StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { ledgerLocationsByUrl, recordStorageObject } from "@/lib/storage/object-ledger";
import { getServiceSupabase } from "@/lib/supabase/service";

/** The ledger's store id for a file in a scope's own Hugging Face bucket. */
export const WORKFLOW_STORE_ID = "workflow";

/** A save that was refused or failed: `status` is the answer's, the message names the cause. */
export class WorkflowSaveError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "WorkflowSaveError";
	}
}

/** What an upload request sends when its job carries a save stamp: the stamp as the job's arguments hold it. */
export const WORKFLOW_SAVE_FIELD = "workflow_save";

/**
 * The stamp a request carries, checked for this account. Throws (403) when it does not
 * verify: a stamped request is never served as an ordinary one.
 */
export function requireWorkflowSave(raw: unknown, userId: string): WorkflowSave {
	const save = verifyWorkflowSave(raw, userId);
	if (!save) {
		throw new WorkflowSaveError(
			403,
			"This workflow step's save stamp could not be checked (it is older than a day, or was not made for this account), so its file was not saved. Run the workflow step again.",
		);
	}
	return save;
}

/**
 * The backstop for an upload route that takes a stamp: a request with none, from the page of
 * a HighLevel workflow machine, is refused (403). Such a machine runs only workflow jobs, so
 * a file it saves without its step's stamp was made by a page loaded before stamps existed,
 * or by a path that does not carry one; served as an ordinary upload it would land in this
 * site's shared location or storage. Null for every other request: one that carries a stamp
 * (the route checks it with {@link requireWorkflowSave}), and any other session
 * (lib/auth/workflow-machine-session.ts, which also closes the routes that take no stamp).
 */
export function refuseUnstampedWorkflowUpload(request: { headers: { get(name: string): string | null } }, stamp: unknown, now: number = Date.now()): Response | null {
	if (stamp !== undefined) return null;
	return workflowMachineOfRequest(request, now) ? Response.json(WORKFLOW_MACHINE_REFUSAL, { status: 403 }) : null;
}

/** The folder of the scope's bucket a file goes in. HighLevel has no such folders: a location's library is its own. */
export type WorkflowSaveFolder = "renders" | "files" | "sources";

export function workflowSaveFolder(raw: unknown): WorkflowSaveFolder {
	return raw === "renders" || raw === "sources" ? raw : "files";
}

export type WorkflowUploadOffer =
	| {
			target: "ghl";
			/** This site's relay with a signed ticket: never HighLevel's address, never a token. */
			upload_url: string;
			location_id: string;
			company_id: string | null;
			folder_id: string | null;
			store: "highlevel";
	  }
	| {
			target: "put";
			upload_url: string;
			upload_method: "PUT" | "POST";
			upload_headers: Record<string, string>;
			upload_form?: DirectUploadForm;
			file_url: string;
			store: typeof WORKFLOW_STORE_ID;
			upload_ref: string;
	  };

type Bucket = { writer: StorageWriter; creds: WriterCredentials; location: StorageLocation; label: string };

export interface WorkflowSaveDeps {
	handoff?: typeof resolveGhlUploadHandoff;
	uploadToHighLevel?: typeof uploadToGhlMediaLibrary;
	readReceipt?: (raw: string) => GhlUploadReceipt | null;
	/** The scope's bucket, ready to write (integrations/highlevel-workflows/save.ts). */
	bucket?: (save: WorkflowSave) => Promise<Bucket>;
	now?: () => number;
}

async function bucketOf(save: WorkflowSave, deps: WorkflowSaveDeps): Promise<Bucket> {
	if (deps.bucket) return deps.bucket(save);
	// Loaded on the call: the integration's index reaches the whole tool list.
	const { workflowSaveBucket } = await import("@/integrations/highlevel-workflows");
	return workflowSaveBucket(getServiceSupabase(), save);
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The failure a caller answers with: the target named, the cause kept, nothing else tried. */
function notSaved(save: WorkflowSave, err: unknown): WorkflowSaveError {
	if (err instanceof WorkflowSaveError) return err;
	const where = save.target === "highlevel" ? `the HighLevel media library of location ${save.location}` : "the workflow's Hugging Face bucket";
	return new WorkflowSaveError(502, `Not saved to ${where} (${reasonOf(err)}). A workflow's files are kept only there, so the step failed.`);
}

/** A name safe as the last part of a path, and unlike any other upload's. */
function uniqueName(name: string, now: number): string {
	const clean =
		name
			.normalize("NFKD")
			.replace(/[^\w.\- ]/g, "")
			.trim()
			.replace(/\s+/g, "-")
			.replace(/^\.+/, "")
			.slice(-120) || "file";
	return `${now}-${crypto.randomUUID().slice(0, 8)}-${clean}`;
}

function bucketFileUrl(userId: string, save: WorkflowSave, ref: StorageObjectRef): string {
	return outputFileUrl(outputToken(userId, workflowConnectionId(save.scope, save.id), "huggingface", ref));
}

function inBucket(userId: string, save: WorkflowSave, ref: StorageObjectRef): AccountStored {
	return {
		url: bucketFileUrl(userId, save, ref),
		storageType: "huggingface",
		meta: { provider: "huggingface", workflow_scope: save.scope, workflow_scope_id: save.id, ghl_location_id: save.location, ...ref },
		// The scope's bucket, not ours: never counted, never deleted by us. `provider` is the store's id (storage_objects_provider_check).
		ledger: {
			provider: WORKFLOW_STORE_ID,
			store: WORKFLOW_STORE_ID,
			ref: { ...ref, provider: "huggingface", scope: save.scope, id: save.id, location: save.location },
			counted: false,
		},
	};
}

function inLocation(save: WorkflowSave, url: string, mediaId: string): AccountStored {
	return {
		url,
		storageType: "ghl",
		// Shared only when the operator lets workflows run on this site's own location (integrations/highlevel, workflowUploadPlace).
		meta: { ghl_location_id: save.location, ghl_company_id: null, ghl_media_id: mediaId, ghl_shared: isSharedGhlLocation(save.location), workflow_save: true },
		// The location's own library: the ledger's trigger counts a HighLevel row only in the shared location.
		ledger: { provider: "ghl", ghlMediaId: mediaId, ghlLocationId: save.location },
	};
}

interface UploadRef {
	k: "wf-save";
	u: string;
	s: "company" | "location";
	i: string;
	l: string;
	r: StorageObjectRef;
}

/**
 * Where a page sends one file itself. HighLevel: this site's relay, with a ticket for
 * the workflow's location (the location's token stays on the server). Hugging Face: a
 * ticket for one path of the scope's bucket, and the page sends the bytes to Hugging
 * Face. Throws {@link WorkflowSaveError}; never answers another place.
 */
export async function offerWorkflowUpload(
	userId: string,
	save: WorkflowSave,
	file: { name: string; contentType: string; sizeBytes: number; folder: WorkflowSaveFolder },
	deps: WorkflowSaveDeps = {},
): Promise<WorkflowUploadOffer> {
	try {
		if (save.target === "highlevel") {
			const handoff = await (deps.handoff ?? resolveGhlUploadHandoff)({
				internalUserId: userId,
				locationId: save.location,
				companyId: null,
				sizeBytes: file.sizeBytes > 0 ? file.sizeBytes : null,
				workflow: true,
			});
			return {
				target: "ghl",
				upload_url: handoff.upload_url,
				location_id: handoff.location_id,
				company_id: handoff.company_id,
				folder_id: handoff.folder_id,
				store: "highlevel",
			};
		}
		const { writer, creds, location } = await bucketOf(save, deps);
		const up = await writer.directUpload(
			creds,
			{ ...location, prefix: `${location.prefix ?? ""}${file.folder}/` },
			{ name: uniqueName(file.name, (deps.now ?? Date.now)()), contentType: file.contentType || "application/octet-stream", origin: appOrigin() },
		);
		return {
			target: "put",
			upload_url: up.url,
			upload_method: up.method,
			upload_headers: up.headers,
			...(up.form ? { upload_form: up.form } : {}),
			file_url: bucketFileUrl(userId, save, up.ref),
			store: WORKFLOW_STORE_ID,
			upload_ref: signState({ k: "wf-save", u: userId, s: save.scope, i: save.id, l: save.location, r: up.ref } satisfies UploadRef),
		};
	} catch (err) {
		throw notSaved(save, err);
	}
}

/**
 * After the page's upload: what it left behind, checked against the stamp. HighLevel:
 * the relay's signed receipt, which must be this account's and for the stamp's
 * location (a browser's word for the file's address is not taken). Hugging Face: the
 * offer's signed reference, and the object seen in the bucket. Throws
 * {@link WorkflowSaveError} when the file is not where the stamp says.
 */
export async function confirmWorkflowUpload(
	userId: string,
	save: WorkflowSave,
	sent: { upload_ref?: unknown; ghl_receipt?: unknown },
	deps: WorkflowSaveDeps = {},
): Promise<AccountStored & { sizeBytes: number | null }> {
	if (save.target === "highlevel") {
		const receipt = typeof sent.ghl_receipt === "string" ? (deps.readReceipt ?? readGhlUploadReceipt)(sent.ghl_receipt) : null;
		if (!receipt || receipt.userId !== userId || receipt.locationId !== save.location) {
			throw new WorkflowSaveError(409, `The file was not found in the HighLevel media library of location ${save.location}. A workflow's files are kept only there, so the step failed.`);
		}
		return { ...inLocation(save, receipt.url, receipt.mediaId), sizeBytes: receipt.sizeBytes || null };
	}
	const v = typeof sent.upload_ref === "string" ? verifyState<Partial<UploadRef>>(sent.upload_ref) : null;
	if (v?.k !== "wf-save" || v.u !== userId || v.s !== save.scope || v.i !== save.id || v.l !== save.location || !v.r) {
		throw new WorkflowSaveError(409, "The file was not found in the workflow's Hugging Face bucket. A workflow's files are kept only there, so the step failed.");
	}
	try {
		const { writer, creds } = await bucketOf(save, deps);
		const at = await writer.stat(creds, v.r);
		if (!at) throw new WorkflowSaveError(409, "The upload did not arrive in the workflow's Hugging Face bucket, so the step failed.");
		return { ...inBucket(userId, save, at.ref ?? v.r), sizeBytes: at.size };
	} catch (err) {
		throw notSaved(save, err);
	}
}

/**
 * Bytes the server already holds, written to the stamp's place. Hugging Face takes at
 * most 16 MB this way (integrations/huggingface/hub-send.ts); a larger file fails and
 * says so. Throws {@link WorkflowSaveError}.
 */
export async function storeWorkflowFile(
	userId: string,
	save: WorkflowSave,
	file: { name: string; contentType: string; bytes: ArrayBuffer; folder: WorkflowSaveFolder },
	deps: WorkflowSaveDeps = {},
): Promise<AccountStored> {
	try {
		const name = uniqueName(file.name, (deps.now ?? Date.now)());
		if (save.target === "highlevel") {
			const out = await (deps.uploadToHighLevel ?? uploadToGhlMediaLibrary)({
				internalUserId: userId,
				locationId: save.location,
				filename: name,
				contentType: file.contentType,
				bytes: file.bytes,
				workflow: true,
			});
			return inLocation(save, out.url, out.mediaId);
		}
		const { writer, creds, location } = await bucketOf(save, deps);
		const ref = await writer.upload(
			creds,
			{ ...location, prefix: `${location.prefix ?? ""}${file.folder}/` },
			{ name, contentType: file.contentType || "application/octet-stream", bytes: file.bytes },
		);
		return inBucket(userId, save, ref);
	} catch (err) {
		throw notSaved(save, err);
	}
}

/** {@link storeWorkflowFile}, and the file noted in the ledger (uncounted) as any stored file is. */
export async function saveWorkflowFile(
	userId: string,
	save: WorkflowSave,
	file: { name: string; contentType: string; bytes: ArrayBuffer; folder: WorkflowSaveFolder; kind: string },
	deps: WorkflowSaveDeps = {},
): Promise<AccountStored> {
	const stored = await storeWorkflowFile(userId, save, file, deps);
	await recordStorageObject({
		...stored.ledger,
		userId,
		url: stored.url,
		filename: file.name,
		contentType: file.contentType || null,
		sizeBytes: file.bytes.byteLength,
		kind: file.kind,
	});
	return stored;
}

/**
 * Whether a file's address is in the stamp's place, for a caller handed an address by a
 * page (a source the person's tab pulled): a HighLevel file the ledger has in the
 * stamp's location, or an output address of ours signed for this account and the
 * stamp's scope.
 */
export async function workflowSaveHolds(
	userId: string,
	save: WorkflowSave,
	url: string,
	/** The HighLevel location the ledger has the file in (tests). */
	locationOf: (url: string) => Promise<string | null> = async (u) => (await ledgerLocationsByUrl([u])).get(u) ?? null,
): Promise<boolean> {
	if (save.target === "highlevel") return (await locationOf(url)) === save.location;
	const prefix = `${appOrigin()}/api/storage/output/`;
	if (!url.startsWith(prefix)) return false;
	const t = verifyState<{ o?: number; u?: string; c?: string }>(decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0]));
	const scope = t?.o === 1 && t.u === userId && typeof t.c === "string" ? workflowConnectionScope(t.c) : null;
	return !!scope && scope.scope === save.scope && scope.id === save.id;
}
