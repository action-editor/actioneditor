/**
 * The recorder opens in its own window and picks where its own takes land.
 *
 * Three things make that real rather than decorative.
 *
 * It has to open without destroying the editor. Whop's `openExternalUrl` is
 * documented as closing the embedded app and navigating away, so reaching for it
 * first took the editor down with it; a popup is what keeps the editor alive and
 * keeps the `window.opener` channel the recording streams back over.
 *
 * It has to be able to browse at all: the tab can be one where nobody is signed
 * in, and a recorder link signs nobody in, so the source routes accept the signed
 * token the page already carries. Those routes and no others: whoever holds the
 * link can save a take, not use the account.
 *
 * And the choice has to survive the hand-off. There are two save paths — the
 * standalone tab uploads the take itself, while a popup streams to the editor and
 * the *editor* uploads. If only the first honoured the picker, the common desktop
 * case would quietly file every recording wherever the editor was last pointed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { signSessionCookie } from "../lib/ghl/sso";
import { mintRecorderToken } from "../lib/recorder/auth";
import { RECORDER_TOKEN_HEADER, recorderRequestUser } from "../lib/recorder/request-user";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "recorder-destination-test-secret";
process.env.GHL_SHARED_LOCATION_ID ||= "testSharedLocation01";
process.env.FILE_INDEX_READ = "1";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const ANA = "user-ana";
const BEN = "user-ben";
/** What a recorder opened from Ana's link sends, in a browser where nobody is signed in. */
const anasLink = () => ({ [RECORDER_TOKEN_HEADER]: mintRecorderToken({ userId: ANA }) });

test("the recorder opens in a window instead of replacing the app", () => {
	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");

	// Minting the token is a fetch. A window.open after that await has lost the
	// user gesture and gets blocked, so the window is claimed on the click and
	// navigated once the URL exists.
	const start = panel.indexOf("const handleOpenRecorder");
	const handler = panel.slice(
		start,
		panel.indexOf("}, [enabledModes, isPopupOpen", start),
	);
	assert.ok(
		handler.indexOf("openRecorderPopup()") <
			handler.indexOf("await buildRecorderUrl"),
		"the window is opened before the token fetch, while the click still counts",
	);
	assert.ok(
		/win\.location\.replace\(url\)/.test(handler),
		"and navigated once the URL is known",
	);
	assert.ok(
		/window\.open\(\s*"about:blank"/.test(panel),
		"the placeholder is blank rather than the final URL",
	);

	// There is no Whop app to hand the URL to any more: a blocked popup is the end.
	assert.ok(!/tryOpenExternal\(/.test(handler), "no fallback that navigates the app away");
	assert.ok(
		/t\("popupBlocked"\)/.test(panel) &&
			/Allow pop-ups for this site/.test(read("lib/i18n/messages/en/pipelineSources.json")),
		"a total failure tells the user why",
	);
});

test("the recorder can open every place a take can go, and upload there, with its link alone", () => {
	// One list, because a picker that offers a location it cannot open is worse
	// than one that never offered it.
	const routes = [
		"app/api/ghl/locations/mine/route.ts",
		"integrations/highlevel/routes/media/browse.ts",
		"integrations/highlevel/routes/media/browse-shared.ts",
		"integrations/highlevel/routes/media/create-folder.ts",
		"integrations/highlevel/routes/media/upload-target.ts",
		"app/api/editor/shared-ghl-upload-target/route.ts",
		"app/api/editor/record-direct-upload/route.ts",
	];
	for (const route of routes) {
		assert.ok(
			/resolveRecorderRequestUser\(request\)/.test(read(route)),
			`${route} resolves the recorder's user`,
		);
	}

	const folders = read("lib/library-media/folders.ts");
	assert.ok(
		folders.match(/ownsLibrary\(supabase, userId, projectId\)/g)?.length === 2,
		"listing and creating a library folder are for the library's owner only",
	);
});

test("a link is for the account it was made for, whoever the browser is signed in as", () => {
	const link = mintRecorderToken({ userId: ANA });
	const ended = mintRecorderToken({ userId: ANA, ttlMs: -1000 });
	const ana = signSessionCookie(ANA);
	const ben = signSessionCookie(BEN);
	const cases: Array<[string, { token?: string; cookie?: string }, string | null]> = [
		["a link where nobody is signed in", { token: link }, ANA],
		["a link where somebody else is signed in", { token: link, cookie: ben }, ANA],
		["no link: the sign-in, as on every other page", { cookie: ben }, BEN],
		["no link and nobody signed in", {}, null],
		["a link past its end", { token: ended }, null],
		["past its end, where somebody else is signed in", { token: ended, cookie: ben }, null],
		["past its end, where its own account is signed in: a take that ran long", { token: ended, cookie: ana }, ANA],
		["a token this site did not sign", { token: `${link}x`, cookie: ana }, null],
		["a session cookie sent as a link", { token: ana }, null],
	];
	for (const [what, input, who] of cases) assert.equal(recorderRequestUser(input), who, what);
});

test("a take is filed in the library of the link's account, not of whoever is signed in in that browser", async () => {
	const tables: Record<string, DbRow[]> = {
		users: [
			{ id: ANA, library_id: "library-ana" },
			{ id: BEN, library_id: "library-ben" },
		],
		library_items: [],
	};
	restDatabase(tables);
	const { POST } = await import("../app/api/library/media/route");
	const take = { source: "ghl", source_id: "take-1", name: "webcam-recording.webm", media_type: "video", url: "https://cdn.test/take-1.webm" };
	const file = (userId?: string, headers?: Record<string, string>) => callRoute(POST, "/api/library/media", { method: "POST", body: take, userId, headers });

	assert.equal((await file(undefined, anasLink())).status, 201, "nobody signed in");
	assert.equal((await file(BEN, anasLink())).status, 201, "Ben signed in");
	assert.equal((await file(BEN)).status, 201, "Ben's own page, with no link");
	assert.deepEqual(
		tables.library_items.map((row) => [row.library_id, row.user_id]),
		[
			["library-ana", ANA],
			["library-ana", ANA],
			["library-ben", BEN],
		],
	);
	assert.equal((await file()).status, 401, "no link and nobody signed in");
});

test("a link is nobody to every route its page does not use", async () => {
	const users = [{ id: ANA, library_id: "library-ana" }];
	const linkId = "0f0e0d0c-0b0a-4908-8706-050403020100";
	const item = { location_id: "someLocation", media_id: "m1", name: "a.mp4" };
	const library = await import("../app/api/library/media/route");
	const libraryFolders = await import("../app/api/library/media/folders/route");
	const libraryItem = await import("../app/api/library/media/[itemId]/route");
	const shareLinks = await import("../app/api/share-links/route");
	const shareLinkFiles = await import("../app/api/share-links/files/route");
	const transcripts = await import("../app/api/external-transcripts/route");
	const remove = await import("../integrations/highlevel/routes/media/delete");
	const move = await import("../integrations/highlevel/routes/media/move");
	const invoke = await import("../app/api/mcp/invoke/route");

	const calls: Array<[string, unknown, string, { method?: string; body?: unknown; params?: Record<string, string> }]> = [
		["run a tool", invoke.POST, "/api/mcp/invoke", { method: "POST", body: { tool: "no_such_tool" } }],
		["list the library", library.GET, "/api/library/media", {}],
		["rename a library item", libraryItem.PATCH, "/api/library/media/i1", { method: "PATCH", body: { name: "x" }, params: { itemId: "i1" } }],
		["delete a library item", libraryItem.DELETE, "/api/library/media/i1", { method: "DELETE", params: { itemId: "i1" } }],
		["list library folders", libraryFolders.GET, "/api/library/media/folders", {}],
		["make a library folder", libraryFolders.POST, "/api/library/media/folders", { method: "POST", body: { name: "x" } }],
		["delete a file", remove.POST, "/api/ghl/media/delete", { method: "POST", body: item }],
		["move a file", move.POST, "/api/ghl/media/move", { method: "POST", body: item }],
		["list shared links", shareLinks.GET, "/api/share-links", {}],
		["add a shared link", shareLinks.POST, "/api/share-links", { method: "POST", body: {} }],
		["remove a shared link", shareLinks.DELETE, `/api/share-links?id=${linkId}`, { method: "DELETE" }],
		["list a shared link's files", shareLinkFiles.GET, `/api/share-links/files?id=${linkId}`, {}],
		["read transcripts", transcripts.GET, "/api/external-transcripts?provider=SharedStorage&fileIds=take-1", {}],
	];
	for (const [what, handler, path, init] of calls) {
		restDatabase({ users: users.map((row) => ({ ...row })) });
		assert.equal((await callRoute(handler, path, { ...init, headers: anasLink() })).status, 401, `${what}, with the link`);
		// The same call from Ana's own sign-in is let in, whatever the route then says of an empty account.
		restDatabase({ users: users.map((row) => ({ ...row })) });
		assert.notEqual((await callRoute(handler, path, { ...init, userId: ANA })).status, 401, `${what}, signed in`);
	}
});

test("a link's folder picker is shown folders, and none of the files beside them", async () => {
	const now = new Date().toISOString();
	const shared = process.env.GHL_SHARED_LOCATION_ID as string;
	const token = { is_active: true, access_token: "t", token_expires_at: new Date(Date.now() + 86_400_000).toISOString() };
	// Ana's connected HighLevel location and her My Files, each with one folder and one file, listed a moment ago.
	const places = [
		{ user_id: "", provider: "HighLevel", location_id: "anasLocation", folder: "__root__" },
		{ user_id: ANA, provider: "SharedStorage", location_id: shared, folder: "anas-root" },
	];
	const { LOCATION_INDEX_USER } = await import("../lib/storage/provider-file-index");
	places[0].user_id = LOCATION_INDEX_USER;
	restDatabase({
		users: [{ id: ANA, ghl_shared_folder_id: "anas-root", ghl_shared_folder_checked_at: now, ghl_shared_folder_copies: [] }],
		ghl_connections: [{ id: "c1", company_id: "loc:anasLocation", user_id: ANA, user_type: "Location", access_token: "t" }],
		ghl_connection_users: [{ user_id: ANA, connection_id: "c1" }],
		ghl_locations: [
			{ id: "row-1", location_id: "anasLocation", connection_id: "c1", ...token },
			{ id: "row-2", location_id: shared, connection_id: null, ...token },
		],
		provider_folder_listings: places.map(({ folder, ...place }) => ({ ...place, folder_id: folder, listed_at: now })),
		provider_file_index: places.flatMap(({ folder, ...place }) => [
			{ ...place, parent_id: folder, file_id: `${place.provider}-folder`, type: "folder", name: "Ads", url: "" },
			{ ...place, parent_id: folder, file_id: `${place.provider}-file`, type: "file", name: "contract.mp4", url: "https://cdn.test/contract.mp4" },
		]),
	});
	const { GET: location } = await import("../integrations/highlevel/routes/media/browse");
	const { GET: myFiles } = await import("../integrations/highlevel/routes/media/browse-shared");
	for (const [handler, path, provider] of [
		// Asking for the files by name changes nothing.
		[location, "/api/ghl/media/browse?location_id=anasLocation&type=file", "HighLevel"],
		[location, "/api/ghl/media/browse?location_id=anasLocation", "HighLevel"],
		[myFiles, "/api/ghl/media/browse-shared", "SharedStorage"],
	] as const) {
		const linked = await callRoute(handler, path, { headers: anasLink() });
		assert.equal(linked.status, 200, path);
		assert.deepEqual((linked.json.items as DbRow[]).map((it) => [it.type, it.id]), [["folder", `${provider}-folder`]], path);
		// The picker reads pages until the totals say it has everything.
		assert.deepEqual([linked.json.total, linked.json.has_more], [1, false], path);
		if (path.endsWith("type=file")) continue;
		const signedIn = await callRoute(handler, path, { userId: ANA });
		assert.deepEqual((signedIn.json.items as DbRow[]).map((it) => it.type), ["folder", "file"], `${path}, signed in`);
		assert.equal(signedIn.json.total, 2);
	}
});

test("a link registers the parts of its own long take, and writes nothing else about a file", async () => {
	// The upload just put both parts in Ana's My Files (the ledger row is written by record-direct-upload).
	const ledger = ["take-1", "take-2"].map((id) => ({ user_id: ANA, provider: "ghl", ghl_media_id: id, ghl_location_id: null, url: `https://cdn.test/${id}.webm` }));
	const tables: Record<string, DbRow[]> = { storage_objects: ledger, external_media_transcripts: [] };
	restDatabase(tables);
	const { PATCH } = await import("../app/api/external-transcripts/route");
	const save = (body: unknown, headers: Record<string, string> = anasLink(), userId?: string) =>
		callRoute(PATCH, "/api/external-transcripts", { method: "PATCH", body, headers, userId });

	// What lib/upload/chunked.ts registerPartsManifest sends, taken from its own request.
	const { registerPartsManifest } = await import("../lib/upload/chunked");
	const { setApiAuthHeaders } = await import("../lib/auth/api-headers");
	const database = globalThis.fetch;
	const sent: RequestInit[] = [];
	globalThis.fetch = (async (_url: string, init: RequestInit) => {
		sent.push(init);
		return new Response("{}");
	}) as typeof fetch;
	setApiAuthHeaders(anasLink());
	await registerPartsManifest("SharedStorage", {
		logicalFileId: "take-1",
		filename: "screen-recording.webm",
		totalDurationSec: 7000,
		parts: [
			{ index: 0, fileId: "take-1", startSec: 0, durationSec: 3600, sizeBytes: 400_000_000 },
			{ index: 1, fileId: "take-2", startSec: 3420, durationSec: 3580, sizeBytes: 390_000_000 },
		] as never,
	});
	setApiAuthHeaders({});
	globalThis.fetch = database;
	const headers = new Headers(sent[0].headers);
	assert.ok(headers.get(RECORDER_TOKEN_HEADER), "the parts are registered with the link");
	const manifest = JSON.parse(String(sent[0].body)) as DbRow;

	const saved = await save(manifest, Object.fromEntries(headers));
	assert.equal(saved.status, 200, JSON.stringify(saved.json));
	assert.equal(tables.external_media_transcripts.length, 1);
	const [row] = tables.external_media_transcripts;
	assert.deepEqual([row.provider_file_id, row.created_by, row.parts_json], ["take-1", ANA, manifest.parts]);

	const before = JSON.stringify(tables.external_media_transcripts);
	for (const more of [
		{ status: "done", transcript: { text: "words nobody said" } },
		{ status: "error", error: "x" },
		{ clipAnalysis: [], clipAnalysisStatus: "done" },
		{ visionFrames: [] },
		{ sourceId: "someLocation" },
	]) {
		const refused = await save({ ...manifest, ...more });
		assert.equal(refused.status, 403, JSON.stringify(more));
	}
	assert.equal((await save(manifest, {})).status, 401, "no link and nobody signed in");
	assert.equal(JSON.stringify(tables.external_media_transcripts), before, "none of them was written");
	// A signed-in tab saves the rest of a file's transcript here as before.
	assert.equal((await save({ ...manifest, status: "processing", transcript: { text: "words" } }, {}, ANA)).status, 200);
	assert.equal(tables.external_media_transcripts.at(-1)?.transcript_text, "words");
});

test("the picker offers sources and folders, not projects", () => {
	const picker = read("app/(embeds)/recorder/destination-picker.tsx");

	// Reusing the editor's browse helpers is the point: a folder made here is the
	// folder the editor shows, rather than a second parallel notion of location.
	for (const fn of [
		"loadLibrarySources",
		"listSourceItems",
		"createLibraryFolder",
	]) {
		assert.ok(
			new RegExp(`\\b${fn}\\b`).test(picker),
			`the picker browses through ${fn}`,
		);
	}
	assert.ok(
		!/api\/user\/projects/.test(picker),
		"and no longer lists projects, which only ever moved a catalogue row",
	);

	// The root id comes from the shared helper rather than being assumed empty.
	assert.ok(
		/rootFolderId\(src\.provider\)/.test(picker),
		"each source's root is asked for, not assumed",
	);

	// Creating a folder should leave you inside it — going to make one and then
	// having to find it is the friction this exists to remove.
	assert.ok(
		/setPath\(next\)/.test(picker) &&
			/const next = \[\.\.\.path, \{ id: made\.id, name: made\.name \}\]/.test(
				picker,
			),
		"a new folder is stepped into once created",
	);

	// The folder on screen is the save target. Waiting for a confirm click is
	// how a take still went to the previous root after the user had already
	// opened the folder they wanted.
	assert.equal(
		picker.match(/onChange\(destinationFrom\(/g)?.length,
		5,
		"opening a location, a folder, a crumb, a new folder, and Done all write the destination",
	);

	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/provider: "SharedStorage"[\s\S]{0,200}folderId: ""/.test(
			read("app/(embeds)/recorder/destination-picker.tsx"),
		),
		"the default is the App Storage root, where takes already went",
	);
	assert.ok(
		/\{!forClone && !guest && \(\s*<DestinationPicker/.test(page),
		"the picker is hidden for a voice-clone link, whose sample is never filed, and for a guest, who has no library",
	);
});

test("the token reaches the shared browse and upload helpers", () => {
	// Those helpers are the editor's, and fetch first-party routes. Threading a
	// token through all of them would touch a dozen signatures no other caller
	// needs, so the page registers it once.
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/setApiAuthHeaders\(token \? \{ \[RECORDER_TOKEN_HEADER\]: token \} : \{\}\)/.test(
			page,
		),
		"the recorder registers its token on mount",
	);

	const browse = read("packages/actioneditor-editor/editor/library-source-browse.ts");
	assert.equal(
		browse.match(/apiAuthHeaders\(\)/g)?.length,
		2,
		"every browse fetch carries whatever was registered",
	);

	const upload = read(
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	);
	for (const route of [
		"/api/editor/shared-ghl-upload-target",
		"/api/ghl/media/upload-target",
		"/api/ghl/media/create-folder",
	]) {
		const at = upload.indexOf(route);
		assert.ok(at > 0, `${route} is called from the uploader`);
		assert.ok(
			/apiAuthHeaders\(\)/.test(upload.slice(at, at + 260)),
			`${route} is called with the registered headers`,
		);
	}

	// Every other page registers nothing and authenticates by cookie as before.
	assert.ok(
		/let headers: Record<string, string> = \{\};/.test(
			read("lib/auth/api-headers.ts"),
		),
		"the default is empty, so no other caller changes behaviour",
	);
});

test("a My Files folder is uploaded to My Files, not a connected HighLevel location", () => {
	// The picker browses `/api/ghl/media/browse-shared`. The uploader must mint
	// that same location — otherwise parentId is a shared-location folder id
	// posted to the user's HighLevel account, and the take never shows.
	const upload = read(
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	);
	const sharedAt = upload.indexOf('provider === "SharedStorage"');
	assert.ok(sharedAt > 0, "SharedStorage has its own upload path");
	assert.ok(
		upload
			.slice(sharedAt, sharedAt + 500)
			.includes("/api/editor/shared-ghl-upload-target"),
		"My Files uses the shared upload-target mint",
	);
	assert.ok(
		!/resolveUserGhlLocation/.test(
			read("app/api/editor/shared-ghl-upload-target/route.ts"),
		),
		"and that mint stays on the shared location",
	);
});

test("the standalone tab uploads into the chosen folder", () => {
	const page = read("app/(embeds)/recorder/page.tsx");

	// This is the part that was purely cosmetic before: the bytes went to the My
	// Files root no matter what the picker said.
	assert.ok(
		/uploadToSource\(\{\s*provider: dest\.provider,\s*sourceId: dest\.sourceId,\s*parentFolderId: dest\.folderId,/.test(
			page,
		),
		"the upload targets the picked source and folder",
	);
	assert.ok(
		!/uploadToAppStorage/.test(page),
		"and not App Storage unconditionally",
	);

	// The project row is a separate thing, from the signed link, and still written.
	assert.ok(
		/const filing = projectFilingRef\.current;/.test(page),
		"project filing comes from the link's claims",
	);
	assert.ok(
		!/destinationRef\.current[\s\S]{0,40}projectId/.test(page),
		"and is not confused with the save destination",
	);
});

test("a recording the editor refuses is not announced as added, and a take that streamed in is still uploaded", () => {
	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");
	// An import answers that it was refused, for a full disk or another template opened meanwhile. It does not throw.
	const adding = panel.split(/= await importMedia\(/).slice(1);
	assert.equal(adding.length, 2, "takes the recorder saved, and takes that stream in from its window");
	for (const after of adding) {
		const refused = after.search(/if \(!\w+\.success\) throw new Error\(/);
		assert.ok(refused > 0 && refused < after.indexOf("toast.success("), "asked before it is announced");
		assert.ok(refused < after.indexOf("toast.error("), "and said");
	}
	const refused = adding[1].indexOf(".success) throw");
	assert.ok(adding[1].indexOf("takes.push(") < refused, "the take can still be downloaded");
	assert.ok(adding[1].indexOf("uploadAndPersistRecording({") < refused, "and goes to the folder picked for it");
});

test("the popup path hands the folder to the editor that uploads", () => {
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/type: "stream-init",\s*destination: \{\s*provider: dest\.provider,\s*sourceId: dest\.sourceId,\s*folderId: dest\.folderId,/.test(
			page,
		),
		"the recorder announces the destination when recording starts",
	);

	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");
	assert.ok(
		/dest\?\.provider && dest\.sourceId/.test(panel),
		"the editor captures it from stream-init",
	);
	assert.ok(
		/sourceDestination: destinationRef\.current,/.test(panel),
		"and passes it to the uploader",
	);

	const persist = read("packages/actioneditor-editor/services/recording-persist.ts");
	// The store's storage destinations are a standing "copy everything I record
	// to these accounts" preference. An explicit folder the user just picked has
	// to replace that, not add to it, or the take lands somewhere unasked-for.
	assert.ok(
		/const destinations = opts\.sourceDestination\s*\?\s*\[\]/.test(persist),
		"an explicit destination replaces the fan-out rather than joining it",
	);
});
