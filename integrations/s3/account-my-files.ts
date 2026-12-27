/**
 * My Files on S3: this install's bucket (integrations/s3/account-store.ts), for
 * an install whose first store with a My Files browser is S3
 * (`ACCOUNT_STORES=s3` or `s3,supabase`), where a person's My Files is the
 * folder `<ACCOUNT_S3_PREFIX><user id>/my-files/`; or a person's own bucket
 * chosen for their uploads (lib/storage/account/connection-store.ts), where it
 * is the folder they chose. Folder ids are paths under the root ("" is the
 * root); file ids are object keys. A folder is a prefix, kept by an empty
 * `<folder>/` object when it has nothing in it.
 *
 * A move is a copy then a delete (S3 has no rename): what refers to the file
 * (saved templates, transcripts, the ledger) is pointed at the new key and
 * address before the original goes. A key in this install's bucket names the
 * person, so it is one file's alone, as an address is; in a person's own
 * bucket it is only a path (lib/storage/own-file-rename.ts).
 *
 * The same browser works over another S3-compatible service (Hugging Face
 * buckets, integrations/huggingface): it passes its own writer, credentials
 * and listing, and what each of its refs carries besides bucket and key.
 *
 * Server only.
 */

import { MyFilesError } from "@/lib/storage/account/errors";
import type { AccountMyFiles, MyFilesItem } from "@/lib/storage/account/types";
import type { ShareItem } from "@/lib/storage/providers/types";
import type { StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { assertPathUnused, renameOwnFile } from "@/lib/storage/own-file-rename";
import { rewriteStorageRefs, type StorageRefPair } from "@/lib/storage/ref-rewrite";
import { rekeyMovedFileQuietly } from "@/lib/source/store/rekey";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { AwsKeys } from "@/lib/storage/providers/sigv4";
import { s3ShareReader } from "./reader";
import { s3Writer as awsWriter } from "./writer";

const TYPES: Record<string, string> = {
	mp4: "video/mp4",
	mov: "video/quicktime",
	m4v: "video/mp4",
	webm: "video/webm",
	mkv: "video/x-matroska",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	txt: "text/plain",
	srt: "text/plain",
	vtt: "text/vtt",
	json: "application/json",
};

function contentTypeOf(name: string): string {
	return TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

/** The bucket a My Files browser works in, with the keys that may (AWS; another service brings its own). */
export interface S3MyFilesBucket {
	bucket: string;
	region: string | null;
	keys?: AwsKeys;
}

/**
 * An S3-compatible service other than AWS: the writer that reaches it, its
 * credentials, how one folder (a key prefix) is listed, and what every ref
 * and location of it carries besides bucket and key (Hugging Face: the owner).
 */
export interface S3CompatibleService {
	writer: StorageWriter;
	creds: () => WriterCredentials;
	list: (prefix: string) => Promise<ShareItem[]>;
	ref: Record<string, string>;
}

/** The install's My Files folder for a person: `<prefix><user>/my-files/`. */
export function s3MyFilesRoot(c: { prefix: string }, userId: string): string {
	return `${c.prefix}${userId}/my-files/`;
}

/** A folder id as a clean path under the root ("" for the root); null when it could leave it. */
export function s3MyFilesFolder(folderId: string | null | undefined): string | null {
	const raw = (folderId ?? "").trim();
	if (!raw || raw === "0") return "";
	const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || [...p].some((ch) => ch.charCodeAt(0) < 32))) return null;
	return parts.join("/");
}

function folderOrRefuse(folderId: string | null | undefined): string {
	const folder = s3MyFilesFolder(folderId);
	if (folder === null) throw new MyFilesError(400, "That folder cannot be used.");
	return folder;
}

/** A file id (object key) when it is under this person's root, else a 403. */
function ownKey(root: string, id: string): string {
	const key = id.trim();
	const rest = key.startsWith(root) ? key.slice(root.length) : null;
	if (!rest || rest.endsWith("/") || s3MyFilesFolder(rest) !== rest) throw new MyFilesError(403, "That item is not in your files");
	return key;
}

function cleanName(name: string): string {
	const n = name.trim();
	if (!n || n === "." || n === ".." || /[/\\]/.test(n) || n.length > 255 || [...n].some((ch) => ch.charCodeAt(0) < 32)) {
		throw new MyFilesError(400, "Enter a file or folder name");
	}
	return n;
}

const under = (root: string, folder: string) => `${root}${folder ? `${folder}/` : ""}`;

/**
 * The browser over one bucket. `rootOf` is a person's My Files folder (a key
 * prefix ending in "/"); `url` gives a file's address (the store's own), and
 * `store` is the ledger's store id, so a move updates that store's rows.
 */
export function s3MyFiles(opts: {
	config: () => S3MyFilesBucket;
	rootOf: (userId: string) => string;
	url: (ref: StorageObjectRef, userId: string) => string;
	store: string;
	/** Another S3-compatible service; AWS when left out. */
	service?: S3CompatibleService;
}): AccountMyFiles {
	const { config, url, store, service } = opts;
	const s3MyFilesRoot = (_c: S3MyFilesBucket, userId: string) => opts.rootOf(userId);
	const s3Writer: StorageWriter = service?.writer ?? awsWriter;
	const creds = (): WriterCredentials => service?.creds() ?? { s3: config().keys };
	/** One object's ref (or a place's location, with `prefix`) on this service. */
	const at = (c: S3MyFilesBucket, more: Record<string, string>): StorageObjectRef =>
		service ? { ...service.ref, bucket: c.bucket, ...more } : { bucket: c.bucket, region: c.region, ...more };
	const reader = (c: S3MyFilesBucket, userId: string) =>
		s3ShareReader(
			{ provider: "s3", url: `s3://${c.bucket}/${s3MyFilesRoot(c, userId)}`, bucket: c.bucket, prefix: s3MyFilesRoot(c, userId), region: c.region },
			{ keys: c.keys },
		);
	const listOf = async (c: S3MyFilesBucket, userId: string, folder: string) =>
		service ? service.list(under(s3MyFilesRoot(c, userId), folder)) : reader(c, userId).list(under(s3MyFilesRoot(c, userId), folder));

	return {
		async list(userId, opts) {
			const c = config();
			const folder = s3MyFilesFolder(opts.folderId);
			if (folder === null) return { items: [], total: 0, rootFolderId: "", allowed: false };
			const root = s3MyFilesRoot(c, userId);
			let listed: Awaited<ReturnType<typeof listOf>>;
			try {
				listed = await listOf(c, userId, folder);
			} catch (err) {
				// A backend hiccup is an empty browser with the reason, as on HighLevel.
				return { items: [], total: 0, rootFolderId: "", allowed: true, error: err instanceof Error ? err.message : String(err) };
			}
			const items: MyFilesItem[] = listed.map((item) =>
				item.type === "folder"
					? {
							id: item.id.slice(root.length).replace(/\/$/, ""),
							type: "folder",
							name: item.name,
							url: "",
							size: 0,
							contentType: "",
							parentId: folder,
						}
					: {
							id: item.id,
							type: "file",
							name: item.name,
							url: url(at(c, { key: item.id }), userId),
							size: item.size ?? 0,
							contentType: contentTypeOf(item.name),
							parentId: folder,
						},
			);
			return { items, total: items.length, rootFolderId: "", allowed: true };
		},

		async createFolder(userId, opts) {
			const c = config();
			const parent = folderOrRefuse(opts.parentId);
			const name = cleanName(opts.name);
			const folderId = parent ? `${parent}/${name}` : name;
			await s3Writer.upload(creds(), at(c, { prefix: under(s3MyFilesRoot(c, userId), parent) }), {
				name: `${name}/`,
				contentType: "application/x-directory",
				bytes: new ArrayBuffer(0),
			});
			return { folderId };
		},

		async move(userId, opts) {
			const c = config();
			const fromKey = ownKey(s3MyFilesRoot(c, userId), opts.id);
			const to = folderOrRefuse(opts.toFolderId);
			const toKey = `${under(s3MyFilesRoot(c, userId), to)}${fromKey.split("/").pop()}`;
			if (toKey === fromKey) return { id: fromKey, folderId: to, movedIds: [], renamed: {}, referencesUpdated: 0 };
			if (!s3Writer.copy) throw new MyFilesError(500, "This storage cannot copy.");
			if (await s3Writer.stat(creds(), at(c, { key: toKey }))) {
				throw new MyFilesError(409, "A file with that name is already in the destination folder");
			}
			const supabase = getServiceSupabase();
			const keyIsPath = !fromKey.split("/").includes(userId);
			if (keyIsPath) await assertPathUnused(supabase, toKey);
			const copied = await s3Writer.copy(creds(), at(c, { key: fromKey }), at(c, { key: toKey }));

			// A person's own bucket keeps the connection on the ledger's ref.
			const { data: row } = await supabase.from("storage_objects").select("ref").eq("user_id", userId).eq("store", store).eq("ref->>key", fromKey).limit(1).maybeSingle();
			const { bucket: _b, key: _k, region: _r, ...ledgerRefExtra } = ((row?.ref ?? {}) as Record<string, unknown>);
			const fromUrl = url(at(c, { key: fromKey }), userId);
			const toUrl = url(at(c, { key: toKey }), userId);
			const renamed: Record<string, string> = { [fromKey]: toKey, [fromUrl]: toUrl };
			let referencesUpdated = 0;
			try {
				// The key where it is the file's alone, then the address
				// (lib/storage/ref-rewrite.ts). The copy is in place already; on a
				// failure the original stays too.
				const everywhere: StorageRefPair[] = keyIsPath ? [[fromUrl, toUrl]] : Object.entries(renamed);
				referencesUpdated = (await rewriteStorageRefs(supabase, everywhere, { userId })).rowsUpdated;
				if (keyIsPath) referencesUpdated += await renameOwnFile(supabase, { userId, from: [fromKey], to: toKey, addresses: [fromUrl, toUrl] });
			} catch (err) {
				throw new MyFilesError(500, `Copied, but could not update what refers to it: ${err instanceof Error ? err.message : String(err)}`);
			}
			// The file's records in the source store are named by its id: they follow it.
			if (!keyIsPath) await rekeyMovedFileQuietly(supabase, fromKey, toKey);
			// The ledger row follows the bytes, so a later delete still finds them.
			await supabase
				.from("storage_objects")
				.update({
					ref: service ? { ...ledgerRefExtra, ...at(c, { key: toKey }) } : { ...ledgerRefExtra, bucket: c.bucket, key: toKey, region: copied.region ?? c.region },
					url: toUrl,
				})
				.eq("user_id", userId)
				.eq("store", store)
				.eq("ref->>key", fromKey);
			// Only now does the original go.
			await s3Writer.remove?.(creds(), at(c, { key: fromKey }));
			return { id: toKey, url: toUrl, folderId: to, movedIds: [fromKey], renamed, referencesUpdated };
		},

		async remove(userId, opts) {
			const c = config();
			const root = s3MyFilesRoot(c, userId);
			const isFolder = opts.isFolder ?? !opts.id.startsWith(root);
			if (!isFolder) {
				await s3Writer.remove?.(creds(), at(c, { key: ownKey(root, opts.id) }));
				return;
			}
			const folder = folderOrRefuse(opts.id);
			if (!folder) throw new MyFilesError(403, "Your My Files folder can't be deleted");
			if ((await listOf(c, userId, folder)).length > 0) throw new MyFilesError(409, "That folder still has files in it");
			await s3Writer.remove?.(creds(), at(c, { key: `${under(root, folder)}` }));
		},
	};
}
