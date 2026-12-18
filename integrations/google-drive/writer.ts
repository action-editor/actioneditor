/**
 * Writing to a person's own Google Drive: uploads and what is made for
 * them go in a folder this app makes in their Drive (the `drive.file` scope
 * sees only what the app made, ./connect.ts), named by the path they typed.
 *
 * - A tab or a box uploads to a resumable upload session the server opened:
 *   one PUT of the bytes, no token. The session names this site as its
 *   origin, so Google answers the tab's PUT. Any size.
 * - The server writes bytes it already holds through the same kind of session.
 * - Drive's downloads need the token and refuse other sites' pages, so a
 *   written file is read through this site (`portable: false`).
 *
 * The file's id is chosen before the upload (files.generateIds), so the ref
 * is known when the tab is handed the address. Drive keeps two files of the
 * same name side by side; nothing is replaced. Browser-safe (plain fetch).
 */

import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Google keeps a resumable session for a week; say a day. */
const UPLOAD_MS = 24 * 3600_000;
const WRITE_CHECK = ".action-editor-write-check";

function tokenOf(creds: WriterCredentials): string {
	const token = creds.googleDrive?.accessToken;
	if (!token) throw new StorageConnectError("needs_reconnect", "Writing to Google Drive needs your Google Drive connection. Connect it again in Settings.");
	return token;
}

function fetchOf(opts?: { fetch?: FetchLike }): FetchLike {
	return opts?.fetch ?? ((i, init) => fetch(i, init));
}

/** "a/b" as a list with no empty, "." or ".." parts; null when it cannot be used. */
export function driveFolderParts(raw: string): string[] | null {
	const parts = raw.trim().replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || [...p].some((c) => c.charCodeAt(0) < 32))) return null;
	return parts;
}

const DRIVE_ID = /^[\w-]{10,200}$/;

function folderIdOf(location: StorageLocation | StorageObjectRef): string {
	const id = location.folderId ?? "";
	if (!DRIVE_ID.test(id)) throw new StorageConnectError("invalid", "That Google Drive folder is not set up. Choose it again in Settings.");
	return id;
}

function fileIdOf(ref: StorageObjectRef): string {
	const id = ref.fileId ?? "";
	if (!DRIVE_ID.test(id)) throw new StorageConnectError("invalid", "That Google Drive file has no id.");
	return id;
}

/** A Drive query string literal. */
function q(value: string): string {
	return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

interface Answer {
	status: number;
	json: Record<string, unknown>;
	headers: Headers;
}

async function driveCall(token: string, url: string, init: { method: string; body?: unknown; headers?: Record<string, string> }, doFetch: FetchLike): Promise<Answer> {
	const res = await doFetch(url, {
		method: init.method,
		headers: {
			Authorization: `Bearer ${token}`,
			...(init.body !== undefined ? { "Content-Type": "application/json; charset=UTF-8" } : {}),
			...(init.headers ?? {}),
		},
		body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown>, headers: res.headers };
}

function refuse(a: Pick<Answer, "status" | "json">, doing: string): never {
	const err = a.json.error as { message?: string; errors?: Array<{ reason?: string }> } | undefined;
	const reason = err?.errors?.[0]?.reason ?? "";
	if (a.status === 401) throw new StorageConnectError("needs_reconnect", "Google no longer accepts this connection. Connect Google Drive again in Settings.");
	if (reason === "storageQuotaExceeded" || reason === "quotaExceeded") throw new StorageConnectError("invalid", "Your Google Drive is full.");
	if (reason === "insufficientPermissions" || reason === "insufficientFilePermissions" || a.status === 403) {
		throw new StorageConnectError("invalid", "Your Google Drive connection may not save there. Connect Google Drive again in Settings.");
	}
	if (a.status === 404) throw new StorageConnectError("invalid", "That Google Drive folder is gone. Choose a folder again in Settings.");
	throw new StorageConnectError("provider", `Google Drive refused ${doing} (${a.status}${reason ? ` ${reason}` : ""}).`);
}

/** The folder at `parts` under My Drive, one this app made, made where missing. */
async function ensureFolder(token: string, parts: string[], doFetch: FetchLike): Promise<string> {
	let parent = "root";
	for (const name of parts) {
		const query = `name = ${q(name)} and ${q(parent)} in parents and mimeType = ${q(FOLDER_MIME)} and trashed = false`;
		const found = await driveCall(token, `${API}/files?q=${encodeURIComponent(query)}&fields=files(id)&pageSize=1&spaces=drive`, { method: "GET" }, doFetch);
		if (found.status !== 200) refuse(found, "finding the folder");
		const id = (found.json.files as Array<{ id: string }> | undefined)?.[0]?.id;
		if (id) {
			parent = id;
			continue;
		}
		const made = await driveCall(token, `${API}/files?fields=id`, { method: "POST", body: { name, mimeType: FOLDER_MIME, parents: [parent] } }, doFetch);
		if (made.status !== 200 || typeof made.json.id !== "string") refuse(made, "making the folder");
		parent = made.json.id;
	}
	return parent;
}

/** Opens a resumable upload of one new file with an id chosen now. */
async function openSession(
	token: string,
	folderId: string,
	file: { name: string; contentType: string; size?: number },
	origin: string | undefined,
	doFetch: FetchLike,
): Promise<{ session: string; fileId: string }> {
	const ids = await driveCall(token, `${API}/files/generateIds?count=1&space=drive&type=files`, { method: "GET" }, doFetch);
	const fileId = (ids.json.ids as string[] | undefined)?.[0];
	if (ids.status !== 200 || !fileId) refuse(ids, "an upload");
	const opened = await driveCall(
		token,
		`${UPLOAD}/files?uploadType=resumable&fields=id,size`,
		{
			method: "POST",
			body: { id: fileId, name: file.name, parents: [folderId], mimeType: file.contentType },
			headers: {
				"X-Upload-Content-Type": file.contentType,
				...(file.size !== undefined ? { "X-Upload-Content-Length": String(file.size) } : {}),
				// The tab's PUT is answered for this origin only.
				...(origin ? { Origin: origin } : {}),
			},
		},
		doFetch,
	);
	const session = opened.headers.get("location");
	if (opened.status !== 200 || !session) refuse(opened, "an upload");
	return { session, fileId };
}

async function uploadBytes(
	token: string,
	folderId: string,
	file: { name: string; contentType: string; bytes: ArrayBuffer },
	doFetch: FetchLike,
): Promise<StorageObjectRef> {
	const { session, fileId } = await openSession(token, folderId, { ...file, size: file.bytes.byteLength }, undefined, doFetch);
	const res = await doFetch(session, { method: "PUT", headers: { "Content-Type": file.contentType }, body: file.bytes });
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (res.status !== 200 && res.status !== 201) refuse({ status: res.status, json }, "the upload");
	return { folderId, fileId, name: file.name };
}

export const googleDriveWriter: StorageWriter = {
	provider: "google_drive",
	locationFields: ["folder"],

	parseLocation(input) {
		const raw = typeof input.prefix === "string" ? input.prefix : typeof input.path === "string" ? input.path : "";
		const parts = driveFolderParts(raw);
		if (parts === null) throw new StorageConnectError("invalid", "That folder path cannot be used. Use plain folder names separated by /.");
		if (parts.length === 0) throw new StorageConnectError("invalid", "Enter a folder, such as Action Editor/Uploads.");
		return { location: { path: parts.join("/"), folderId: null }, label: `Google Drive: ${parts.join("/")}` };
	},

	async checkWrite(creds, location, opts) {
		const token = tokenOf(creds);
		const doFetch = fetchOf(opts);
		const parts = driveFolderParts(location.path ?? "");
		if (!parts?.length) throw new StorageConnectError("invalid", "Enter a folder, such as Action Editor/Uploads.");
		const folderId = await ensureFolder(token, parts, doFetch);
		const ref = await uploadBytes(token, folderId, { name: WRITE_CHECK, contentType: "text/plain", bytes: new ArrayBuffer(0) }, doFetch);
		await driveCall(token, `${API}/files/${fileIdOf(ref)}`, { method: "DELETE" }, doFetch).catch(() => null);
		return { path: parts.join("/"), folderId };
	},

	async directUpload(creds, location, file) {
		const token = tokenOf(creds);
		const folderId = folderIdOf(location);
		const { session, fileId } = await openSession(token, folderId, file, file.origin, (i, init) => fetch(i, init));
		return {
			url: session,
			method: "PUT",
			headers: { "Content-Type": file.contentType },
			ref: { folderId, fileId, name: file.name },
			expiresAt: new Date(Date.now() + UPLOAD_MS).toISOString(),
		};
	},

	async upload(creds, location, file, opts) {
		return uploadBytes(tokenOf(creds), folderIdOf(location), file, fetchOf(opts));
	},

	async stat(creds, ref, opts) {
		const a = await driveCall(tokenOf(creds), `${API}/files/${fileIdOf(ref)}?fields=size,trashed`, { method: "GET" }, fetchOf(opts));
		if (a.status === 404) return null;
		if (a.status !== 200) refuse(a, "the check");
		if (a.json.trashed === true) return null;
		return { size: a.json.size !== undefined ? Number(a.json.size) : null };
	},

	async copy(creds, from, to, opts) {
		const folderId = folderIdOf(to);
		const name = to.name ?? from.name ?? "file";
		const a = await driveCall(
			tokenOf(creds),
			`${API}/files/${fileIdOf(from)}/copy?fields=id`,
			{ method: "POST", body: { name, parents: [folderId] } },
			fetchOf(opts),
		);
		if (a.status !== 200 || typeof a.json.id !== "string") refuse(a, "the copy");
		return { folderId, fileId: a.json.id, name };
	},

	async remove(creds, ref, opts) {
		const a = await driveCall(tokenOf(creds), `${API}/files/${fileIdOf(ref)}`, { method: "DELETE" }, fetchOf(opts));
		if (a.status === 204 || a.status === 200 || a.status === 404) return;
		refuse(a, "the delete");
	},

	async read(creds, ref) {
		return {
			url: `${API}/files/${fileIdOf(ref)}?alt=media`,
			headers: { Authorization: `Bearer ${tokenOf(creds)}` },
			portable: false,
			crossSiteBlocked: true,
		};
	},
};
