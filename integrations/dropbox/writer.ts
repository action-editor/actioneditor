/**
 * Writing to a person's own Dropbox: uploads and what
 * is made for them go in a folder they chose, with their Dropbox connection.
 * Writing needs the `files.content.write` scope: a connection made before it
 * was asked for fails the test write and the person connects Dropbox again.
 *
 * - A tab or a box uploads to a temporary upload link (POST of the bytes, no
 *   token, up to 150 MB; Dropbox allows it from any site).
 * - The server writes bytes it already holds: one call up to 150 MB, an
 *   upload session past that.
 * - A written file is read through a temporary link that works for four hours.
 *
 * A file of the same name in the folder is replaced, as S3 does. The `ref` is
 * the file's path. Browser-safe like reader.ts (plain fetch).
 */

import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";

const API = "https://api.dropboxapi.com/2";
const CONTENT = "https://content.dropboxapi.com/2";
/** Dropbox's limit for one upload call and for a temporary upload link. */
const ONE_CALL_BYTES = 150 * 1024 * 1024;
/** Upload session chunks (a multiple of 4 MiB, under the 150 MB call limit). */
const CHUNK_BYTES = 128 * 1024 * 1024;
/** A temporary upload link works this long (Dropbox allows up to four hours). */
const UPLOAD_SECONDS = 4 * 3600;
/** Dropbox's temporary links work four hours; say a little less. */
const READ_MS = 3.5 * 3600_000;
const WRITE_CHECK = ".action-editor-write-check";

function tokenOf(creds: WriterCredentials): string {
	const token = creds.dropbox?.token;
	if (!token) throw new StorageConnectError("needs_reconnect", "Writing to Dropbox needs your Dropbox connection. Connect it again in Settings.");
	return token;
}

/** "/a/b" with no empty, "." or ".." parts; "" for the whole Dropbox. Null when it cannot be used. */
export function cleanDropboxFolder(raw: string): string | null {
	const parts = raw.trim().replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || [...p].some((c) => c.charCodeAt(0) < 32))) return null;
	const path = parts.join("/");
	return path ? `/${path}` : "";
}

function folderOf(location: StorageLocation): string {
	const folder = cleanDropboxFolder(location.path ?? "");
	if (folder === null) throw new StorageConnectError("invalid", "That Dropbox folder cannot be used.");
	return folder;
}

function pathOf(ref: StorageObjectRef): string {
	const path = ref.path ?? "";
	if (!path.startsWith("/")) throw new StorageConnectError("invalid", "That Dropbox file has no path.");
	return path;
}

/** The Dropbox-API-Arg header takes ASCII only: everything else as \uXXXX. */
export function dropboxApiArg(value: unknown): string {
	return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

interface Answer {
	status: number;
	json: Record<string, unknown>;
}

async function call(token: string, url: string, body: unknown, doFetch: FetchLike): Promise<Answer> {
	const res = await doFetch(url, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: body === null ? null : JSON.stringify(body),
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function content(token: string, url: string, arg: unknown, bytes: ArrayBuffer, doFetch: FetchLike): Promise<Answer> {
	const res = await doFetch(url, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "Dropbox-API-Arg": dropboxApiArg(arg) },
		body: bytes,
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function summary(a: Answer): string {
	return typeof a.json.error_summary === "string" ? a.json.error_summary : "";
}

/** Throws what to tell the person about a refused call. */
function refuse(a: Answer, doing: string): never {
	const why = summary(a);
	if (a.status === 401 && /missing_scope/.test(JSON.stringify(a.json))) {
		throw new StorageConnectError("needs_reconnect", "Your Dropbox connection may only read. Connect Dropbox again in Settings so it may also save files.");
	}
	if (a.status === 401) throw new StorageConnectError("needs_reconnect", "Dropbox no longer accepts this connection. Connect Dropbox again in Settings.");
	if (/insufficient_space/.test(why)) throw new StorageConnectError("invalid", "Your Dropbox is full.");
	if (/no_write_permission/.test(why)) throw new StorageConnectError("invalid", "Your Dropbox account may not write to that folder.");
	if (/disallowed_name|malformed_path/.test(why)) throw new StorageConnectError("invalid", "Dropbox does not allow that file or folder name.");
	throw new StorageConnectError("provider", `Dropbox refused ${doing} (${a.status}${why ? ` ${why}` : ""}).`);
}

function written(a: Answer): StorageObjectRef {
	const path = typeof a.json.path_display === "string" ? a.json.path_display : "";
	const id = typeof a.json.id === "string" ? a.json.id : null;
	if (!path) throw new StorageConnectError("provider", "Dropbox saved the file but did not say where.");
	return { path, id };
}

async function uploadBytes(token: string, path: string, bytes: ArrayBuffer, doFetch: FetchLike): Promise<StorageObjectRef> {
	const commit = { path, mode: "overwrite", autorename: false, mute: true };
	if (bytes.byteLength <= ONE_CALL_BYTES) {
		const a = await content(token, `${CONTENT}/files/upload`, commit, bytes, doFetch);
		if (a.status !== 200) refuse(a, "the upload");
		return written(a);
	}
	const start = await content(token, `${CONTENT}/files/upload_session/start`, { close: false }, bytes.slice(0, CHUNK_BYTES), doFetch);
	const sessionId = typeof start.json.session_id === "string" ? start.json.session_id : "";
	if (start.status !== 200 || !sessionId) refuse(start, "the upload");
	let offset = CHUNK_BYTES;
	while (bytes.byteLength - offset > CHUNK_BYTES) {
		const a = await content(
			token,
			`${CONTENT}/files/upload_session/append_v2`,
			{ cursor: { session_id: sessionId, offset }, close: false },
			bytes.slice(offset, offset + CHUNK_BYTES),
			doFetch,
		);
		if (a.status !== 200) refuse(a, "the upload");
		offset += CHUNK_BYTES;
	}
	const done = await content(
		token,
		`${CONTENT}/files/upload_session/finish`,
		{ cursor: { session_id: sessionId, offset }, commit },
		bytes.slice(offset),
		doFetch,
	);
	if (done.status !== 200) refuse(done, "the upload");
	return written(done);
}

function fetchOf(opts?: { fetch?: FetchLike }): FetchLike {
	return opts?.fetch ?? ((i, init) => fetch(i, init));
}

export const dropboxWriter: StorageWriter = {
	provider: "dropbox",
	locationFields: ["folder"],

	parseLocation(input) {
		const raw = typeof input.prefix === "string" ? input.prefix : typeof input.path === "string" ? input.path : "";
		const path = cleanDropboxFolder(raw);
		if (path === null) throw new StorageConnectError("invalid", "That folder path cannot be used. Use plain folder names separated by /.");
		if (!path) throw new StorageConnectError("invalid", "Enter a folder, such as Action Editor/Uploads.");
		return { location: { path }, label: `Dropbox: ${path}` };
	},

	async checkWrite(creds, location, opts) {
		const token = tokenOf(creds);
		const doFetch = fetchOf(opts);
		const folder = folderOf(location);
		// Dropbox makes the missing folders on the way.
		const ref = await uploadBytes(token, `${folder}/${WRITE_CHECK}`, new ArrayBuffer(0), doFetch);
		await call(token, `${API}/files/delete_v2`, { path: ref.path }, doFetch).catch(() => null);
		return { path: folder };
	},

	async directUpload(creds, location, file) {
		const token = tokenOf(creds);
		const path = `${folderOf(location)}/${file.name}`;
		const a = await call(
			token,
			`${API}/files/get_temporary_upload_link`,
			{ commit_info: { path, mode: "overwrite", autorename: false, mute: true }, duration: UPLOAD_SECONDS },
			(i, init) => fetch(i, init),
		);
		const link = typeof a.json.link === "string" ? a.json.link : "";
		if (a.status !== 200 || !link) refuse(a, "an upload link");
		return {
			url: link,
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			ref: { path, id: null },
			expiresAt: new Date(Date.now() + UPLOAD_SECONDS * 1000).toISOString(),
		};
	},

	async upload(creds, location, file, opts) {
		return uploadBytes(tokenOf(creds), `${folderOf(location)}/${file.name}`, file.bytes, fetchOf(opts));
	},

	async stat(creds, ref, opts) {
		const a = await call(tokenOf(creds), `${API}/files/get_metadata`, { path: pathOf(ref) }, fetchOf(opts));
		if (a.status === 409) return null;
		if (a.status !== 200) refuse(a, "the check");
		if (a.json[".tag"] !== "file") return null;
		// The ref a listing builds (path as Dropbox spells it, and its id), so a tab's upload has the same address.
		return { size: typeof a.json.size === "number" ? a.json.size : null, ref: written(a) };
	},

	async copy(creds, from, to, opts) {
		const a = await call(tokenOf(creds), `${API}/files/copy_v2`, { from_path: pathOf(from), to_path: pathOf(to), autorename: false }, fetchOf(opts));
		if (a.status !== 200) refuse(a, "the copy");
		return written({ status: 200, json: (a.json.metadata as Record<string, unknown>) ?? {} });
	},

	async remove(creds, ref, opts) {
		const a = await call(tokenOf(creds), `${API}/files/delete_v2`, { path: pathOf(ref) }, fetchOf(opts));
		if (a.status === 200 || (a.status === 409 && /not_found/.test(summary(a)))) return;
		refuse(a, "the delete");
	},

	async read(creds, ref) {
		const a = await call(tokenOf(creds), `${API}/files/get_temporary_link`, { path: pathOf(ref) }, (i, init) => fetch(i, init));
		const link = typeof a.json.link === "string" ? a.json.link : "";
		if (a.status !== 200 || !link) refuse(a, "the download");
		return { url: link, portable: true, expiresAt: new Date(Date.now() + READ_MS).toISOString() };
	},
};
