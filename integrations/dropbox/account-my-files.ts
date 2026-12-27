/**
 * My Files on a person's own Dropbox: the folder they chose for their uploads
 * (lib/storage/account/connection-store.ts) is the root. Ids are Dropbox
 * paths, as ./writer.ts writes them: a file's id is its full path ("/A/B/x.mp4"),
 * a folder's is its full path too, and "" is the root. Every id must be the
 * root or under it, compared as Dropbox does (case-insensitively).
 *
 * A move is Dropbox's own (files/move_v2): the file keeps its Dropbox id but
 * its path, and so its address, changes. What refers to it (saved templates,
 * transcripts, the ledger) is pointed at the new path and address, as the S3
 * browser does after its copy.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { MyFilesError } from "@/lib/storage/account/errors";
import type { AccountMyFiles, MyFilesItem } from "@/lib/storage/account/types";
import type { StorageLocation, StorageObjectRef } from "@/lib/storage/providers/writer";
import { assertPathUnused, renameOwnFile } from "@/lib/storage/own-file-rename";
import { rewriteStorageRefs } from "@/lib/storage/ref-rewrite";
import { getServiceSupabase } from "@/lib/supabase/service";
import { cleanDropboxFolder } from "./writer";

const API = "https://api.dropboxapi.com/2";
/** Pages of a folder listing read at most (2,000 entries each). */
const MAX_PAGES = 25;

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

function cleanName(name: string): string {
	const n = name.trim();
	if (!n || n === "." || n === ".." || /[/\\]/.test(n) || n.length > 255 || [...n].some((ch) => ch.charCodeAt(0) < 32)) {
		throw new MyFilesError(400, "Enter a file or folder name");
	}
	return n;
}

interface Answer {
	status: number;
	json: Record<string, unknown>;
}

async function call(token: string, endpoint: string, body: unknown): Promise<Answer> {
	const res = await fetch(`${API}/${endpoint}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function summary(a: Answer): string {
	return typeof a.json.error_summary === "string" ? a.json.error_summary : "";
}

/** Throws what to tell the person about a refused call. */
function refuse(a: Answer, doing: string): never {
	const why = summary(a);
	if (a.status === 401) throw new MyFilesError(502, "Dropbox no longer accepts this connection. Connect Dropbox again in Settings.");
	if (/not_found/.test(why)) throw new MyFilesError(404, "That item is no longer in your Dropbox");
	if (/conflict/.test(why)) throw new MyFilesError(409, "An item with that name is already in the destination folder");
	if (/insufficient_space/.test(why)) throw new MyFilesError(507, "Your Dropbox is full.");
	if (/no_write_permission/.test(why)) throw new MyFilesError(403, "Your Dropbox account may not change that folder.");
	if (/disallowed_name|malformed_path/.test(why)) throw new MyFilesError(400, "Dropbox does not allow that file or folder name.");
	throw new MyFilesError(502, `Dropbox refused ${doing} (${a.status}${why ? ` ${why}` : ""}).`);
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const lower = (p: string) => p.toLowerCase();

/**
 * The browser over one Dropbox folder. `token` is the connection's token;
 * `root` the destination's location (`{ path: "/A/B" }`); `url` gives a
 * file's address from the writer's ref (`{ path, id }`), and `store` is the
 * ledger's store id, so a move updates that store's rows. `db` is for tests.
 */
export function dropboxMyFiles(opts: {
	token: () => Promise<string> | string;
	root: StorageLocation;
	url: (ref: StorageObjectRef) => string;
	store: string;
	db?: () => SupabaseClient;
}): AccountMyFiles {
	const { url } = opts;
	const db = opts.db ?? getServiceSupabase;

	const rootPath = (): string => {
		const root = cleanDropboxFolder(opts.root.path ?? "");
		if (root === null) throw new MyFilesError(400, "That Dropbox folder cannot be used.");
		return root;
	};
	/** True when `path` is the root or under it. */
	const inside = (root: string, path: string) => !root || lower(path) === lower(root) || lower(path).startsWith(`${lower(root)}/`);

	/** A folder id as a full path in the root (the root for an empty id); null when it is outside. */
	const folderPath = (root: string, folderId: string | null | undefined): string | null => {
		const raw = (folderId ?? "").trim();
		if (!raw || raw === "0") return root;
		const path = cleanDropboxFolder(raw);
		return path !== null && path !== "" && inside(root, path) ? path : null;
	};
	const folderOrRefuse = (root: string, folderId: string | null | undefined): string => {
		const path = folderPath(root, folderId);
		if (path === null) throw new MyFilesError(403, "That item is not in your files");
		return path;
	};
	/** A file id (full path) under the root, never the root itself; else a 403. */
	const ownPath = (root: string, id: string): string => {
		const path = cleanDropboxFolder(id);
		if (!path || lower(path) === lower(root) || !inside(root, path)) throw new MyFilesError(403, "That item is not in your files");
		return path;
	};
	/** The folder id a listing names for `path`: "" for the root. */
	const idOfFolder = (root: string, path: string) => (lower(path) === lower(root) ? "" : path);

	return {
		async list(_userId, listOpts) {
			const root = rootPath();
			const folder = folderPath(root, listOpts.folderId);
			if (folder === null) return { items: [], total: 0, rootFolderId: "", allowed: false };
			const parentId = idOfFolder(root, folder);
			const items: MyFilesItem[] = [];
			try {
				const token = await opts.token();
				let a = await call(token, "files/list_folder", { path: folder, limit: 2000 });
				for (let page = 0; ; page++) {
					if (a.status !== 200) refuse(a, "the listing");
					for (const e of (Array.isArray(a.json.entries) ? a.json.entries : []) as Array<Record<string, unknown>>) {
						const path = str(e.path_display);
						const name = str(e.name);
						if (!path || !name) continue;
						if (e[".tag"] === "folder") {
							items.push({ id: path, type: "folder", name, url: "", size: 0, contentType: "", parentId });
						} else if (e[".tag"] === "file") {
							items.push({
								id: path,
								type: "file",
								name,
								// The writer's ref, so the address is the one the store recorded.
								url: url({ path, id: str(e.id) }),
								size: typeof e.size === "number" ? e.size : 0,
								contentType: contentTypeOf(name),
								parentId,
							});
						}
					}
					const cursor = str(a.json.cursor);
					if (a.json.has_more !== true || !cursor || page + 1 >= MAX_PAGES) break;
					a = await call(token, "files/list_folder/continue", { cursor });
				}
			} catch (err) {
				// A backend hiccup is an empty browser with the reason, as on S3.
				return { items: [], total: 0, rootFolderId: "", allowed: true, error: err instanceof Error ? err.message : String(err) };
			}
			return { items, total: items.length, rootFolderId: "", allowed: true };
		},

		async createFolder(_userId, createOpts) {
			const root = rootPath();
			const parent = folderOrRefuse(root, createOpts.parentId);
			const name = cleanName(createOpts.name);
			const a = await call(await opts.token(), "files/create_folder_v2", { path: `${parent}/${name}`, autorename: false });
			if (a.status !== 200) refuse(a, "making the folder");
			const made = (a.json.metadata ?? {}) as Record<string, unknown>;
			return { folderId: str(made.path_display) ?? `${parent}/${name}` };
		},

		async move(userId, moveOpts) {
			const root = rootPath();
			const token = await opts.token();
			const asked = ownPath(root, moveOpts.id);
			const to = folderOrRefuse(root, moveOpts.toFolderId);
			const toFolderId = idOfFolder(root, to);

			// What the file is now: its own path as Dropbox spells it, and its id.
			const meta = await call(token, "files/get_metadata", { path: asked });
			if (meta.status !== 200) refuse(meta, "the move");
			if (meta.json[".tag"] !== "file") throw new MyFilesError(400, "Only a file can be moved");
			const fromPath = str(meta.json.path_display) ?? asked;
			const dropboxId = str(meta.json.id);
			const name = str(meta.json.name) ?? fromPath.split("/").pop() ?? "";
			const toPath = `${to}/${name}`;
			if (lower(toPath) === lower(fromPath)) return { id: fromPath, folderId: toFolderId, movedIds: [], renamed: {}, referencesUpdated: 0 };

			const supabase = db();
			await assertPathUnused(supabase, toPath);
			const moved = await call(token, "files/move_v2", { from_path: fromPath, to_path: toPath, autorename: false, allow_ownership_transfer: false });
			if (moved.status !== 200) refuse(moved, "the move");
			const newPath = str((moved.json.metadata as Record<string, unknown> | undefined)?.path_display) ?? toPath;

			// The ledger's rows for this file: by path (as uploaded, or as Dropbox spells it), or by its Dropbox id.
			const paths = [...new Set([asked, fromPath])];
			const byPath = await supabase.from("storage_objects").select("id, ref, url").eq("user_id", userId).eq("store", opts.store).eq("ref->>provider", "dropbox").in("ref->>path", paths);
			const byId = dropboxId
				? await supabase.from("storage_objects").select("id, ref, url").eq("user_id", userId).eq("store", opts.store).eq("ref->>provider", "dropbox").eq("ref->>id", dropboxId)
				: { data: [] };
			const rows = new Map<string, { id: string; ref: Record<string, unknown>; url: string | null }>();
			for (const row of [...(byPath.data ?? []), ...(byId.data ?? [])] as Array<{ id: string; ref: Record<string, unknown> | null; url: string | null }>) {
				rows.set(row.id, { id: row.id, ref: row.ref ?? {}, url: row.url });
			}

			const toRef: StorageObjectRef = { path: newPath, id: dropboxId };
			const toUrl = url(toRef);
			// Every address the file may have been handed out by: the ledger's, and the
			// writer's two shapes (a tab's upload has no Dropbox id yet).
			const fromUrls = new Set<string>();
			for (const row of rows.values()) if (row.url) fromUrls.add(row.url);
			for (const path of paths) {
				fromUrls.add(url({ path, id: dropboxId }));
				fromUrls.add(url({ path, id: null }));
			}
			const renamed: Record<string, string> = { [fromPath]: newPath };
			if (asked !== fromPath) renamed[asked] = newPath;
			for (const u of fromUrls) if (u !== toUrl) renamed[u] = toUrl;

			let referencesUpdated = 0;
			try {
				// The addresses, which are this file's alone (lib/storage/ref-rewrite.ts),
				// then the path, which somebody else's file can have too. The file has
				// moved already.
				const addresses = [...fromUrls].filter((u) => u !== toUrl);
				referencesUpdated = (await rewriteStorageRefs(supabase, addresses.map((u) => [u, toUrl] as const), { userId })).rowsUpdated;
				referencesUpdated += await renameOwnFile(supabase, { userId, from: paths, to: newPath, addresses: [...addresses, toUrl] });
			} catch (err) {
				throw new MyFilesError(500, `Moved, but could not update what refers to it: ${err instanceof Error ? err.message : String(err)}`);
			}
			// The ledger rows follow the file, keeping what the store added (the connection).
			for (const row of rows.values()) {
				const { path: _p, id: _i, ...extra } = row.ref;
				await supabase.from("storage_objects").update({ ref: { ...toRef, ...extra }, url: toUrl }).eq("id", row.id);
			}
			return { id: newPath, url: toUrl, folderId: toFolderId, movedIds: [fromPath], renamed, referencesUpdated };
		},

		async remove(_userId, removeOpts) {
			const root = rootPath();
			const token = await opts.token();
			const raw = (removeOpts.id ?? "").trim();
			const path = raw ? cleanDropboxFolder(raw) : "";
			if (path === null || !inside(root, path || root)) throw new MyFilesError(403, "That item is not in your files");
			if (!path || lower(path) === lower(root)) throw new MyFilesError(403, "Your My Files folder can't be deleted");
			const meta = await call(token, "files/get_metadata", { path });
			if (meta.status === 409 && /not_found/.test(summary(meta))) return;
			if (meta.status !== 200) refuse(meta, "the delete");
			if (meta.json[".tag"] === "folder") {
				const inner = await call(token, "files/list_folder", { path, limit: 1 });
				if (inner.status !== 200) refuse(inner, "the delete");
				if (Array.isArray(inner.json.entries) && inner.json.entries.length > 0) throw new MyFilesError(409, "That folder still has files in it");
			}
			const a = await call(token, "files/delete_v2", { path });
			if (a.status === 200 || (a.status === 409 && /not_found/.test(summary(a)))) return;
			refuse(a, "the delete");
		},
	};
}
