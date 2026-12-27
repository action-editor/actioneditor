/**
 * My Files on a person's own Dropbox and Google Drive
 * (integrations/<provider>/account-my-files.ts): the folder they chose for
 * their uploads is the root, nothing outside it is listed, moved or deleted,
 * and a move points references and the ledger at the file's new address.
 * fetch is stubbed and the database is a fake: no network.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dropboxMyFiles } from "../integrations/dropbox/account-my-files";
import { googleDriveMyFiles } from "../integrations/google-drive/account-my-files";
import type { StorageObjectRef } from "../lib/storage/providers/writer";

// ── fetch ────────────────────────────────────────────────────────────────────

interface Call {
	url: string;
	method: string;
	body: unknown;
}
const calls: Call[] = [];
const realFetch = globalThis.fetch;
let answer: (c: Call) => unknown = () => ({});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
	calls.length = 0;
	answer = () => ({});
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
		const c = { url, method, body };
		calls.push(c);
		const got = answer(c);
		return got instanceof Response ? got : json(got);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

// ── database ─────────────────────────────────────────────────────────────────

interface Query {
	table: string;
	filters: Array<[string, string, unknown]>;
	update?: Record<string, unknown>;
}

/** A Supabase stand-in: ledger reads answer `ledger`, updates and rewrites are recorded. */
function fakeDb(ledger: Array<{ id: string; ref: Record<string, unknown>; url: string }>) {
	const updates: Query[] = [];
	const rewrites: Array<{ old: string[]; new: string[] }> = [];
	const matches = (q: Query, row: { ref: Record<string, unknown> }) =>
		q.filters.every(([col, op, v]) => {
			if (!col.startsWith("ref->>")) return true;
			const have = row.ref[col.slice(6)];
			return op === "in" ? (v as unknown[]).includes(have) : have === v;
		});
	const from = (table: string) => {
		const q: Query = { table, filters: [] };
		const b = {
			select: () => b,
			eq: (col: string, v: unknown) => {
				q.filters.push([col, "eq", v]);
				return b;
			},
			in: (col: string, v: unknown[]) => {
				q.filters.push([col, "in", v]);
				return b;
			},
			or: (v: string) => {
				q.filters.push(["or", "or", v]);
				return b;
			},
			limit: () => b,
			maybeSingle: () => b,
			update: (v: Record<string, unknown>) => {
				q.update = v;
				return b;
			},
			// biome-ignore lint/suspicious/noThenProperty: a query builder is awaited.
			then: (resolve: (v: { data: unknown; error: null }) => unknown) => {
				if (q.update) {
					updates.push(q);
					return Promise.resolve(resolve({ data: null, error: null }));
				}
				const data = table === "storage_objects" ? ledger.filter((row) => matches(q, row)) : [];
				return Promise.resolve(resolve({ data, error: null }));
			},
		};
		return b;
	};
	const rpc = async (fn: string, args: Record<string, unknown>) => {
		if (fn === "storage_ref_columns") return { data: [{ table_name: "templates", column_name: "body" }], error: null };
		if (fn === "replace_storage_ref_column") rewrites.push({ old: args.p_old as string[], new: args.p_new as string[] });
		return { data: 1, error: null };
	};
	return { db: () => ({ from, rpc }) as unknown as SupabaseClient, updates, rewrites };
}

/** A stand-in for the signed address: the ref, in the writer's key order. */
const url = (ref: StorageObjectRef) => `own:${JSON.stringify(ref)}`;

// ── Dropbox ──────────────────────────────────────────────────────────────────

const dropbox = (db = fakeDb([]).db) =>
	dropboxMyFiles({ token: () => "dbx-token", root: { path: "/AE/Uploads" }, url, store: "own", db });
const dbxEndpoint = (c: Call) => c.url.replace("https://api.dropboxapi.com/2/", "");

test("Dropbox: lists one folder of the root, files with the writer's ref as address", async () => {
	answer = (c) =>
		dbxEndpoint(c) === "files/list_folder"
			? {
					entries: [
						{ ".tag": "folder", name: "trips", path_display: "/AE/Uploads/trips", id: "id:f" },
						{ ".tag": "file", name: "a.mp4", path_display: "/AE/Uploads/a.mp4", id: "id:a", size: 12 },
					],
					has_more: false,
				}
			: json({}, 500);
	const listed = await dropbox().list("u1", { folderId: "" });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].body, { path: "/AE/Uploads", limit: 2000 });
	assert.equal(calls[0].method, "POST");
	assert.equal(listed.allowed, true);
	assert.deepEqual(
		listed.items.map((i) => [i.type, i.id, i.parentId]),
		[
			["folder", "/AE/Uploads/trips", ""],
			["file", "/AE/Uploads/a.mp4", ""],
		],
	);
	assert.equal(listed.items[1].url, 'own:{"path":"/AE/Uploads/a.mp4","id":"id:a"}');
	assert.equal(listed.items[1].contentType, "video/mp4");
	assert.equal(listed.items[1].size, 12);
});

test("Dropbox: nothing outside the root is listed, moved or deleted", async () => {
	const listed = await dropbox().list("u1", { folderId: "/Other" });
	assert.equal(listed.allowed, false);
	assert.equal((await dropbox().list("u1", { folderId: "/AE/Uploads/../Other" })).allowed, false);
	// A folder whose name only starts like the root's is not in it.
	assert.equal((await dropbox().list("u1", { folderId: "/AE/UploadsX" })).allowed, false);
	await assert.rejects(dropbox().remove("u1", { id: "/Other/a.mp4", isFolder: false }), /not in your files/);
	await assert.rejects(dropbox().move("u1", { id: "/Other/a.mp4", name: "a.mp4", toFolderId: "" }), /not in your files/);
	await assert.rejects(dropbox().move("u1", { id: "/AE/Uploads/a.mp4", name: "a.mp4", toFolderId: "/Elsewhere" }), /not in your files/);
	await assert.rejects(dropbox().createFolder("u1", { parentId: "/Elsewhere", name: "x" }), /not in your files/);
	await assert.rejects(dropbox().remove("u1", { id: "", isFolder: true }), /can't be deleted/);
	assert.equal(calls.length, 0, "Dropbox was never asked");
	// Dropbox compares paths without case.
	answer = () => ({ entries: [], has_more: false });
	assert.equal((await dropbox().list("u1", { folderId: "/ae/uploads/Trips" })).allowed, true);
});

test("Dropbox: makes a folder in the folder asked for", async () => {
	answer = () => ({ metadata: { path_display: "/AE/Uploads/trips/2026", id: "id:n" } });
	const made = await dropbox().createFolder("u1", { parentId: "/AE/Uploads/trips", name: "2026" });
	assert.equal(dbxEndpoint(calls[0]), "files/create_folder_v2");
	assert.deepEqual(calls[0].body, { path: "/AE/Uploads/trips/2026", autorename: false });
	assert.equal(made.folderId, "/AE/Uploads/trips/2026");
	answer = () => json({ error_summary: "path/conflict/folder/.." }, 409);
	await assert.rejects(dropbox().createFolder("u1", { parentId: "", name: "trips" }), /already/);
});

test("Dropbox: a move is Dropbox's own, then references and the ledger follow the new path", async () => {
	const fake = fakeDb([
		// A tab's upload: recorded before Dropbox gave it an id.
		{ id: "row-1", ref: { path: "/AE/Uploads/a.mp4", id: null, connectionId: "conn-1", provider: "dropbox" }, url: "https://app/api/storage/output/tab" },
		{ id: "row-2", ref: { path: "/AE/Uploads/b.mp4", id: "id:b", connectionId: "conn-1", provider: "dropbox" }, url: "https://app/other" },
	]);
	answer = (c) => {
		if (dbxEndpoint(c) === "files/get_metadata") return { ".tag": "file", name: "a.mp4", path_display: "/AE/Uploads/a.mp4", id: "id:a" };
		if (dbxEndpoint(c) === "files/move_v2") return { metadata: { ".tag": "file", path_display: "/AE/Uploads/trips/a.mp4", id: "id:a" } };
		return json({}, 500);
	};
	const moved = await dropbox(fake.db).move("u1", { id: "/AE/Uploads/a.mp4", name: "a.mp4", toFolderId: "/AE/Uploads/trips" });
	const move = calls.find((c) => dbxEndpoint(c) === "files/move_v2");
	assert.deepEqual(move?.body, { from_path: "/AE/Uploads/a.mp4", to_path: "/AE/Uploads/trips/a.mp4", autorename: false, allow_ownership_transfer: false });
	const toUrl = url({ path: "/AE/Uploads/trips/a.mp4", id: "id:a" });
	assert.equal(moved.id, "/AE/Uploads/trips/a.mp4");
	assert.equal(moved.url, toUrl);
	assert.equal(moved.folderId, "/AE/Uploads/trips");
	assert.deepEqual(moved.movedIds, ["/AE/Uploads/a.mp4"]);
	assert.equal(moved.renamed["/AE/Uploads/a.mp4"], "/AE/Uploads/trips/a.mp4");
	assert.equal(moved.renamed["https://app/api/storage/output/tab"], toUrl, "the ledger's address follows");
	assert.equal(moved.renamed[url({ path: "/AE/Uploads/a.mp4", id: null })], toUrl, "a tab upload's address follows");
	assert.equal(moved.renamed[url({ path: "/AE/Uploads/a.mp4", id: "id:a" })], toUrl);
	// Everybody's rows are gone over for the addresses alone: another person's file can have the same path.
	assert.deepEqual(
		fake.rewrites[0].old,
		Object.keys(moved.renamed).filter((name) => name !== "/AE/Uploads/a.mp4"),
	);
	const ledger = fake.updates.filter((q) => q.table === "storage_objects");
	assert.equal(ledger.length, 1, "only this file's ledger row");
	assert.deepEqual(ledger[0].filters, [["id", "eq", "row-1"]]);
	const renames = fake.updates.filter((q) => q.table !== "storage_objects");
	assert.ok(renames.length > 0);
	for (const q of renames) assert.ok(q.filters.some(([column, , value]) => ["user_id", "owner_id"].includes(column) && value === "u1"), `${q.table}: the mover's own rows`);
	assert.deepEqual(ledger[0].update, {
		ref: { path: "/AE/Uploads/trips/a.mp4", id: "id:a", connectionId: "conn-1", provider: "dropbox" },
		url: toUrl,
	});
});

test("Dropbox: only an empty folder is deleted", async () => {
	answer = (c) => {
		if (dbxEndpoint(c) === "files/get_metadata") return { ".tag": "folder", name: "trips", path_display: "/AE/Uploads/trips" };
		if (dbxEndpoint(c) === "files/list_folder") return { entries: [{ ".tag": "file", name: "a.mp4" }], has_more: false };
		return {};
	};
	await assert.rejects(dropbox().remove("u1", { id: "/AE/Uploads/trips", isFolder: true }), /still has files/);
	assert.ok(!calls.some((c) => dbxEndpoint(c) === "files/delete_v2"), "nothing deleted");
	answer = (c) => (dbxEndpoint(c) === "files/list_folder" ? { entries: [], has_more: false } : { ".tag": "folder" });
	await dropbox().remove("u1", { id: "/AE/Uploads/trips", isFolder: true });
	assert.deepEqual(calls.at(-1)?.body, { path: "/AE/Uploads/trips" });
	assert.equal(dbxEndpoint(calls.at(-1) as Call), "files/delete_v2");
});

// ── Google Drive ─────────────────────────────────────────────────────────────

const ROOT = "rootFolder01";
const SUB = "subFolder001";
const FILE = "fileAAAAAA01";
const FOLDER = "application/vnd.google-apps.folder";
const drive = (db = fakeDb([]).db) =>
	googleDriveMyFiles({ token: () => "g-token", root: { path: "AE/Uploads", folderId: ROOT }, url, store: "own", db });
const drivePath = (c: Call) => new URL(c.url).pathname.replace("/drive/v3", "");
const driveItem = (id: string, name: string, parents: string[], mimeType = "video/mp4") => ({ id, name, mimeType, parents, trashed: false });

test("Google Drive: lists one folder of the root, files with the writer's ref as address", async () => {
	answer = () => ({
		files: [
			{ id: SUB, name: "trips", mimeType: FOLDER },
			{ id: FILE, name: "a.mp4", mimeType: "video/mp4", size: "11" },
		],
	});
	const listed = await drive().list("u1", { folderId: null });
	assert.equal(calls.length, 1, "the root needs no check");
	assert.equal(new URL(calls[0].url).searchParams.get("q"), `'${ROOT}' in parents and trashed = false`);
	assert.deepEqual(
		listed.items.map((i) => [i.type, i.id, i.parentId]),
		[
			["folder", SUB, ""],
			["file", FILE, ""],
		],
	);
	assert.equal(listed.items[1].url, `own:{"folderId":"${ROOT}","fileId":"${FILE}","name":"a.mp4"}`);
	assert.equal(listed.items[1].size, 11);
	assert.equal(listed.items[1].contentType, "video/mp4");
});

test("Google Drive: nothing outside the root is listed, moved or deleted", async () => {
	const deep = "deepFolder01";
	answer = (c) => {
		const p = drivePath(c);
		if (p === "/files/otherFolder1") return driveItem("otherFolder1", "Other", ["myDriveRoot1"], FOLDER);
		if (p === "/files/myDriveRoot1") return driveItem("myDriveRoot1", "My Drive", [], FOLDER);
		if (p === "/files/strayFile001") return driveItem("strayFile001", "x.mp4", ["hiddenFolder"]);
		if (p === `/files/${deep}`) return driveItem(deep, "deep", [SUB], FOLDER);
		if (p === `/files/${SUB}`) return driveItem(SUB, "trips", [ROOT], FOLDER);
		return json({}, 404);
	};
	assert.equal((await drive().list("u1", { folderId: "otherFolder1" })).allowed, false);
	await assert.rejects(drive().remove("u1", { id: "strayFile001", isFolder: false }), /not in your files/);
	await assert.rejects(drive().move("u1", { id: "strayFile001", name: "x.mp4", toFolderId: "" }), /not in your files/);
	await assert.rejects(drive().createFolder("u1", { parentId: "otherFolder1", name: "x" }), /not in your files/);
	await assert.rejects(drive().remove("u1", { id: ROOT, isFolder: true }), /can't be deleted/);
	assert.ok(!calls.some((c) => c.method !== "GET"), "nothing was changed");
	// Two folders down: walked up to the root.
	calls.length = 0;
	answer = (c) => {
		const p = drivePath(c);
		if (p === `/files/${deep}`) return driveItem(deep, "deep", [SUB], FOLDER);
		if (p === `/files/${SUB}`) return driveItem(SUB, "trips", [ROOT], FOLDER);
		return { files: [] };
	};
	assert.equal((await drive().list("u1", { folderId: deep })).allowed, true);
	assert.deepEqual(
		calls.map(drivePath),
		[`/files/${deep}`, `/files/${SUB}`, "/files"],
	);
});

test("Google Drive: makes a folder in the folder asked for, or finds the one there", async () => {
	answer = (c) => (c.method === "POST" ? { id: "madeFolder01" } : { files: [] });
	const made = await drive().createFolder("u1", { parentId: "", name: "2026" });
	const post = calls.find((c) => c.method === "POST");
	assert.deepEqual(post?.body, { name: "2026", mimeType: FOLDER, parents: [ROOT] });
	assert.equal(made.folderId, "madeFolder01");
	calls.length = 0;
	answer = () => ({ files: [{ id: "madeFolder01" }] });
	assert.equal((await drive().createFolder("u1", { parentId: "", name: "2026" })).folderId, "madeFolder01");
	assert.ok(!calls.some((c) => c.method === "POST"), "no second folder of one name");
});

test("Google Drive: a move is Drive's own, then references and the ledger follow the new folder", async () => {
	const fake = fakeDb([
		{
			id: "row-1",
			ref: { folderId: ROOT, fileId: FILE, name: "a.mp4", connectionId: "conn-1", provider: "google_drive" },
			url: "https://app/api/storage/output/srv",
		},
	]);
	answer = (c) => {
		const p = drivePath(c);
		if (c.method === "PATCH") return { id: FILE, parents: [SUB] };
		if (p === `/files/${FILE}`) return driveItem(FILE, "a.mp4", [ROOT]);
		if (p === `/files/${SUB}`) return driveItem(SUB, "trips", [ROOT], FOLDER);
		if (p === "/files") return { files: [] };
		return json({}, 404);
	};
	const moved = await drive(fake.db).move("u1", { id: FILE, name: "a.mp4", toFolderId: SUB });
	const patch = calls.find((c) => c.method === "PATCH");
	const params = new URL(patch?.url ?? "").searchParams;
	assert.equal(params.get("addParents"), SUB);
	assert.equal(params.get("removeParents"), ROOT);
	const toUrl = url({ folderId: SUB, fileId: FILE, name: "a.mp4" });
	assert.equal(moved.id, FILE, "Drive keeps the id");
	assert.equal(moved.url, toUrl);
	assert.equal(moved.folderId, SUB);
	assert.equal(moved.renamed["https://app/api/storage/output/srv"], toUrl);
	assert.equal(moved.renamed[url({ folderId: ROOT, fileId: FILE, name: "a.mp4" })], toUrl);
	assert.equal(fake.rewrites.length, 1);
	assert.deepEqual(fake.updates[0].update, {
		ref: { folderId: SUB, fileId: FILE, name: "a.mp4", connectionId: "conn-1", provider: "google_drive" },
		url: toUrl,
	});

	// A file of that name already in the destination: refused, as the other stores do.
	calls.length = 0;
	answer = (c) => {
		const p = drivePath(c);
		if (p === `/files/${FILE}`) return driveItem(FILE, "a.mp4", [ROOT]);
		if (p === `/files/${SUB}`) return driveItem(SUB, "trips", [ROOT], FOLDER);
		if (p === "/files") return { files: [{ id: "otherFile001" }] };
		return json({}, 404);
	};
	await assert.rejects(drive(fake.db).move("u1", { id: FILE, name: "a.mp4", toFolderId: SUB }), /already in the destination/);
	assert.ok(!calls.some((c) => c.method === "PATCH"));
});

test("Google Drive: only an empty folder is deleted", async () => {
	answer = (c) => {
		const p = drivePath(c);
		if (p === `/files/${SUB}`) return c.method === "DELETE" ? new Response(null, { status: 204 }) : driveItem(SUB, "trips", [ROOT], FOLDER);
		if (p === "/files") return { files: [{ id: FILE }] };
		return json({}, 404);
	};
	await assert.rejects(drive().remove("u1", { id: SUB, isFolder: true }), /still has files/);
	assert.ok(!calls.some((c) => c.method === "DELETE"), "nothing deleted");
	answer = (c) => {
		const p = drivePath(c);
		if (p === `/files/${SUB}`) return c.method === "DELETE" ? new Response(null, { status: 204 }) : driveItem(SUB, "trips", [ROOT], FOLDER);
		return { files: [] };
	};
	await drive().remove("u1", { id: SUB });
	assert.equal(calls.at(-1)?.method, "DELETE");
});
