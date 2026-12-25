/**
 * A page's upload of a file made by a HighLevel workflow's job: to the place the
 * job's save stamp names, or not at all (lib/storage/workflow-save.ts).
 *
 * Every upload path a job's handler can take asks `currentWorkflowSave()`
 * (./workflow-save-context.ts) first and comes here when a stamp is carried:
 * lib/editor/export-bridge.ts (a render, an image, audio), lib/storage/app-upload.ts
 * and packages/actioneditor-editor/services/pipeline-source-upload.ts (a source the
 * tab pulled). So none of their fallbacks run for such a file. One request asks where
 * the file goes, the page sends it there itself (HighLevel through this site's relay,
 * since a location's token stays on the server; Hugging Face directly), and one
 * request confirms it. Any step that fails throws with the server's reason, and the
 * job fails with it.
 *
 * Browser-safe.
 */

import { apiAuthHeaders } from "@/lib/auth/api-headers";
import { type DirectUploadAddress, sendDirectUpload, sendHighLevelUpload } from "@/lib/storage/direct-upload";

const TARGET_URL = "/api/editor/shotstack/presigned-upload";
const CONFIRM_URL = "/api/editor/shotstack/confirm-upload";

/** The label a stamped upload is filed under when it names no template (lib/upload/presigned.ts, isUploadLabel). */
const DEFAULT_LABEL = "workflow-file";

export interface WorkflowSaveUpload {
	/** The address to keep: HighLevel's own, or this site's signed address of the bucket file. */
	url: string;
	/** HighLevel's file id, or the bucket file's path. */
	fileId: string | null;
	storageType: string;
}

type Target =
	| { target: "ghl"; upload_url: string; render_id: string }
	| ({ target: "put"; upload_ref: string; render_id: string } & DirectUploadAddress);

async function post(url: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const res = await fetch(url, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
		body: JSON.stringify(body),
		signal,
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof json.error === "string" && json.error ? json.error : `The workflow's file was not saved (${res.status}).`);
	return json;
}

export async function uploadForWorkflowSave(
	stamp: unknown,
	file: {
		blob: Blob;
		filename: string;
		contentType?: string;
		/** A saved template's id, or a label such as "editor-export". */
		templateId?: string;
		/** "render" records a render row; anything else only the file ("asset", "tts", "source"). */
		kind?: string;
		source?: string;
		signal?: AbortSignal;
	},
): Promise<WorkflowSaveUpload> {
	const { blob, filename, signal } = file;
	if (blob.size <= 0) throw new Error("Empty file");
	const contentType = file.contentType || blob.type || "application/octet-stream";
	const templateId = file.templateId || DEFAULT_LABEL;
	const kind = file.kind || "asset";
	const target = (await post(
		TARGET_URL,
		{
			filename,
			content_type: contentType,
			size_bytes: blob.size,
			template_id: templateId,
			workflow_save: stamp,
			workflow_folder: kind === "render" ? "renders" : kind === "source" ? "sources" : "files",
		},
		signal,
	)) as unknown as Target;

	const proof: Record<string, unknown> = {};
	if (target.target === "ghl") {
		const res = await sendHighLevelUpload(target, blob, { name: `${Date.now()}_${filename}`, filename, contentType, signal });
		const answer = (await res.json().catch(() => ({}))) as { error?: string; receipt?: string };
		if (!res.ok) throw new Error(`HighLevel did not take the workflow's file (${res.status}${answer.error ? `: ${answer.error}` : ""}).`);
		if (!answer.receipt) throw new Error("HighLevel took the workflow's file but gave no address for it, so the step failed.");
		proof.ghl_receipt = answer.receipt;
	} else if (target.target === "put") {
		const res = await sendDirectUpload(target, blob, { name: filename, signal });
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(`The workflow's Hugging Face bucket did not take the file (${res.status}${text ? `: ${text.slice(0, 200)}` : ""}).`);
		}
		proof.upload_ref = target.upload_ref;
	} else {
		// A server from before workflow saves answers an ordinary target: never send the file there.
		throw new Error("This site cannot save a workflow's file yet. Reload the page, then run the workflow step again.");
	}

	const confirmed = await post(
		CONFIRM_URL,
		{
			...proof,
			file_url: "",
			file_path: "",
			render_id: target.render_id,
			template_id: templateId,
			content_type: contentType,
			size_bytes: blob.size,
			source: file.source ?? "openreel",
			workflow_save: stamp,
			kind,
			filename,
		},
		signal,
	);
	const url = typeof confirmed.file_url === "string" ? confirmed.file_url : "";
	if (!url) throw new Error("The workflow's file was saved but no address came back for it.");
	return {
		url,
		fileId: typeof confirmed.file_id === "string" && confirmed.file_id ? confirmed.file_id : null,
		storageType: typeof confirmed.storage_type === "string" ? confirmed.storage_type : "",
	};
}
