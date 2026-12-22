/**
 * Where generated 3D models (.glb: meshes, Blender object bakes, set rooms)
 * are kept. HighLevel refuses the type, and people's files are never kept in
 * our own storage, so a folder the
 * person chose in their own storage keeps them. With none, a 3D job is refused
 * before it starts ({@link requireModelFolder}), and a finished one whose
 * model has nowhere to go says so ({@link keepGeneratedModel} throws).
 */

import { ownStoreFor } from "@/lib/storage/account/connection-store";
import { MyFilesError } from "@/lib/storage/account/errors";
import { appOrigin } from "@/lib/storage/output-destination";

export const MODEL_FOLDER_NEEDED =
	"3D models are kept in a folder of your own storage, because HighLevel does not keep .glb files. To make one, choose a folder in your own storage (S3, Hugging Face, Dropbox or Google Drive) in Settings.";

/** Whether the person chose a folder of their own, for outputs or uploads. */
export async function hasModelFolder(userId: string): Promise<boolean> {
	for (const role of ["output", "input"] as const) {
		if ((await ownStoreFor(userId, role)).store) return true;
	}
	return false;
}

/** Refuses (409) when no folder of the person's own could keep a 3D model. */
export async function requireModelFolder(userId: string): Promise<void> {
	if (!(await hasModelFolder(userId))) throw new MyFilesError(409, MODEL_FOLDER_NEEDED);
}

/** A file already in one of the person's own folders (our signed `/api/storage/output/<token>` address). */
export function isOwnFolderFileUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.origin === new URL(appOrigin()).origin && parsed.pathname.startsWith("/api/storage/output/");
	} catch {
		return false;
	}
}

/**
 * Keeps a 3D model in a folder of the person's own storage (outputs first,
 * then uploads) and notes it in the ledger. Throws the store's refusal when
 * they chose none or the upload failed.
 */
export async function keepGeneratedModel(opts: {
	userId: string;
	filename: string;
	bytes: ArrayBuffer;
	contentType?: string | null;
	/** Ledger kind: `generated`, or `trial-output` for a free-credit result. */
	ledgerKind: string;
	where: string;
}): Promise<{ url: string; store: string; label: string }> {
	const contentType = opts.contentType || "model/gltf-binary";
	// Loaded when used: account storage loads HighLevel's store, which is heavy.
	const [{ storeInOwnFolder }, { recordStorageObject }] = await Promise.all([
		import("@/lib/storage/account"),
		import("@/lib/storage/object-ledger"),
	]);
	const stored = await storeInOwnFolder(
		{ userId: opts.userId, pathPrefix: `${opts.userId}/generations/models`, role: "output", where: opts.where },
		{ name: opts.filename, contentType, bytes: opts.bytes },
		{ from: "HighLevel", refusedType: true },
	);
	// Awaited: the host stops work still running once the answer is sent (lib/util/wait-until.ts). Never throws.
	await recordStorageObject({
		...stored.ledger,
		userId: opts.userId,
		url: stored.url,
		filename: opts.filename,
		contentType,
		sizeBytes: opts.bytes.byteLength,
		kind: opts.ledgerKind,
	});
	return { url: stored.url, store: stored.store, label: stored.label };
}
