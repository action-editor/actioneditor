/**
 * A person's own storage as account storage (lib/storage/account/connection-store.ts):
 * their uploads (input) or what
 * is made for them (output) go to a folder of one of their connections, first
 * in the chain, uncounted, never deleted by us; their uploads folder is their
 * My Files. fetch is stubbed and the destination is passed in: no AWS, no
 * database.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { s3Writer } from "../integrations/s3/writer";
import { ACCOUNT_SHELF_PREFIX, copyToUploadsFolder, myFilesStoreFor, storeAccountFile, offerAccountUpload } from "../lib/storage/account";
import { connectionAccountStore, OWN_STORE_ID, roleOfRequest } from "../lib/storage/account/connection-store";
import type { AccountStore } from "../lib/storage/account/types";
import { describeFallback } from "../lib/storage/destination";
import type { OutputDestination } from "../lib/storage/output-destination";

// Links are built on this install's own address (lib/site/app-origin.ts).
process.env.PUBLIC_APP_URL ||= "https://app.example.com";

process.env.GHL_SHARED_SECRET ||= "test-secret";

const src = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const calls: Array<{ url: string; method: string }> = [];
const realFetch = globalThis.fetch;
let answer: (url: string, method: string) => Response = () => new Response(null, { status: 200 });

beforeEach(() => {
	calls.length = 0;
	answer = () => new Response(null, { status: 200 });
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		return answer(url, method);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

const destination: OutputDestination = {
	v: 1,
	provider: "s3",
	connectionId: "conn-1",
	location: { bucket: "my-own-bucket", prefix: "uploads/", region: "eu-west-1" },
	label: "s3://my-own-bucket/uploads/",
	keepCopy: false,
};
const creds = { s3: { accessKeyId: "AKIAOWNOWNOWNOWN", secretAccessKey: "secret" } };
const own = (role: "input" | "output", d: OutputDestination = destination) => connectionAccountStore("u1", d, s3Writer, creds, role);

/** The install's store, standing in for HighLevel/Supabase. */
function installStore(): AccountStore & { got: string[] } {
	const got: string[] = [];
	return {
		id: "supabase",
		label: "Account storage",
		got,
		myFiles: {
			async list() {
				return { items: [], total: 0, rootFolderId: "", allowed: true };
			},
			async createFolder() {
				return { folderId: "x" };
			},
			async move() {
				throw new Error("not here");
			},
			async remove() {},
		},
		async place() {
			return { place: { store: "supabase", data: {} } };
		},
		async upload(_p, _r, file) {
			got.push(file.name);
			return { url: `https://sb.test/${file.name}`, storageType: "supabase", meta: {}, ledger: { provider: "supabase" as const } };
		},
	};
}

const file = { name: "clip.mp4", contentType: "video/mp4", bytes: new ArrayBuffer(8) };
const myFilesRequest = { userId: "u1", pathPrefix: "u1/my-files", area: "my-files" as const, folderId: "trips/2026", where: "test" };

test("roles: My Files uploads are inputs unless the caller says otherwise; other files follow nobody's", () => {
	assert.equal(roleOfRequest({ area: "my-files" }), "input");
	assert.equal(roleOfRequest({ area: "my-files", role: "output" }), "output");
	assert.equal(roleOfRequest({ area: "my-files", role: "account" }), null);
	assert.equal(roleOfRequest({}), null);
	assert.equal(roleOfRequest({ role: "output" }), "output");
});

test("an upload goes to the person's folder first: their My Files folder, uncounted, read through our signed address", async () => {
	const install = installStore();
	const out = await storeAccountFile(myFilesRequest, file, { stores: [install], own: { store: own("input"), label: destination.label } });
	assert.equal(out.store, OWN_STORE_ID);
	assert.deepEqual(install.got, [], "account storage was not used");
	const put = calls.find((c) => c.method === "PUT");
	assert.equal(new URL(put?.url ?? "").hostname, "my-own-bucket.s3.eu-west-1.amazonaws.com");
	assert.equal(new URL(put?.url ?? "").pathname, "/uploads/trips/2026/clip.mp4");
	assert.equal(out.ledger.counted, false, "their storage never counts");
	assert.equal(out.ledger.store, OWN_STORE_ID);
	assert.equal((out.ledger.ref as Record<string, unknown>).connectionId, "conn-1");
	assert.equal(out.fileId, "uploads/trips/2026/clip.mp4");
	assert.match(out.url, /\/api\/storage\/output\/[^/]+$/);
	assert.equal(out.myFilesHome, true);
	assert.equal(own("input").deleteObject, undefined, "the reconcile never deletes in their storage");
});

test("their storage failing falls back to account storage, and the person is told which", async () => {
	answer = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	const install = installStore();
	const out = await storeAccountFile(myFilesRequest, file, { stores: [install], own: { store: own("input"), label: destination.label } });
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackFrom, destination.label);
	assert.equal(
		describeFallback(out.fallbackReason ?? "upload_failed", { from: out.fallbackFrom, to: out.label }),
		"s3://my-own-bucket/uploads/ upload failed — saved to Account storage instead.",
	);
});

test("a destination that is set but unusable is said too", async () => {
	const install = installStore();
	const out = await storeAccountFile(myFilesRequest, file, {
		stores: [install],
		own: { store: null, label: destination.label, problem: "its storage connection was removed or needs connecting again" },
	});
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackFrom, destination.label);
	assert.match(out.fallbackDetail ?? "", /connection was removed/);
});

test("an output goes to the output folder's root, not a My Files folder, and has no browser", async () => {
	const store = own("output", { ...destination, location: { ...destination.location, prefix: "made/" } });
	assert.equal(store.myFiles, undefined);
	const out = await storeAccountFile({ ...myFilesRequest, role: "output" }, file, { stores: [installStore()], own: { store } });
	assert.equal(out.store, OWN_STORE_ID);
	assert.equal(new URL(calls.find((c) => c.method === "PUT")?.url ?? "").pathname, "/made/clip.mp4");
});

test("keep a copy: account storage keeps the file, their folder gets a second copy", async () => {
	const install = installStore();
	const out = await storeAccountFile({ userId: "u1", pathPrefix: "u1/gen", role: "output", where: "test" }, file, {
		stores: [install],
		own: { store: own("output"), keepCopy: true, label: destination.label },
		preference: null,
	});
	assert.equal(out.store, "supabase");
	assert.deepEqual(install.got, ["clip.mp4"]);
	assert.ok(calls.some((c) => c.method === "PUT" && new URL(c.url).pathname === "/uploads/clip.mp4"));
	assert.match(String(out.meta.copy_url), /\/api\/storage\/output\//);
});

test("a tab's upload is a presigned PUT into their folder, and only that connection confirms it", async () => {
	const store = own("input");
	const { offer, store: id } = await offerAccountUpload(myFilesRequest, { name: "clip.mp4", contentType: "video/mp4", sizeBytes: 8 }, {
		stores: [installStore()],
		own: { store },
	});
	assert.equal(id, OWN_STORE_ID);
	assert.equal(offer.target, "put");
	if (offer.target !== "put") return;
	assert.match(offer.upload_url, /my-own-bucket.*\/uploads\/trips\/2026\/clip\.mp4\?.*X-Amz-Signature=/);
	assert.ok(offer.upload_ref);

	const ref = { bucket: "my-own-bucket", key: "uploads/trips/2026/clip.mp4", region: "eu-west-1", connectionId: "conn-1", provider: "s3" };
	const confirmed = await store.confirmUpload?.(ref, { userId: "u1" });
	assert.equal(calls.at(-1)?.method, "HEAD");
	assert.equal(confirmed?.ledger.counted, false);
	assert.equal(await store.confirmUpload?.({ ...ref, connectionId: "someone-elses" }, { userId: "u1" }), null);
});

test("My Files is the uploads folder when one is chosen, else the install's", async () => {
	const install = installStore();
	const store = own("input");
	const home = await myFilesStoreFor("u1", { stores: [install], own: { store } });
	// Their store, its browser wrapped with "Account storage" (test below).
	assert.equal(home.id, OWN_STORE_ID);
	assert.equal(home.label, store.label);
	assert.equal(await myFilesStoreFor("u1", { stores: [install], own: { store: null } }), install);
	// Keep a copy: account storage keeps My Files; their folder only gets copies.
	assert.equal(await myFilesStoreFor("u1", { stores: [install], own: { store, keepCopy: true } }), install);
	// An output destination never holds My Files.
	assert.equal(await myFilesStoreFor("u1", { stores: [install], own: { store: own("output") } }), install);

	answer = (url) => {
		const prefix = new URL(url).searchParams.get("prefix") ?? "";
		return new Response(
			`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}a.mp4</Key><Size>3</Size></Contents></ListBucketResult>`,
			{ status: 200 },
		);
	};
	const listed = await store.myFiles?.list("u1", { folderId: "trips" });
	assert.equal(new URL(calls.at(-1)?.url ?? "").searchParams.get("prefix"), "uploads/trips/");
	assert.equal(listed?.items[0]?.id, "uploads/trips/a.mp4");
	assert.match(listed?.items[0]?.url ?? "", /\/api\/storage\/output\//);
	await assert.rejects(store.myFiles?.remove("u1", { id: "other/a.mp4", isFolder: false }) ?? Promise.resolve(), /not in your files/);
});

test("a confirmed tab upload keeps the provider's fuller ref and the name it kept", async () => {
	const { dropboxWriter } = await import("../integrations/dropbox/writer");
	const dropbox: OutputDestination = { v: 1, provider: "dropbox", connectionId: "conn-d", location: { path: "/AE" }, label: "Dropbox: /AE", keepCopy: false };
	answer = () => new Response(JSON.stringify({ ".tag": "file", path_display: "/AE/Clip.mp4", id: "id:7", size: 4 }), { status: 200 });
	const store = connectionAccountStore("u1", dropbox, dropboxWriter, { dropbox: { token: "t" } }, "output");
	const confirmed = await store.confirmUpload?.({ path: "/AE/Clip.mp4", id: null, connectionId: "conn-d", provider: "dropbox" }, { userId: "u1" });
	assert.equal(confirmed?.fileId, "/AE/Clip.mp4");
	assert.equal((confirmed?.ledger.ref as Record<string, unknown>).id, "id:7", "the id Dropbox gave it, which the tab's upload did not know");
});

test("their own My Files shows account storage as one folder: listed, browsed and kept apart", async () => {
	const ownFiles = {
		async list() {
			return { items: [{ id: "uploads/a.mp4", type: "file" as const, name: "a.mp4", url: "u", size: 1, contentType: "video/mp4", parentId: "" }], total: 1, rootFolderId: "", allowed: true };
		},
		async createFolder() {
			return { folderId: "uploads/new/" };
		},
		async move() {
			return { id: "uploads/b.mp4", folderId: null, movedIds: [], renamed: {}, referencesUpdated: 0 };
		},
		async remove() {},
	};
	const seen: Array<string | null | undefined> = [];
	const removed: string[] = [];
	const install = installStore();
	install.myFiles = {
		async list(_u, opts) {
			seen.push(opts.folderId);
			return {
				items: [{ id: "f1", type: "file", name: "old.mp4", url: "https://sb.test/old.mp4", size: 2, contentType: "video/mp4", parentId: "root" }],
				total: 1,
				rootFolderId: "root",
				allowed: true,
			};
		},
		async createFolder(_u, opts) {
			return { folderId: `made-in-${opts.parentId ?? "root"}` };
		},
		async move(_u, opts) {
			return { id: opts.id, folderId: opts.toFolderId ?? null, movedIds: [opts.id], renamed: {}, referencesUpdated: 0 };
		},
		async remove(_u, opts) {
			removed.push(opts.id);
		},
	};
	const store: AccountStore = { ...own("input"), myFiles: ownFiles };
	const home = await myFilesStoreFor("u1", { stores: [install], own: { store } });

	const root = await home.myFiles.list("u1", { folderId: "" });
	assert.equal(root.items[0]?.id, ACCOUNT_SHELF_PREFIX);
	assert.equal(root.items[0]?.type, "folder");
	assert.equal(root.total, 2);

	const shelf = await home.myFiles.list("u1", { folderId: ACCOUNT_SHELF_PREFIX });
	assert.equal(seen.at(-1), null, "the folder itself is account storage's root");
	assert.equal(shelf.items[0]?.id, `${ACCOUNT_SHELF_PREFIX}f1`);
	assert.equal(shelf.items[0]?.parentId, ACCOUNT_SHELF_PREFIX);

	assert.deepEqual(await home.myFiles.createFolder("u1", { parentId: ACCOUNT_SHELF_PREFIX, name: "x" }), { folderId: `${ACCOUNT_SHELF_PREFIX}made-in-root` });
	await home.myFiles.remove("u1", { id: `${ACCOUNT_SHELF_PREFIX}f1`, isFolder: false });
	assert.deepEqual(removed, ["f1"]);
	await assert.rejects(home.myFiles.move("u1", { id: `${ACCOUNT_SHELF_PREFIX}f1`, name: "old.mp4", toFolderId: "uploads/" }), /can't move between/);
	await assert.rejects(home.myFiles.move("u1", { id: "uploads/a.mp4", name: "a.mp4", toFolderId: ACCOUNT_SHELF_PREFIX }), /can't move between/);
	await assert.rejects(home.myFiles.remove("u1", { id: ACCOUNT_SHELF_PREFIX, isFolder: true }), /can't be deleted/);

	// Nothing in account storage: no folder.
	install.myFiles.list = async () => ({ items: [], total: 0, rootFolderId: "", allowed: true });
	assert.equal((await home.myFiles.list("u1", { folderId: "" })).items.length, 1);
});

test("an upload into the Account storage folder goes to account storage, and a fallback lands at its root", async () => {
	const install = installStore();
	const folders: Array<string | null | undefined> = [];
	install.upload = async (_p, request, f) => {
		folders.push(request.folderId);
		assert.equal(request.myFilesHome, true);
		return { url: `https://sb.test/${f.name}`, storageType: "supabase", meta: {}, ledger: { provider: "supabase" as const } };
	};
	const store = own("input");
	const into = await storeAccountFile({ userId: "u1", pathPrefix: "u1/my-files", area: "my-files", folderId: `${ACCOUNT_SHELF_PREFIX}f9`, where: "test" }, file, {
		stores: [install],
		own: { store },
	});
	assert.equal(into.store, "supabase");
	assert.equal(calls.length, 0, "their storage is not tried");
	assert.equal(folders.at(-1), "f9");

	// Their storage refuses: account storage keeps it at its root, where the folder lists it.
	answer = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	const fell = await storeAccountFile({ userId: "u1", pathPrefix: "u1/my-files", area: "my-files", folderId: "trips", where: "test" }, file, {
		stores: [install],
		own: { store },
	});
	assert.equal(fell.store, "supabase");
	assert.equal(folders.at(-1), null);
	// It is still listed in My Files (the shelf), and it is not where they chose: they are told.
	assert.equal(fell.myFilesHome, true);
	assert.equal(fell.myFilesShelf, true);
	assert.equal(fell.fallbackReason, "upload_failed");
	assert.equal(fell.fallbackFrom, destination.label);
	assert.equal(into.fallbackReason, undefined, "an upload they put on the shelf themselves is no fallback");
	assert.match(src("lib/my-files/upload.ts"), /stored\.fallbackReason && \(!stored\.myFilesHome \|\| stored\.myFilesShelf\)/);
});

test("an export saved to My Files with an outputs folder chosen is offered that folder, by a dated name, not the uploads folder", async () => {
	const outputs: OutputDestination = { ...destination, location: { ...destination.location, prefix: "made/" }, label: "s3://my-own-bucket/made/" };
	const install = installStore();
	const { offer, store: id, myFilesHome } = await offerAccountUpload(
		{ ...myFilesRequest, folderId: null, role: "output" },
		{ name: "My video.mp4", contentType: "video/mp4", sizeBytes: 8 },
		{ stores: [install], own: { store: own("output", outputs), label: outputs.label } },
	);
	assert.equal(id, OWN_STORE_ID);
	assert.equal(myFilesHome, undefined, "the outputs folder is not where My Files lists");
	assert.equal(offer.target, "put");
	if (offer.target !== "put") return;
	assert.match(new URL(offer.upload_url).pathname, /^\/made\//);
	assert.doesNotMatch(new URL(offer.upload_url).pathname, /^\/uploads\//);
	assert.equal(offer.fallback_message, undefined);
});

test("an export from the editor follows the outputs folder: the toolbar says the file was made, and both upload routes send it there", () => {
	// The toolbar's export → the one browser uploader → the target route and its fallback route.
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /uploadAndPersistRecording\(\{[^}]*?made: true,/s);
	assert.match(src("packages/actioneditor-editor/services/recording-persist.ts"), /tryUploadToAppStorage\(blob, filename, contentType, opts\.made === true\)/);
	const uploader = src("lib/storage/app-upload.ts");
	assert.match(uploader, /\.\.\.\(options\.made \? \{ made: true \} : \{\}\),/);
	assert.match(uploader, /if \(options\.made\) form\.append\("made", "1"\);/);
	const target = src("app/api/editor/shared-ghl-upload-target/route.ts");
	assert.match(target, /const role = body\.made === true \? await roleForMadeFile\(getServiceSupabase\(\), userId\) : undefined;/);
	assert.match(target, /\.\.\.\(role \? \{ role \} : \{\}\),/);
	assert.match(src("app/api/editor/upload-to-shared-ghl/route.ts"), /made: form\.get\("made"\) === "1",/);
	assert.match(src("lib/my-files/upload.ts"), /const role = params\.made \? await roleForMadeFile\(getServiceSupabase\(\), params\.internalUserId\) : undefined;/);
	// With no outputs folder chosen the role is left out, so the file goes where any upload does.
	assert.match(src("lib/storage/output-destination.ts"), /return \(await loadOutputDestination\(supabase, userId, "output"\)\) \? "output" : undefined;/);
	// An agent's export of the open editor names no saved template, and is offered the outputs folder all the same.
	const presigned = src("lib/upload/presigned.ts");
	assert.match(presigned, /export const EDITOR_EXPORT_LABEL = "editor-export";/);
	assert.match(presigned, /if \(body\.template_id !== EDITOR_EXPORT_LABEL\) \{[\s\S]*?if \(!template\) return respond\(\);/);
	assert.match(src("packages/actioneditor-editor/services/mcp-export-ops.ts"), /await exportAndUpload\(\{\s*exportBlob: exported\.blob,\s*format,\s*templateId: "editor-export",/);
});

test("keep a copy for uploads: a tab's upload is copied to their folder from where it landed", async () => {
	const store = own("input");
	const copied = await copyToUploadsFolder("u1", { name: "clip.mp4", url: "https://cdn.test/clip.mp4" }, {
		own: { store, keepCopy: true },
		read: async () => ({ bytes: new ArrayBuffer(3), contentType: "video/mp4", finalUrl: "https://cdn.test/clip.mp4" }) as never,
	});
	assert.equal(copied, true);
	assert.ok(calls.some((c) => c.method === "PUT" && c.url.includes("my-own-bucket") && c.url.includes("clip.mp4")));
	// Without "keep a copy" (their folder is My Files) nothing is copied.
	assert.equal(await copyToUploadsFolder("u1", { name: "clip.mp4", bytes: new ArrayBuffer(3) }, { own: { store } }), false);
	// A failed copy is false, never an error.
	answer = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	assert.equal(await copyToUploadsFolder("u1", { name: "clip.mp4", bytes: new ArrayBuffer(3) }, { own: { store, keepCopy: true } }), false);
});

test("keep a copy: a file that landed in HighLevel is read from its own file host as given (a checked socket cannot reach it on the live host)", async () => {
	const landed = "https://files.leadconnectorhq.com/file/6b2b2cb92398f67a23b2caa5/export.mp4";
	answer = (url, method) => (method === "GET" && url === landed ? new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "video/mp4" } }) : new Response("", { status: 200 }));
	const copied = await copyToUploadsFolder("u1", { name: "export.mp4", url: landed }, { own: { store: own("output"), keepCopy: true }, role: "output" });
	assert.equal(copied, true);
	assert.ok(calls.some((c) => c.method === "GET" && c.url === landed), "asked with fetch, not a pinned socket");
	assert.ok(calls.some((c) => c.method === "PUT" && c.url.includes("export.mp4")));
});

test("keep a copy for something made: the copy of an export goes to the outputs folder, not the uploads folder", async () => {
	answer = () => new Response("", { status: 200 });
	calls.length = 0;
	const store = own("output");
	const copied = await copyToUploadsFolder("u1", { name: "export.mp4", bytes: new ArrayBuffer(3), contentType: "video/mp4" }, { own: { store, keepCopy: true }, role: "output" });
	assert.equal(copied, true);
	assert.ok(calls.some((c) => c.method === "PUT" && c.url.includes("export.mp4")));
	// The tab says the file was made, and the report's copy asks for that role's folder.
	const tab = src("lib/storage/app-upload.ts");
	assert.equal((tab.match(/\.\.\.\(options\.made \? \{ made: true \} : \{\}\),\n\t\t\t\}\),/g) ?? []).length >= 2, true);
	const route = src("app/api/editor/record-direct-upload/route.ts");
	assert.match(route, /const role = \(made && \(await roleForMadeFile\(getServiceSupabase\(\), userId\)\)\) \|\| "input";\s*await copyToUploadsFolder\(userId, \{[^}]*\}, \{ role \}\);/);
	assert.equal((route.match(/body\.made === true\);/g) ?? []).length, 2);
	assert.match(src("lib/storage/account/index.ts"), /await ownStoreFor\(userId, role\);/);
});

test("the tab's My Files upload route lets the chain find the person's own storage; a retry says only that the upload failed", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../app/api/editor/shared-ghl-upload-target/route.ts", import.meta.url), "utf8");
	const call = src.slice(src.indexOf("offerAccountUpload("), src.indexOf("return Response.json(myFilesTarget("));
	// Found live 2026-12-08: a store list on every call left their own folder out, so uploads went to HighLevel.
	// A retry asks only what may keep the file after a failure (a folder of their own), never a store list.
	assert.match(call, /\.\.\.\(retry \? \{ failedAlready: true \} : \{\}\)/);
	assert.doesNotMatch(call, /\bstores\b/);
});

test("Settings: the uploads form starts from the saved folder and keep-a-copy, so a re-save needs no retyping", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../components/storage-connections.tsx", import.meta.url), "utf8");
	assert.match(src, /useState\(\(\) => savedFields\(initial\)\.prefix\)/);
	assert.match(src, /useState\(initial\?\.keepCopy === true\)/);
	assert.doesNotMatch(src, /setPrefix\(""\)/, "a save no longer empties the required folder field");
	assert.match(src, /onChange=\{\(e\) => pick\(e\.target\.value\)\}/);
});
