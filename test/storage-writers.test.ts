/**
 * The Dropbox and Google Drive writers (lib/storage/providers/writer.ts):
 * a person's own storage as
 * a destination. fetch is stubbed: no provider is asked.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { dropboxApiArg, dropboxWriter } from "../integrations/dropbox/writer";
import { googleDriveWriter } from "../integrations/google-drive/writer";
import { StorageConnectError } from "../lib/storage/providers/connect";
import type { FetchLike } from "../lib/storage/providers/types";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

function stub(answer: (c: Call) => Response): { fetch: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	const fetch: FetchLike = async (url, init) => {
		const c: Call = {
			url,
			method: init?.method ?? "GET",
			headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
			body: init?.body,
		};
		calls.push(c);
		return answer(c);
	};
	return { fetch, calls };
}

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });

// ── Dropbox ──────────────────────────────────────────────────────────────────

test("dropbox: a folder from what was typed, and the header argument is ASCII", () => {
	assert.deepEqual(dropboxWriter.parseLocation({ prefix: " Action Editor//Uploads/ " }), {
		location: { path: "/Action Editor/Uploads" },
		label: "Dropbox: /Action Editor/Uploads",
	});
	assert.throws(() => dropboxWriter.parseLocation({ prefix: "a/../b" }), StorageConnectError);
	assert.throws(() => dropboxWriter.parseLocation({ prefix: "" }), StorageConnectError);
	assert.equal(dropboxApiArg({ path: "/Café/ñ.mp4" }), '{"path":"/Caf\\u00e9/\\u00f1.mp4"}');
});

test("dropbox: the test write and a server upload replace a file of the same name", async () => {
	const { fetch, calls } = stub((c) =>
		c.url.endsWith("/files/upload") ? json({ path_display: JSON.parse(c.headers["dropbox-api-arg"]).path, id: "id:1" }) : json({}),
	);
	const creds = { dropbox: { token: "t" } };
	assert.deepEqual(await dropboxWriter.checkWrite(creds, { path: "/AE" }, { fetch }), { path: "/AE" });
	assert.equal(JSON.parse(calls[0].headers["dropbox-api-arg"]).path, "/AE/.action-editor-write-check");
	assert.ok(calls[1].url.endsWith("/files/delete_v2"), "the marker is removed");

	const ref = await dropboxWriter.upload(creds, { path: "/AE" }, { name: "clip.mp4", contentType: "video/mp4", bytes: new ArrayBuffer(4) }, { fetch });
	assert.deepEqual(ref, { path: "/AE/clip.mp4", id: "id:1" });
	assert.equal(JSON.parse(calls[2].headers["dropbox-api-arg"]).mode, "overwrite");
});

test("dropbox: a connection made read-only is asked to connect again", async () => {
	const { fetch } = stub(() => json({ error_summary: "missing_scope/..", error: { ".tag": "missing_scope", required_scope: "files.content.write" } }, 401));
	await assert.rejects(dropboxWriter.checkWrite({ dropbox: { token: "t" } }, { path: "/AE" }, { fetch }), (e: unknown) => {
		assert.ok(e instanceof StorageConnectError);
		assert.equal(e.code, "needs_reconnect");
		assert.match(e.message, /may only read/);
		return true;
	});
});

test("dropbox: stat and remove treat a missing file as gone", async () => {
	const { fetch } = stub(() => json({ error_summary: "path/not_found/.." }, 409));
	const creds = { dropbox: { token: "t" } };
	assert.equal(await dropboxWriter.stat(creds, { path: "/AE/x.mp4" }, { fetch }), null);
	await dropboxWriter.remove?.(creds, { path: "/AE/x.mp4" }, { fetch });
});


// ── Google Drive ─────────────────────────────────────────────────────────────

test("drive: folders are found or made under My Drive, and the upload id is chosen first", async () => {
	const session = "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc";
	const { fetch, calls } = stub((c) => {
		if (c.url.includes("/files?q=")) {
			const q = decodeURIComponent(c.url.split("q=")[1].split("&")[0]);
			return json({ files: q.includes("'Action Editor'") ? [{ id: "folderAAAAAA1" }] : [] });
		}
		if (c.url.includes("/drive/v3/files?fields=id") && c.method === "POST") return json({ id: "folderBBBBBB2" });
		if (c.url.includes("generateIds")) return json({ ids: ["fileCCCCCCCC3"] });
		if (c.url.includes("uploadType=resumable")) return json({}, 200, { location: session });
		if (c.url === session) return json({ id: "fileCCCCCCCC3" });
		return new Response(null, { status: 204 });
	});
	const creds = { googleDrive: { accessToken: "t" } };
	const location = await googleDriveWriter.checkWrite(creds, googleDriveWriter.parseLocation({ prefix: "Action Editor/Uploads" }).location, { fetch });
	assert.deepEqual(location, { path: "Action Editor/Uploads", folderId: "folderBBBBBB2" });
	const made = calls.find((c) => c.method === "POST" && c.url.includes("fields=id"));
	assert.deepEqual(JSON.parse(String(made?.body)).parents, ["folderAAAAAA1"]);
	const opened = calls.find((c) => c.url.includes("uploadType=resumable"));
	assert.equal(JSON.parse(String(opened?.body)).id, "fileCCCCCCCC3");
	assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/files/fileCCCCCCCC3")), "the marker is removed");
});

test("drive: reads go through this site with the token, never handed out", async () => {
	const read = await googleDriveWriter.read({ googleDrive: { accessToken: "t" } }, { fileId: "fileCCCCCCCC3", folderId: "f", name: "x" });
	assert.equal(read.portable, false);
	assert.equal(read.headers?.Authorization, "Bearer t");
	assert.match(read.url, /files\/fileCCCCCCCC3\?alt=media$/);
});

test("drive: a full Drive is said plainly", async () => {
	const { fetch } = stub(() => json({ error: { errors: [{ reason: "storageQuotaExceeded" }] } }, 403));
	await assert.rejects(
		googleDriveWriter.upload(
			{ googleDrive: { accessToken: "t" } },
			{ folderId: "folderBBBBBB2", path: "x" },
			{ name: "a.png", contentType: "image/png", bytes: new ArrayBuffer(1) },
			{ fetch },
		),
		/Google Drive is full/,
	);
});

// ── A tab's upload, confirmed: the ref a listing builds ─────────────────────

test("dropbox: confirming a tab's upload learns the file's id, so it has the listing's address", async () => {
	const { fetch } = stub(() => json({ ".tag": "file", path_display: "/AE/Clip.mp4", id: "id:7", size: 4 }));
	const at = await dropboxWriter.stat({ dropbox: { token: "t" } }, { path: "/AE/Clip.mp4", id: null }, { fetch });
	assert.deepEqual(at, { size: 4, ref: { path: "/AE/Clip.mp4", id: "id:7" } });
	assert.deepEqual(Object.keys(at?.ref ?? {}), ["path", "id"], "keys in the order the listing signs them");
});
