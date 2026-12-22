/**
 * Where a tab saves a 3D model it made (a set room or an object bake run on the person's own
 * Hugging Face): a folder of the person's own, in the
 * order the server keeps one (lib/storage/models.ts keepGeneratedModel): the outputs folder first,
 * then the uploads folder. The outputs folder is an upload address the tab sends the bytes to
 * itself and then confirms; the uploads folder is the tab's ordinary My Files upload, which passes
 * the model over HighLevel by type (`target: "my-files"`).
 */

import { OWN_STORE_ID } from "@/lib/storage/account/connection-store";
import { recordStorageObject } from "@/lib/storage/object-ledger";
import { confirmDestinationUpload, destinationUploadFor, type DestinationUpload } from "@/lib/storage/output-destination";
import type { SupabaseClient } from "@supabase/supabase-js";

export type ModelUploadOffer = { target: "destination"; upload: DestinationUpload } | { target: "my-files" };

function parts(filename: string): { title: string; ext: string } {
	const m = /^(.*?)(?:\.([A-Za-z0-9]{1,8}))?$/.exec(filename.trim()) ?? [];
	return { title: (m[1] || "model").slice(0, 60), ext: (m[2] || "glb").toLowerCase() };
}

/** An address in the outputs folder, or `my-files` when there is none (or it could not give one). */
export async function offerModelUpload(
	supabase: SupabaseClient,
	userId: string,
	file: { filename: string; contentType?: string | null },
): Promise<ModelUploadOffer> {
	const { title, ext } = parts(file.filename);
	const offer = await destinationUploadFor(supabase, userId, {
		title,
		id: crypto.randomUUID(),
		ext,
		contentType: file.contentType || "model/gltf-binary",
	}).catch(() => null);
	// "Keep a copy" offers the provider's file as a copy: for a model, HighLevel keeps none, so it is the file.
	const upload = offer?.primary ?? offer?.copy ?? null;
	return upload ? { target: "destination", upload } : { target: "my-files" };
}

/** After the tab sent it: the model's address, once the file is really there. Null when it is not. */
export async function confirmModelUpload(
	supabase: SupabaseClient,
	userId: string,
	opts: { token: string; filename: string; contentType?: string | null },
): Promise<string | null> {
	const confirmed = await confirmDestinationUpload(supabase, userId, opts.token);
	if (!confirmed) return null;
	const { provider: _provider, ...ref } = confirmed.meta as Record<string, unknown>;
	// Awaited: the host stops work still running once the answer is sent (lib/util/wait-until.ts). Never throws.
	await recordStorageObject({
		userId,
		url: confirmed.fileUrl,
		provider: OWN_STORE_ID,
		store: OWN_STORE_ID,
		ref: { ...ref, provider: confirmed.provider },
		counted: false,
		filename: opts.filename,
		contentType: opts.contentType || "model/gltf-binary",
		sizeBytes: confirmed.size,
		kind: "generated",
	});
	return confirmed.fileUrl;
}
