/**
 * The files of the site's own pages: what may be uploaded for which field, the folder they are kept in,
 * which pages show a file, and that deleting one a page shows is asked first.
 * HighLevel and the database are stood in for by `fetch`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, beforeEach, test } from "node:test";

const ENV = {
	SUPABASE_URL: "http://db.test",
	PUBLIC_SUPABASE_URL: "http://db.test",
	SUPABASE_SERVICE_ROLE_KEY: "service",
	GHL_SHARED_LOCATION_ID: "LOC",
	GHL_SHARED_SECRET: "test-secret",
	AE_DEV_SITE: "",
	AE_DEV_SITE_KEY: "",
};
Object.assign(process.env, ENV);

type Files = typeof import("../lib/pages/site-files");
type Types = typeof import("../lib/pages/site-file-types");
let files: Files;
let types: Types;
let media: typeof import("../integrations/highlevel/media-list");
let relay: typeof import("../integrations/highlevel/upload-relay");

interface Row {
	id: string;
	name: string;
	type: "folder" | "file";
	parentId: string | null;
	url?: string;
	size?: number;
}
const USER = "11111111-1111-4111-8111-111111111111";
const LOGO = "https://files.leadconnectorhq.com/file/aaaaaaaaaaaaaaaaaaaaaaaa/logo.png";
let library: Row[] = [];
let pages: unknown[] = [];
let layouts: unknown[] = [];
let down = false;
let calls: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = input instanceof Request ? input : new Request(String(input), init);
	const url = new URL(request.url);
	const json = (body: unknown, status = 200) => Response.json(body, { status });
	if (url.host === "db.test") {
		const table = url.pathname.split("/").pop();
		if (table === "ghl_locations") {
			const row = { id: "db-loc", location_id: "LOC", connection_id: "c", is_active: true, access_token: "token", refresh_token: "r", token_expires_at: new Date(Date.now() + 86_400_000).toISOString() };
			return json(request.headers.get("accept")?.includes("object") ? row : [row]);
		}
		return json(table === "pages" ? pages : table === "page_kinds" ? layouts : []);
	}
	calls.push(`${request.method} ${url.pathname}`);
	if (down) return json({ message: "down" }, 503);
	if (request.method === "DELETE") {
		library = library.filter((r) => r.id !== url.pathname.split("/").pop());
		return json({});
	}
	if (url.pathname.endsWith("/medias/folder")) {
		const body = (await request.json()) as { name: string };
		const made: Row = { id: `folder-${library.length}`, name: body.name, type: "folder", parentId: null };
		library.push(made);
		return json(made);
	}
	const parent = url.searchParams.get("parentId") || null;
	const rows = library.filter((r) => r.type === url.searchParams.get("type") && r.parentId === parent);
	return json({ files: Number(url.searchParams.get("offset") ?? 0) > 0 ? [] : rows });
}) as typeof fetch;

before(async () => {
	files = await import("../lib/pages/site-files");
	types = await import("../lib/pages/site-file-types");
	media = await import("../integrations/highlevel/media-list");
	relay = await import("../integrations/highlevel/upload-relay");
});

beforeEach(() => {
	library = [{ id: "someone", name: USER, type: "folder", parentId: null }];
	pages = [];
	layouts = [];
	down = false;
	calls = [];
});

function withLogo() {
	library.push({ id: "site", name: media.SITE_FILES_FOLDER, type: "folder", parentId: null });
	library.push({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: "logo.png", type: "file", parentId: "site", url: LOGO, size: 12 });
	library.push({ id: "private", name: "mine.png", type: "file", parentId: "someone", url: "https://files.leadconnectorhq.com/file/bbbbbbbbbbbbbbbbbbbbbbbb/mine.png" });
}

test("types: what each field takes, and why a file is refused", () => {
	assert.equal(types.siteFileType("A.PNG"), "image");
	assert.equal(types.siteFileType("https://x.test/clip.mp4?v=1"), "video");
	assert.equal(types.siteFileType("kit.pdf"), "other");
	assert.equal(types.uploadProblem({ name: "logo.svg", size: 10 }, "image"), null);
	assert.equal(types.uploadProblem({ name: "kit.pdf", size: 10 }, "any"), null);
	assert.match(types.uploadProblem({ name: "kit.zip", size: 10 }, "any") ?? "", /^kit\.zip can't .*doesn't take \.zip/);
	assert.match(types.uploadProblem({ name: "photo.heic", size: 10 }, "image") ?? "", /isn't a picture browsers show/);
	assert.match(types.uploadProblem({ name: "clip.mov", size: 10 }, "video") ?? "", /MP4 or WebM/);
	assert.match(types.uploadProblem({ name: "a.png", size: 0 }, "image") ?? "", /empty/);
	assert.match(types.uploadProblem({ name: "a.mp4", size: 501 * 1024 * 1024 }, "video") ?? "", /500 MB/);
});

test("names: plain in the address, readable on the page", () => {
	assert.equal(types.storedName("Logo café (dark) 2x.PNG"), "Logo-cafe-dark-2x.png");
	assert.equal(types.storedName("???.png"), "file.png");
	assert.equal(types.titleFromFilename("press-logo_dark.png"), "Press logo dark");
});

test("built-in pictures are files this repository ships", () => {
	for (const file of types.BUILT_IN_FILES) assert.ok(readFileSync(new URL(`../public${file.url}`, import.meta.url)).length > 0, file.url);
});

test("the list: the site's folder alone, with the pages that show each file; looking makes no folder", async () => {
	assert.deepEqual(await files.adminSiteFiles(), { ready: true, files: [] });
	assert.ok(!calls.some((c) => c.startsWith("POST")), "a reader creates nothing");
	withLogo();
	pages = [
		{ kind: "site", slug: "press", language: "all", blocks: [{ props: { items: [{ src: LOGO }] } }], data: {} },
		{ kind: "site", slug: "about", language: "all", blocks: [], data: { image: LOGO } },
		{ kind: "homepage", slug: "", language: "en", blocks: [{ props: { logo: "https://cdn.test/file/aaaaaaaaaaaaaaaaaaaaaaaa/renamed.png" } }], data: null },
		{ kind: "site", slug: "other", language: "all", blocks: [], data: {} },
	];
	const { files: listed } = await files.adminSiteFiles();
	assert.equal(listed.length, 1);
	assert.deepEqual(listed[0].usedOn, ["/press", "/about", "the homepage (English)"]);
});

test("HighLevel down: an error, never an empty list or a second folder", async () => {
	down = true;
	await assert.rejects(files.adminSiteFiles(), /didn't answer/);
	await assert.rejects(files.siteFileUpload({ filename: "a.png", sizeBytes: 5 }, USER), /didn't answer/);
	assert.ok(!calls.some((c) => c.startsWith("POST")));
});

test("an upload's ticket is for the site's folder and this file's size; two at once make one folder", async () => {
	const [one, two] = await Promise.all([
		files.siteFileUpload({ filename: "My logo.png", sizeBytes: 5 }, USER),
		files.siteFileUpload({ filename: "b.png", sizeBytes: 6 }, USER),
	]);
	const made = library.filter((r) => r.name === media.SITE_FILES_FOLDER);
	assert.equal(made.length, 1);
	assert.equal(one.name, "My-logo.png");
	const ticket = relay.readGhlUploadTicket(new URL(one.upload_url, "http://x").searchParams.get("ticket"));
	assert.deepEqual(ticket, { userId: USER, locationId: "LOC", folderId: made[0].id, maxBytes: 5 });
	assert.ok(!one.upload_url.includes("token") && two.upload_url.startsWith("/api/ghl/media/upload?"));
	await assert.rejects(files.siteFileUpload({ filename: "kit.zip", sizeBytes: 5 }, USER), /doesn't take \.zip/);
	await assert.rejects(files.siteFileUpload({ filename: "a.png" }, USER), /empty/);
});

test("deleting: only the site's own files, and one a page shows only when told to", async () => {
	withLogo();
	assert.equal(await files.deleteSiteFile("private", true), false, "someone's own file is not the site's");
	layouts = [{ id: "member", layout: [{ props: { src: LOGO } }] }];
	await assert.rejects(files.deleteSiteFile("aaaaaaaaaaaaaaaaaaaaaaaa", false), (e: Error & { usedOn?: string[] }) => {
		assert.deepEqual(e.usedOn, ["the starting layout of Member page"]);
		return true;
	});
	assert.equal(await files.deleteSiteFile("aaaaaaaaaaaaaaaaaaaaaaaa", true), true);
	assert.deepEqual(library.filter((r) => r.type === "file").map((r) => r.id), ["private"]);
});

test("a site without HighLevel: no files and no uploads, said plainly", async () => {
	process.env.GHL_SHARED_LOCATION_ID = "";
	try {
		assert.deepEqual(await files.adminSiteFiles(), { ready: false, files: [] });
		await assert.rejects(files.siteFileUpload({ filename: "a.png", sizeBytes: 5 }, USER), /Paste an address/);
	} finally {
		process.env.GHL_SHARED_LOCATION_ID = "LOC";
	}
});

test("nobody's My Files lists the site's folder", () => {
	assert.equal(media.isForeignSharedRootName(media.SITE_FILES_FOLDER), true);
	assert.equal(media.isForeignSharedRootName("Site files"), false);
});
