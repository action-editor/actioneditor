/**
 * My Files on a person's own Google Drive: the folder this app made for their
 * uploads (lib/storage/account/connection-store.ts, ./writer.ts) is the root.
 * Ids are Drive's own: a file's id is its Drive file id, a folder's its Drive
 * folder id, and "" is the root folder. With the `drive.file` scope the app
 * sees only what it made, so the listing is what the app put there.
 *
 * Staying inside the root: Drive names only an item's parent, so the check
 * walks up the parents, one call each, until it meets the root (inside), runs
 * out of parents or reaches a folder this app cannot see (outside), or has
 * gone MAX_DEPTH folders up (outside). An item n folders below the root costs
 * n calls.
 *
 * A move is Drive's own (PATCH with addParents/removeParents): the file keeps
 * its id, but its ref names the folder, so its address changes. What refers
 * to it (saved templates, transcripts, the ledger) is pointed at the new
 * address, as the S3 browser does after its copy.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { MyFilesError } from "@/lib/storage/account/errors";
import type { AccountMyFiles, MyFilesItem } from "@/lib/storage/account/types";
import type { StorageLocation, StorageObjectRef } from "@/lib/storage/providers/writer";
import { rewriteStorageRefs } from "@/lib/storage/ref-rewrite";
import { getServiceSupabase } from "@/lib/supabase/service";

const API = "https://www.googleapis.com/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_ID = /^[\w-]{10,200}$/;
/** Folders walked up at most when checking an item is under the root. */
const MAX_DEPTH = 32;
const PAGE = 1000;
const MAX_PAGES = 25;

function cleanName(name: string): string {
	const n = name.trim();
	if (!n || n === "." || n === ".." || /[/\\]/.test(n) || n.length > 255 || [...n].some((ch) => ch.charCodeAt(0) < 32)) {
		throw new MyFilesError(400, "Enter a file or folder name");
	}
	return n;
}

/** A Drive query string literal. */
function q(value: string): string {
	return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

interface Answer {
	status: number;
	json: Record<string, unknown>;
}

async function driveCall(token: string, path: string, init: { method: string; body?: unknown } = { method: "GET" }): Promise<Answer> {
	const res = await fetch(`${API}${path}`, {
		method: init.method,
		headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "Content-Type": "application/json; charset=UTF-8" } : {}) },
		body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Throws what to tell the person about a refused call. */
function refuse(a: Answer, doing: string): never {
	const err = a.json.error as { errors?: Array<{ reason?: string }> } | undefined;
	const reason = err?.errors?.[0]?.reason ?? "";
	if (a.status === 401) throw new MyFilesError(502, "Google no longer accepts this connection. Connect Google Drive again in Settings.");
	if (a.status === 404) throw new MyFilesError(404, "That item is no longer in your Google Drive");
	if (reason === "storageQuotaExceeded" || reason === "quotaExceeded") throw new MyFilesError(507, "Your Google Drive is full.");
	if (a.status === 403) throw new MyFilesError(403, "Your Google Drive connection may not change that item.");
	throw new MyFilesError(502, `Google Drive refused ${doing} (${a.status}${reason ? ` ${reason}` : ""}).`);
}

interface DriveItem {
	id: string;
	name: string;
	mimeType: string;
	parents: string[];
	trashed: boolean;
}

function itemOf(json: Record<string, unknown>): DriveItem {
	return {
		id: String(json.id ?? ""),
		name: String(json.name ?? ""),
		mimeType: String(json.mimeType ?? ""),
		parents: Array.isArray(json.parents) ? json.parents.map(String) : [],
		trashed: json.trashed === true,
	};
}

/**
 * The browser over one Drive folder. `token` is the connection's access
 * token; `root` the destination's location (`{ path, folderId }`); `url` gives
 * a file's address from the writer's ref (`{ folderId, fileId, name }`), and
 * `store` is the ledger's store id, so a move updates that store's rows. `db`
 * is for tests.
 */
export function googleDriveMyFiles(opts: {
	token: () => Promise<string> | string;
	root: StorageLocation;
	url: (ref: StorageObjectRef) => string;
	store: string;
	db?: () => SupabaseClient;
}): AccountMyFiles {
	const { url } = opts;
	const db = opts.db ?? getServiceSupabase;

	const rootId = (): string => {
		const id = opts.root.folderId ?? "";
		if (!DRIVE_ID.test(id)) throw new MyFilesError(400, "That Google Drive folder is not set up. Choose it again in Settings.");
		return id;
	};
	const isRoot = (root: string, id: string | null | undefined) => {
		const raw = (id ?? "").trim();
		return !raw || raw === "0" || raw === root;
	};

	/** One item, or null when it is not there (or not this app's to see). */
	const meta = async (token: string, id: string): Promise<DriveItem | null> => {
		const a = await driveCall(token, `/files/${id}?fields=id,name,mimeType,parents,trashed`);
		if (a.status === 404) return null;
		if (a.status !== 200) refuse(a, "the check");
		return itemOf(a.json);
	};

	/** An item under the root (never the root itself), with what it is; a 403 when it is not. */
	const ownItem = async (token: string, root: string, id: string): Promise<DriveItem> => {
		const outside = new MyFilesError(403, "That item is not in your files");
		if (!DRIVE_ID.test(id) || id === root) throw outside;
		const item = await meta(token, id);
		if (!item || item.trashed) throw outside;
		let at = item;
		for (let depth = 0; depth < MAX_DEPTH; depth++) {
			if (at.parents.includes(root)) return item;
			const up = at.parents[0];
			if (!up || !DRIVE_ID.test(up)) throw outside;
			const next = await meta(token, up);
			if (!next || next.trashed) throw outside;
			at = next;
		}
		throw outside;
	};
	/** A folder id as a Drive folder id in the root (the root for an empty id). */
	const ownFolder = async (token: string, root: string, folderId: string | null | undefined): Promise<string> => {
		if (isRoot(root, folderId)) return root;
		const item = await ownItem(token, root, (folderId ?? "").trim());
		if (item.mimeType !== FOLDER_MIME) throw new MyFilesError(400, "That is not a folder");
		return item.id;
	};
	const idOfFolder = (root: string, id: string) => (id === root ? "" : id);

	/** One page of a folder's items. */
	const page = (token: string, folder: string, size: number, pageToken?: string) => {
		const query = `${q(folder)} in parents and trashed = false`;
		const params = new URLSearchParams({ q: query, fields: "nextPageToken,files(id,name,mimeType,size)", pageSize: String(size), spaces: "drive" });
		if (pageToken) params.set("pageToken", pageToken);
		return driveCall(token, `/files?${params}`);
	};

	return {
		async list(_userId, listOpts) {
			const root = rootId();
			const token = await opts.token();
			let folder: string;
			try {
				folder = await ownFolder(token, root, listOpts.folderId);
			} catch (err) {
				if (err instanceof MyFilesError && (err.status === 403 || err.status === 400)) return { items: [], total: 0, rootFolderId: "", allowed: false };
				return { items: [], total: 0, rootFolderId: "", allowed: true, error: err instanceof Error ? err.message : String(err) };
			}
			const parentId = idOfFolder(root, folder);
			const items: MyFilesItem[] = [];
			try {
				let pageToken: string | undefined;
				for (let n = 0; n < MAX_PAGES; n++) {
					const a = await page(token, folder, PAGE, pageToken);
					if (a.status !== 200) refuse(a, "the listing");
					for (const f of (Array.isArray(a.json.files) ? a.json.files : []) as Array<Record<string, unknown>>) {
						const id = typeof f.id === "string" ? f.id : "";
						const name = typeof f.name === "string" ? f.name : "";
						if (!id || !name) continue;
						if (f.mimeType === FOLDER_MIME) {
							items.push({ id, type: "folder", name, url: "", size: 0, contentType: "", parentId });
						} else {
							items.push({
								id,
								type: "file",
								name,
								// The writer's ref, so the address is the one the store recorded.
								url: url({ folderId: folder, fileId: id, name }),
								size: f.size !== undefined ? Number(f.size) || 0 : 0,
								contentType: typeof f.mimeType === "string" && f.mimeType ? f.mimeType : "application/octet-stream",
								parentId,
							});
						}
					}
					pageToken = typeof a.json.nextPageToken === "string" ? a.json.nextPageToken : undefined;
					if (!pageToken) break;
				}
			} catch (err) {
				// A backend hiccup is an empty browser with the reason, as on S3.
				return { items: [], total: 0, rootFolderId: "", allowed: true, error: err instanceof Error ? err.message : String(err) };
			}
			return { items, total: items.length, rootFolderId: "", allowed: true };
		},

		async createFolder(_userId, createOpts) {
			const root = rootId();
			const token = await opts.token();
			const parent = await ownFolder(token, root, createOpts.parentId);
			const name = cleanName(createOpts.name);
			// Drive keeps two folders of one name side by side: one already there is the one.
			const query = `name = ${q(name)} and ${q(parent)} in parents and mimeType = ${q(FOLDER_MIME)} and trashed = false`;
			const found = await driveCall(token, `/files?${new URLSearchParams({ q: query, fields: "files(id)", pageSize: "1", spaces: "drive" })}`);
			if (found.status !== 200) refuse(found, "making the folder");
			const existing = (found.json.files as Array<{ id?: string }> | undefined)?.[0]?.id;
			if (existing) return { folderId: existing };
			const a = await driveCall(token, "/files?fields=id", { method: "POST", body: { name, mimeType: FOLDER_MIME, parents: [parent] } });
			if (a.status !== 200 || typeof a.json.id !== "string") refuse(a, "making the folder");
			return { folderId: a.json.id };
		},

		async move(userId, moveOpts) {
			const root = rootId();
			const token = await opts.token();
			const file = await ownItem(token, root, moveOpts.id.trim());
			if (file.mimeType === FOLDER_MIME) throw new MyFilesError(400, "Only a file can be moved");
			const to = await ownFolder(token, root, moveOpts.toFolderId);
			const toFolderId = idOfFolder(root, to);
			const from = file.parents[0] ?? root;
			if (file.parents.includes(to)) return { id: file.id, folderId: toFolderId, movedIds: [], renamed: {}, referencesUpdated: 0 };

			// Drive would keep both; refuse as the other stores do.
			const query = `name = ${q(file.name)} and ${q(to)} in parents and trashed = false`;
			const clash = await driveCall(token, `/files?${new URLSearchParams({ q: query, fields: "files(id)", pageSize: "1", spaces: "drive" })}`);
			if (clash.status !== 200) refuse(clash, "the move");
			if ((clash.json.files as unknown[] | undefined)?.length) throw new MyFilesError(409, "A file with that name is already in the destination folder");

			const params = new URLSearchParams({ addParents: to, removeParents: file.parents.join(","), fields: "id,parents" });
			const moved = await driveCall(token, `/files/${file.id}?${params}`, { method: "PATCH", body: {} });
			if (moved.status !== 200) refuse(moved, "the move");

			const supabase = db();
			const { data } = await supabase
				.from("storage_objects")
				.select("id, ref, url")
				.eq("user_id", userId)
				.eq("store", opts.store)
				.eq("ref->>provider", "google_drive")
				.eq("ref->>fileId", file.id);
			const rows = (data ?? []) as Array<{ id: string; ref: Record<string, unknown> | null; url: string | null }>;

			const toRef: StorageObjectRef = { folderId: to, fileId: file.id, name: file.name };
			const toUrl = url(toRef);
			// Every address the file may have been handed out by: the ledger's, and the writer's.
			const fromUrls = new Set<string>([url({ folderId: from, fileId: file.id, name: file.name })]);
			for (const row of rows) if (row.url) fromUrls.add(row.url);
			const renamed: Record<string, string> = {};
			for (const u of fromUrls) if (u !== toUrl) renamed[u] = toUrl;

			let referencesUpdated = 0;
			try {
				// The id is Drive's and stays; only the address changes (lib/storage/ref-rewrite.ts).
				referencesUpdated = (await rewriteStorageRefs(supabase, Object.entries(renamed), { userId })).rowsUpdated;
			} catch (err) {
				throw new MyFilesError(500, `Moved, but could not update what refers to it: ${err instanceof Error ? err.message : String(err)}`);
			}
			// The ledger rows follow the file, keeping what the store added (the connection).
			for (const row of rows) {
				const { folderId: _f, fileId: _i, name: _n, ...extra } = row.ref ?? {};
				await supabase.from("storage_objects").update({ ref: { ...toRef, ...extra }, url: toUrl }).eq("id", row.id);
			}
			return { id: file.id, url: toUrl, folderId: toFolderId, movedIds: [], renamed, referencesUpdated };
		},

		async remove(_userId, removeOpts) {
			const root = rootId();
			const token = await opts.token();
			const id = (removeOpts.id ?? "").trim();
			if (isRoot(root, id)) throw new MyFilesError(403, "Your My Files folder can't be deleted");
			const item = await ownItem(token, root, id);
			if (item.mimeType === FOLDER_MIME) {
				const inner = await page(token, item.id, 1);
				if (inner.status !== 200) refuse(inner, "the delete");
				if ((inner.json.files as unknown[] | undefined)?.length) throw new MyFilesError(409, "That folder still has files in it");
			}
			const a = await driveCall(token, `/files/${item.id}`, { method: "DELETE" });
			if (a.status === 204 || a.status === 200 || a.status === 404) return;
			refuse(a, "the delete");
		},
	};
}
