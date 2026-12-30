/**
 * Files at HighLevel are deleted here with the location's own token, which opens everybody's files there. A browser, a
 * job's result, a pipeline's entry and an imported template can name any file of any location: none of them may have
 * somebody else's file deleted.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import "./helpers/shared-location";
import { TEMPLATE_THUMBNAIL_KIND } from "../lib/storage/object-ledger";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { callRoute } from "./helpers/route-call";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

process.env.GHL_SHARED_SECRET ||= "upload-record-test-secret";
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

type Row = Record<string, unknown>;
const location = (location_id: string) => ({
	id: `row-${location_id}`,
	connection_id: "conn",
	location_id,
	access_token: `at-${location_id}`,
	refresh_token: "rt",
	token_expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
	is_active: true,
});
/** Two locations with a token each, and the shared one. "eve" is linked to neither. */
const world = (more: Record<string, Row[]> = {}) =>
	fakeTables({
		users: [{ id: "eve", ghl_shared_folder_id: "folder-eve", ghl_shared_folder_checked_at: new Date().toISOString(), ghl_shared_folder_copies: [] }],
		ghl_locations: ["loc-a", "loc-b", SHARED_GHL_LOCATION_ID].map(location),
		storage_objects: [],
		shotstack_templates: [],
		...more,
	});

const realFetch = globalThis.fetch;
/** Answers the database from these tables, and HighLevel with what `folders` has in a folder. Returns what HighLevel was asked, with whose token. */
function play(t: TestContext, db: FakeTables, folders: Record<string, Row[]> = {}): string[] {
	const [warn, error] = [console.warn, console.error];
	t.after(() => {
		globalThis.fetch = realFetch;
		[console.warn, console.error] = [warn, error];
	});
	console.warn = console.error = () => undefined;
	const asked: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.host === "sb.test") return fakeRest(db, request);
		assert.equal(url.host, "services.leadconnectorhq.com");
		asked.push(`${request.method} ${url.pathname} ${request.headers.get("authorization")}`);
		if (url.pathname === "/medias/files") return Response.json({ files: (folders[url.searchParams.get("parentId") ?? ""] ?? []).filter((f) => f.type === url.searchParams.get("type")) });
		return Response.json({});
	}) as typeof fetch;
	return asked;
}

const [own, theirs] = ["a".repeat(24), "b".repeat(24)];
const address = (id: string) => `https://files.leadconnectorhq.com/file/${id}/x.png`;
/** Eve's ledger row for the thumbnail of her template "t". */
const thumbnail = (url: string, ghl_media_id: string, ghl_location_id: string, over: Row = {}) => ({
	id: "row",
	user_id: "eve",
	provider: "ghl",
	store: "highlevel",
	url,
	ghl_media_id,
	ghl_location_id,
	filename: "thumb_t.png",
	kind: TEMPLATE_THUMBNAIL_KIND,
	created_at: "2026-12-31T00:00:00Z",
	deleted_at: null,
	ref: { media_id: ghl_media_id, location_id: ghl_location_id },
	...over,
});

test("a replaced thumbnail is deleted when this server saved it, and never the file that a browser named", async (t) => {
	const { removeReplacedThumbnail } = await import("../lib/template/thumbnail-cleanup");
	const older = "https://assets.cdn.filesafe.space/loc-a/media/thumb.png";
	const before = { created_at: "2026-11-01T00:00:00Z" };
	for (const [what, record, answer] of [
		["the file at the address", thumbnail(address(own), own, "loc-a"), "removed"],
		["another file", thumbnail(address(own), theirs, "loc-b"), "failed"],
		["an address from before they named the file", thumbnail(older, theirs, "loc-a", before), "removed"],
		["the same, for another location", thumbnail(older, theirs, "loc-b", before), "failed"],
		["the same, recorded since", thumbnail(older, theirs, "loc-a"), "failed"],
		["an address elsewhere", thumbnail("https://mine.example/loc-a/thumb.png", theirs, "loc-a", before), "failed"],
		// An imported template can have anybody's file for its thumbnail, which a browser then reports by its true address.
		["a browser's report", thumbnail(address(theirs), theirs, "loc-b", { kind: "asset" }), "not-ours"],
		["a browser's report of a thumbnail", thumbnail(address(theirs), theirs, "loc-b", { kind: "thumbnail" }), "not-ours"],
	] as const) {
		const db = world({ storage_objects: [record] });
		const asked = play(t, db);
		assert.equal(await removeReplacedThumbnail({ userId: "eve", templateId: "t", previousUrl: record.url, newUrl: "new" }, { supabase: db.client as never }), answer, what);
		assert.deepEqual(asked, answer === "removed" ? [`DELETE /medias/${record.ghl_media_id} Bearer at-loc-a`] : [], what);
	}
});

test("a browser's report puts no other file at an address on record, and no kind that only this server gives", async (t) => {
	const { POST: report } = await import("../app/api/editor/record-direct-upload/route");
	const db = world({ storage_objects: [thumbnail(address(own), own, "loc-a")] });
	play(t, db);
	const says = async (body: Row) => (await callRoute(report, "/api/editor/record-direct-upload", { userId: "eve", method: "POST", body })).status;
	assert.equal(await says({ url: address(own), mediaId: theirs, locationId: "loc-b", filename: "thumb_t.png" }), 403);
	for (const [i, [said, recorded]] of [[TEMPLATE_THUMBNAIL_KIND, "asset"], ["trial-output", "asset"], ["thumbnail", "thumbnail"], [undefined, "asset"]].entries()) {
		assert.equal(await says({ url: address(`file-${i}`), mediaId: `file-${i}`, locationId: "loc-a", kind: said }), 200);
		assert.equal(db.tables.storage_objects.find((r) => r.ghl_media_id === `file-${i}`)?.kind, recorded, said);
	}
	// The other ways a browser's kind comes in: an upload to another store, and a workflow step's upload.
	assert.doesNotMatch(readFileSync("app/api/editor/record-direct-upload/route.ts", "utf8"), /\bkind: (?!reportedKind\()/);
	assert.match(readFileSync("lib/upload/presigned.ts", "utf8"), /const kind = typeof body\.kind === "string" && [^?]+\? reportedKind\(body\.kind\)/);
	// Whose the address or the file is cannot be read: the report is not taken.
	const answer = globalThis.fetch;
	for (const asksBy of ["url", "ghl_media_id"]) {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			return request.method === "GET" && new URL(request.url).searchParams.has(asksBy) ? Response.json({ message: "the read broke off" }, { status: 500 }) : answer(request);
		}) as typeof fetch;
		assert.equal(await says({ url: address(own), mediaId: own, locationId: "loc-a" }), 403, asksBy);
	}
});

test("a file named by a job's result, a pipeline or the upload ledger is deleted only in the person's own folder", async (t) => {
	const { highLevelAccountStore } = await import("../integrations/highlevel/storage");
	const { deleteOwnedDocument } = await import("../lib/mcp/tools/sources");
	const { POST: file } = await import("../app/api/ai-content/file-generated/route");
	const db = world({
		mcp_jobs: [own, theirs].map((id) => ({ id: `job-${id}`, user_id: "eve", tool: "editor_generate_image", status: "done", args: {}, result: { kept: [{ url: address(id), ghlMediaId: id, ghlLocationId: SHARED_GHL_LOCATION_ID }] } })),
	});
	const asked = play(t, db, { "folder-eve": [{ _id: own, name: "x.png", type: "file", parentId: "folder-eve" }], "folder-carl": [{ _id: theirs, name: "x.png", type: "file", parentId: "folder-carl" }] });
	const deleted = () => asked.splice(0).filter((a) => a.startsWith("DELETE"));

	// The ledger, as scripts/reconcile-storage-orphans.ts reads it.
	const byRow = async (id: string, location_id: string) => highLevelAccountStore.deleteObject?.({ media_id: id, location_id }, { userId: "eve", url: address(id), kind: "asset", createdAt: "2026-12-31T00:00:00Z" });
	await byRow(own, SHARED_GHL_LOCATION_ID);
	assert.deepEqual(deleted(), [`DELETE /medias/${own} Bearer at-${SHARED_GHL_LOCATION_ID}`]);
	for (const [id, at] of [[theirs, SHARED_GHL_LOCATION_ID], [own, "loc-a"], [theirs, "loc-b"]]) {
		await assert.rejects(byRow(id, at), /may not delete this file/, `${id} ${at}`);
	}
	assert.deepEqual(deleted(), []);

	// A made picture: filing it deletes the file it is copied from, and the tab that ran the job wrote which one that is.
	const files = async (id: string) => ((await callRoute(file, "/api/ai-content/file-generated", { userId: "eve", method: "POST", body: { jobId: `job-${id}`, folderId: "folder-new" } })).json.savedTo as Row).error;
	assert.equal(await files(theirs), "This picture is not in your My Files");
	assert.equal(await files(own), "That folder is not in your My Files");
	// One that this server uploaded a moment ago is not looked for: HighLevel may not list it yet.
	assert.match(readFileSync("lib/mcp/persist-generated.ts", "utf8"), /ghlMediaId: copied\.mediaId,[^}]*justUploaded: true,/);

	// A document that an entry of the person's own pipeline names.
	const supabase = Object.assign(db.client, { rpc: async () => ({ data: 0, error: null }) });
	const drop = (fileId: string) => deleteOwnedDocument({ userId: "eve", supabase } as never, { fileId, url: address(fileId) });
	await assert.rejects(drop(theirs), /not found in My Files/);
	assert.deepEqual(deleted(), []);
	assert.deepEqual(await drop(own), { deleted: true, references: 0 });
	assert.deepEqual(deleted(), [`DELETE /medias/${own} Bearer at-${SHARED_GHL_LOCATION_ID}`]);
});
