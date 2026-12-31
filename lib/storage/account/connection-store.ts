/**
 * A person's own storage as an account store: one of their storage connections and a folder in it, chosen in
 * Settings for what they upload (`input`, users.input_destination) or what
 * they make (`output`, users.output_destination; lib/storage/output-destination.ts).
 *
 * Core puts it first in the chain for a request of that role, so the install's
 * stores keep the file when it fails, and the person is told. Its files:
 * - are not counted against the storage cap (the ledger row is `counted: false`);
 * - are never deleted by the storage reconcile (no `deleteObject`): their
 *   bucket, their files;
 * - are read through the signed `/api/storage/output/<token>` address, which
 *   asks the connection for a fresh URL at each use, so it keeps working when
 *   their keys rotate and stops when the connection is removed.
 *
 * With the input role it holds the person's My Files: the folder they chose
 * is its root (browsers for S3, Dropbox, Google Drive and Hugging Face).
 *
 * Generic over the provider's writer (lib/storage/providers/writer.ts); the
 * My Files browser and how its folders are addressed are the plugin's own
 * (`myFiles`, `capabilities.myFilesFolders` of its definition,
 * lib/storage/providers/definition.ts). Server only.
 */

import {
	connectionWriter,
	type DestinationRole,
	type OutputDestination,
	outputFileUrl,
	outputToken,
	resolveOutputDestination,
	uploadPageOrigin,
} from "@/lib/storage/output-destination";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { storageRegistry } from "@/lib/storage/registry";
import { getServiceSupabase } from "@/lib/supabase/service";
import { MyFilesError } from "./errors";
import type { AccountMyFiles, AccountStore, AccountStored, AccountStoreRequest } from "./types";

/** The ledger's store id for a person's own storage, whichever provider. */
export const OWN_STORE_ID = "own";

/** What core needs to put a person's own storage in the chain, or why it was skipped. */
export interface OwnStore {
	store: AccountStore | null;
	/** Outputs only: account storage keeps the file and theirs gets a copy. */
	keepCopy?: boolean;
	/** The destination's label, also when it was skipped (for the message). */
	label?: string;
	/** Why a set destination was not used. */
	problem?: string;
}

/** The role a request writes for: My Files uploads are inputs unless the caller says otherwise. */
export function roleOfRequest(request: Pick<AccountStoreRequest, "role" | "area">): DestinationRole | null {
	const role = request.role ?? (request.area === "my-files" ? "input" : undefined);
	return role === "input" || role === "output" ? role : null;
}

/** The person's own storage for this role, ready to write, or why not. Never throws. */
export async function ownStoreFor(userId: string, role: DestinationRole): Promise<OwnStore> {
	try {
		const { resolved, problem, label } = await resolveOutputDestination(getServiceSupabase(), userId, role);
		if (!resolved) return { store: null, ...(problem ? { problem, label } : {}) };
		const { destination, writer, creds } = resolved;
		return {
			store: connectionAccountStore(userId, destination, writer, creds, role),
			keepCopy: destination.keepCopy,
			label: destination.label,
		};
	} catch (err) {
		console.error("[storage] could not read the person's own storage:", err);
		return { store: null };
	}
}

/** The store that offered an upload, rebuilt from its ref when the tab confirms it. */
export async function ownStoreForRef(userId: string, ref: Record<string, unknown>): Promise<AccountStore | null> {
	const connectionId = typeof ref.connectionId === "string" ? ref.connectionId : "";
	const provider = typeof ref.provider === "string" ? ref.provider : "";
	if (!connectionId || !provider) return null;
	const got = await connectionWriter(getServiceSupabase(), userId, provider, connectionId);
	if (!got) return null;
	return connectionAccountStore(
		userId,
		{ v: 1, provider: got.writer.provider, connectionId, location: {}, label: provider, keepCopy: false },
		got.writer,
		got.creds,
		"output",
	);
}

/** A folder id as a clean path ("" for the root); null when it could leave the root. */
function cleanFolder(folderId: string | null | undefined): string | null {
	const raw = (folderId ?? "").trim();
	if (!raw || raw === "0") return "";
	const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || [...p].some((ch) => ch.charCodeAt(0) < 32))) return null;
	return parts.join("/");
}

/** The writer's ref without what this store adds to it. */
function writerRef(ref: StorageObjectRef | Record<string, unknown>): StorageObjectRef {
	const { connectionId: _c, provider: _p, ...rest } = ref as Record<string, unknown>;
	return rest as StorageObjectRef;
}

/** The id a My Files browser lists a file of a person's own storage by. */
export function fileIdOf(ref: StorageObjectRef): string | null {
	for (const k of ["key", "fileId", "path"] as const) if (typeof ref[k] === "string" && ref[k]) return ref[k];
	return null;
}

/** The My Files browser on a person's own provider, where its plugin has one for these credentials. */
function myFilesOn(
	destination: OutputDestination,
	creds: WriterCredentials,
	url: (ref: StorageObjectRef) => string,
): AccountMyFiles | undefined {
	return storageRegistry.anyDefinition(destination.provider)?.myFiles?.({ location: destination.location, creds, url, store: OWN_STORE_ID });
}

export function connectionAccountStore(
	userId: string,
	destination: OutputDestination,
	writer: StorageWriter,
	creds: WriterCredentials,
	role: DestinationRole,
): AccountStore {
	const { connectionId, provider } = destination;
	const urlOf = (ref: StorageObjectRef) => outputFileUrl(outputToken(userId, connectionId, provider, writerRef(ref)));

	const myFiles = role === "input" ? myFilesOn(destination, creds, urlOf) : undefined;

	/**
	 * The folder chosen, then (My Files) the folder asked for, which must be
	 * inside it. A location with a prefix (S3, Hugging Face): a path under it.
	 * Otherwise as the plugin says (`capabilities.myFilesFolders`): "path", the
	 * folder's full path (Dropbox), or the folder's id, checked by listing it (Drive).
	 */
	const locationFor = async (request: AccountStoreRequest): Promise<StorageLocation> => {
		const base = destination.location;
		if (!request.myFilesHome || request.uncounted) return base;
		const asked = (request.folderId ?? "").trim();
		if (typeof base.prefix === "string") {
			const folder = cleanFolder(asked);
			if (folder === null) throw new MyFilesError(400, "That folder cannot be used.");
			return { ...base, prefix: `${base.prefix}${folder ? `${folder}/` : ""}` };
		}
		if (!asked || asked === "0" || !myFiles) return base;
		if (storageRegistry.anyDefinition(destination.provider)?.capabilities.myFilesFolders === "path") {
			const root = (base.path ?? "").toLowerCase();
			const folder = cleanFolder(asked);
			const path = folder === null ? "" : `/${folder}`;
			if (!path || !(path.toLowerCase() === root || path.toLowerCase().startsWith(`${root}/`))) {
				throw new MyFilesError(403, "That folder is not in your files.");
			}
			return { ...base, path };
		}
		const listed = await myFiles.list(userId, { folderId: asked });
		if (!listed.allowed) throw new MyFilesError(403, "That folder is not in your files.");
		return { ...base, folderId: asked };
	};

	const stored = (ref: StorageObjectRef): AccountStored => {
		const own = writerRef(ref);
		return {
			url: urlOf(own),
			storageType: provider,
			meta: { provider, connection_id: connectionId, ...own },
			// The id the My Files browser lists it by: S3 and Hugging Face the key, Dropbox the path, Drive the file id.
			...(fileIdOf(own) ? { fileId: fileIdOf(own) as string } : {}),
			// The name the provider kept, which may not be the one sent (Drive may rename it).
			...(typeof own.name === "string" && own.name ? { name: own.name } : {}),
			// Their storage: never counted, never deleted by us. A later store's row
			// carries its store id as `provider` (storage_objects_provider_check);
			// which service holds it is in `ref`.
			ledger: { provider: OWN_STORE_ID, store: OWN_STORE_ID, ref: { ...own, connectionId, provider }, counted: false },
		};
	};

	return {
		id: OWN_STORE_ID,
		label: destination.label,
		...(myFiles ? { myFiles } : {}),

		async place() {
			return { place: { store: OWN_STORE_ID, data: {} } };
		},

		async upload(_place, request, file) {
			const ref = await writer.upload(creds, await locationFor(request), {
				name: file.pathName ?? file.name,
				contentType: file.contentType || "application/octet-stream",
				bytes: file.bytes,
			});
			return stored(ref);
		},

		async offerUpload(_place, request, file) {
			const up = await writer.directUpload(creds, await locationFor(request), {
				name: file.pathName ?? file.name,
				contentType: file.contentType || "application/octet-stream",
				origin: uploadPageOrigin(),
			});
			return {
				target: "put",
				upload_url: up.url,
				upload_method: up.method,
				upload_headers: up.headers,
				...(up.form ? { upload_form: up.form } : {}),
				file_url: urlOf(up.ref),
				ref: { ...up.ref, connectionId, provider },
			};
		},

		async confirmUpload(ref) {
			if (ref.connectionId !== connectionId) return null;
			const at = await writer.stat(creds, writerRef(ref)).catch(() => null);
			return at ? stored(at.ref ?? (ref as StorageObjectRef)) : null;
		},
	};
}
