/**
 * A serverless function has a request body limit far below the size of the media
 * this app produces, so any upload that POSTs its bytes to one is capped — a large
 * recording simply cannot land that way. These tests pin the two properties that
 * keep that from creeping back: the browser talks to HighLevel directly, and the
 * function route is only ever a fallback.
 *
 * They also pin the bookkeeping that going direct puts at risk. The proxy route
 * recorded the storage ledger server-side because it held the file id; a direct
 * upload has to report that id itself, or the object exists with nothing in our
 * records pointing at it and the reconcile pass can never clean it up.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	MAX_CLONE_SAMPLE_BYTES,
	uploadToAppStorage,
} from "../lib/storage/app-upload";
import { sampleFile } from "../lib/source/bundle/fingerprint";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const TARGET_URL = "/api/editor/shared-ghl-upload-target";
const PROXY_URL = "/api/editor/upload-to-shared-ghl";
const LEDGER_URL = "/api/editor/record-direct-upload";
// Our own relay: the browser is never given HighLevel's address or a token.
const GHL_UPLOAD = "/api/ghl/media/upload";

interface Call {
	url: string;
	body: unknown;
	headers: Record<string, string>;
}

/**
 * Stand in for the network. `routes` maps a URL substring to a response; anything
 * unmatched 500s, so a path the helper was not supposed to touch shows up as a
 * failure rather than passing silently.
 */
function stubFetch(routes: Record<string, () => Response>): {
	calls: Call[];
	restore: () => void;
} {
	const calls: Call[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		calls.push({
			url,
			body: init?.body,
			headers: (init?.headers as Record<string, string>) ?? {},
		});
		for (const [match, respond] of Object.entries(routes)) {
			if (url.includes(match)) return respond();
		}
		return new Response("unexpected route", { status: 500 });
	}) as typeof fetch;
	return { calls, restore: () => (globalThis.fetch = original) };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

const target = () =>
	json({
		upload_url: `${GHL_UPLOAD}?ticket=t`,
		folder_id: "folder-1",
		location_id: "loc-1",
	});

const blob = (bytes = 1024, type = "video/mp4") =>
	new Blob([new Uint8Array(bytes)], { type });

/** Wait out the fire-and-forget ledger POST, which callers deliberately don't await. */
const settle = () => new Promise((r) => setTimeout(r, 0));

test("the bytes go to the relay as the request's body, with no HighLevel credential", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => json({ url: "https://cdn/x.mp4", fileId: "f1" }),
		[LEDGER_URL]: () => json({ ok: true }),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(),
			filename: "x.mp4",
		});
		await settle();

		assert.equal(result.url, "https://cdn/x.mp4");
		assert.equal(result.mediaId, "f1");
		assert.equal(result.viaProxy, false, "the direct path was used");
		const sent = calls.find((c) => c.url.includes(GHL_UPLOAD));
		assert.ok(sent, "the file's bytes were POSTed to the relay");
		assert.ok(sent.body instanceof Blob, "as the body itself, which the server streams on (no form to parse)");
		const query = new URL(sent.url, "https://site.test").searchParams;
		assert.equal(query.get("ticket"), "t", "the target's ticket is the credential");
		assert.equal(query.get("filename"), "x.mp4");
		assert.match(query.get("name") ?? "", /^\d+_x\.mp4$/);
		assert.equal(query.get("size"), "1024");
		assert.ok(!("Authorization" in sent.headers), "no token is sent: the tab has none");
		assert.ok(!calls.some((c) => /leadconnectorhq/.test(c.url)), "and nothing goes to HighLevel from the tab");
		assert.ok(
			!calls.some((c) => c.url.includes(PROXY_URL)),
			"and the form-parsing route was never touched",
		);
	} finally {
		restore();
	}
});

test("the upload is recorded with what a later delete needs", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => json({ url: "https://cdn/x.mp4", fileId: "f1" }),
		[LEDGER_URL]: () => json({ ok: true }),
	});
	try {
		await uploadToAppStorage({
			blob: blob(4096),
			filename: "x.mp4",
			kind: "recording",
		});
		await settle();

		const ledger = calls.find((c) => c.url.includes(LEDGER_URL));
		assert.ok(ledger, "the direct upload reported itself");
		const body = JSON.parse(String(ledger.body)) as Record<string, unknown>;
		// A URL alone cannot be deleted: HighLevel deletes by file id, scoped to a
		// location. Both have to survive the trip.
		assert.equal(body.mediaId, "f1");
		assert.equal(body.locationId, "loc-1");
		assert.equal(body.url, "https://cdn/x.mp4");
		assert.equal(body.sizeBytes, 4096);
		assert.equal(body.kind, "recording");
	} finally {
		restore();
	}
});

test("the recorded upload carries the file's size and sampled fingerprint", async () => {
	// The server keeps them on the file's identity,
	// so the same bytes stored again
	// can later be recognised. Measured here, where the bytes are.
	const bytes = new Uint8Array(3 * 1024 * 1024 + 5);
	for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 253;
	const file = new Blob([bytes], { type: "video/mp4" });
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => json({ url: "https://cdn/x.mp4", fileId: "f1" }),
		[LEDGER_URL]: () => json({ ok: true }),
	});
	try {
		await uploadToAppStorage({ blob: file, filename: "x.mp4" });
		await settle();
		const ledger = calls.find((c) => c.url.includes(LEDGER_URL));
		assert.ok(ledger);
		const body = JSON.parse(String(ledger.body)) as Record<string, unknown>;
		const expected = await sampleFile(file);
		assert.ok(expected);
		assert.deepEqual(body.sampled, expected);
		assert.match(String((body.sampled as { fingerprint: string }).fingerprint), /^[0-9a-f]{32}$/);
	} finally {
		restore();
	}
});

test("a ledger failure does not fail an upload that worked", async () => {
	const { restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => json({ url: "https://cdn/x.mp4", fileId: "f1" }),
		[LEDGER_URL]: () => json({ error: "down" }, 500),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(),
			filename: "x.mp4",
		});
		await settle();
		assert.equal(result.url, "https://cdn/x.mp4");
	} finally {
		restore();
	}
});

test("an unauthorized target falls back to the route", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: () => json({ error: "Unauthorized" }, 401),
		[PROXY_URL]: () => json({ url: "https://cdn/y.mp4", mediaId: "f2" }),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(),
			filename: "y.mp4",
		});
		assert.equal(result.url, "https://cdn/y.mp4");
		assert.equal(result.viaProxy, true);
		assert.ok(
			!calls.some((c) => c.url.includes(GHL_UPLOAD)),
			"no direct attempt was made without credentials",
		);
	} finally {
		restore();
	}
});

test("a rejected direct upload falls back to the route", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => new Response("nope", { status: 500 }),
		[PROXY_URL]: () => json({ url: "https://cdn/y.mp4" }),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(),
			filename: "y.mp4",
		});
		assert.equal(result.viaProxy, true, "the fallback carried it");
		assert.equal(
			calls.filter((c) => c.url.includes(GHL_UPLOAD)).length,
			1,
			"the direct attempt was made once, not retried",
		);
	} finally {
		restore();
	}
});

test("a stored file with no URL is not uploaded a second time", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		// HighLevel accepts the bytes and names no URL. The file exists.
		[GHL_UPLOAD]: () => json({ fileId: "f3" }),
		[PROXY_URL]: () => json({ url: "https://cdn/dupe.mp4" }),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(),
			filename: "z.mp4",
		});
		assert.equal(result.mediaId, "f3");
		assert.equal(result.url, "", "the caller is told there is no URL");
		assert.ok(
			!calls.some((c) => c.url.includes(PROXY_URL)),
			"and the bytes were not sent again, which would duplicate the file",
		);
	} finally {
		restore();
	}
});

test("the caps on a voice-clone sample survive skipping the route", async () => {
	const { calls, restore } = stubFetch({ [TARGET_URL]: target });
	try {
		// The route enforced these server-side. The direct path never reaches it, so
		// the rules have to be applied before anything is sent.
		await assert.rejects(
			uploadToAppStorage({
				blob: blob(MAX_CLONE_SAMPLE_BYTES + 1, "audio/wav"),
				filename: "s.wav",
				purpose: "clone-sample",
			}),
			/too large/i,
		);
		await assert.rejects(
			uploadToAppStorage({
				blob: blob(1024, "video/mp4"),
				filename: "s.mp4",
				purpose: "clone-sample",
			}),
			/must be audio/i,
		);
		assert.equal(calls.length, 0, "neither one was sent anywhere");
	} finally {
		restore();
	}
});

test("an empty file is refused before any request", async () => {
	const { calls, restore } = stubFetch({ [TARGET_URL]: target });
	try {
		await assert.rejects(
			uploadToAppStorage({ blob: new Blob([]), filename: "empty.mp4" }),
			/empty/i,
		);
		assert.equal(calls.length, 0);
	} finally {
		restore();
	}
});

test("the recorder's token is what authorizes it, in both directions", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: target,
		[GHL_UPLOAD]: () => json({ url: "https://cdn/r.webm", fileId: "f4" }),
		[LEDGER_URL]: () => json({ ok: true }),
	});
	try {
		await uploadToAppStorage({
			blob: blob(),
			filename: "r.webm",
			recorderToken: "signed-token",
			kind: "recording",
		});
		await settle();

		// The standalone recorder can open in Safari via the Whop iOS pop-out, where
		// the first-party cookie may not persist. The token is its only credential,
		// so both server hops need it.
		for (const url of [TARGET_URL, LEDGER_URL]) {
			const call = calls.find((c) => c.url.includes(url));
			assert.ok(call, `${url} was called`);
			assert.equal(call.headers["x-recorder-token"], "signed-token");
		}
	} finally {
		restore();
	}
});

test("a caller can point the fallback at its own surface's route", async () => {
	const { calls, restore } = stubFetch({
		[TARGET_URL]: () => json({ error: "Unauthorized" }, 401),
		"/api/ghl/shotstack-templates/upload-image": () =>
			json({ url: "https://cdn/g.png" }),
	});
	try {
		const result = await uploadToAppStorage({
			blob: blob(512, "image/png"),
			filename: "g.png",
			proxyUrl: "/api/ghl/shotstack-templates/upload-image",
		});
		assert.equal(result.url, "https://cdn/g.png");
		assert.ok(
			!calls.some((c) => c.url.includes(PROXY_URL)),
			"the Whop route, which would 401 on a GHL surface, was not used",
		);
	} finally {
		restore();
	}
});

// ── The call sites ──────────────────────────────────────────────────────────

/**
 * Every place a file leaves the browser. The route may appear as a *string* (a
 * configured fallback URL) but must not be fetched with a file body outside the
 * shared helper, which is the one place allowed to use it as a fallback.
 */
const CALL_SITES = [
	"lib/tts/upload-clone-sample.ts",
	"lib/editor/export-bridge.ts",
	"app/(embeds)/recorder/page.tsx",
	"packages/actioneditor-editor/services/recording-persist.ts",
	"packages/actioneditor-editor/editor/inspector/PresenterSetupFields.tsx",
	"packages/actioneditor-editor/editor/generate/MergeDataTable.tsx",
];

/**
 * The two shared helpers allowed to move bytes.
 *
 * `uploadToAppStorage` puts a file in the user's own library; `uploadToSource`
 * puts it in a chosen content source, and resolves the same upload target
 * internally. A call site using either is going through shared code — what this
 * guards against is a call site rebuilding the sequence itself.
 */
const UPLOAD_HELPERS = ["uploadToAppStorage", "uploadToSource"];

test("no upload site builds its own POST to the byte-carrying route", () => {
	for (const path of CALL_SITES) {
		const source = read(path);
		const posts = source.includes(`fetch("${PROXY_URL}"`);
		assert.equal(
			posts,
			false,
			`${path} still POSTs to ${PROXY_URL} instead of going through the helper`,
		);
		assert.ok(
			UPLOAD_HELPERS.some((helper) => source.includes(helper)),
			`${path} does not use a shared upload helper`,
		);
	}
});

test("the helper is the only thing that repeats the direct sequence", () => {
	// Three copies of it existed, each drifting: one recorded no ledger row, one
	// had no fallback, one treated a missing URL as failure and re-sent the bytes.
	for (const path of CALL_SITES) {
		assert.ok(
			!read(path).includes(TARGET_URL),
			`${path} resolves its own upload target instead of using the helper`,
		);
	}
});

test("uploading is direct-first, with the route underneath it", () => {
	const helper = read("lib/storage/app-upload.ts");
	const direct = helper.indexOf("const direct = await uploadDirect(");
	const fallback = helper.indexOf("?? (await uploadViaProxy(");
	assert.ok(direct > 0 && fallback > direct, "the direct attempt comes first");

	// The export bridge had this the other way round: it POSTed to the function
	// first and only tried direct if that failed, so a large asset never got the
	// path that could carry it.
	const bridge = read("lib/editor/export-bridge.ts");
	const start = bridge.indexOf("export async function uploadMediaBlob");
	assert.ok(start > 0, "uploadMediaBlob is still the blob upload entry point");
	const body = bridge.slice(start);
	const bridgeDirect = body.indexOf("await uploadToAppStorage({");
	const bridgeResolve = body.indexOf("if (context.resolveUploadTargetUrl)");
	assert.ok(
		bridgeDirect > 0 && bridgeResolve > 0,
		"both paths are still there",
	);
	assert.ok(
		bridgeDirect < bridgeResolve,
		"the export bridge tries the direct upload before its other fallbacks",
	);
});

// ── The ledger side ─────────────────────────────────────────────────────────

test("the recording endpoint takes no file bytes", () => {
	const route = read("app/api/editor/record-direct-upload/route.ts");
	// If it read a body, it would inherit the size limit the direct upload exists
	// to escape.
	assert.ok(!route.includes("formData()"), "it parses JSON, not a file");
	assert.ok(route.includes("request.json()"));
	assert.ok(
		route.includes("recordStorageObject"),
		"and it writes the ledger row",
	);
	// Same credentials as the upload-target route it pairs with: the sign-in, or a recorder link.
	for (const path of ["app/api/editor/record-direct-upload/route.ts", "app/api/editor/shared-ghl-upload-target/route.ts"]) {
		assert.match(read(path), /const userId = await resolveRecorderRequestUser\(request\);/, path);
	}
	assert.ok(
		route.includes("{ status: 401 }"),
		"an unauthenticated caller cannot write ledger rows",
	);
});

test("the My Files proxy fallback stays on the shared location", () => {
	// Direct mint is the happy path. This route is what runs when that fails,
	// and it used to call uploadForUser — which prefers a connected
	// HighLevel location and recreated the same orphan.
	const proxy = read("app/api/editor/upload-to-shared-ghl/route.ts");
	assert.ok(
		/uploadToSharedMyFiles/.test(proxy),
		"the fallback writes My Files",
	);
	assert.ok(
		!/uploadForUser/.test(proxy),
		"and does not prefer a connected HighLevel location",
	);
});

test("My Files mints the shared location, not a connected HighLevel account", () => {
	// Browse-shared lists folders in the app-owned location. Folder ids from that
	// tree are meaningless on the caller's own location — sending them there is
	// how a recording vanished from the subfolder the user just picked.
	const route = read("app/api/editor/shared-ghl-upload-target/route.ts");
	// Through the account's stores (lib/storage/account), never a place of the person's own.
	assert.ok(/area: "my-files",\s*useOwn: false,/.test(route), "the mint is the shared My Files target");
	assert.match(
		read("integrations/highlevel/storage.ts"),
		/const own = request\.useOwn === false \? null :/,
		"and the HighLevel store keeps My Files on the shared location when asked to",
	);
	assert.ok(
		!/resolveUserGhlLocation/.test(route),
		"and does not reroute into a connected HighLevel location",
	);

	// App Storage names no folder of its own: the relay's ticket holds the
	// user's folder, signed by the server, and a tab cannot name another.
	const helper = read("lib/storage/app-upload.ts");
	assert.ok(!/parentId|parent_id/.test(helper), "App Storage sends no folder id");
	assert.match(helper, /sendHighLevelUpload\(target, options\.blob,/);
});

test("the direct paths that bypass the helper still record their uploads", () => {
	// A hosted upload link and a pipeline source upload both go straight to
	// HighLevel from pages of their own. They were invisible to the ledger.
	// The link page uploads to the owner's My Files (HighLevel through our relay)
	// or their own folder, never with a HighLevel token. part-target records each
	// part as it lands: a HighLevel file from the relay's signed receipt (its id,
	// which a delete needs), never the browser's word; complete only checks it is there.
	const target = read("app/api/upload-link/part-target/route.ts");
	assert.ok(target.includes("recordStorageObject"));
	assert.match(target, /readGhlUploadReceipt\(raw\)[\s\S]*?receipt\.userId !== userId[\s\S]*?ghlMediaId: receipt\.mediaId/);
	const complete = read("app/api/upload-link/complete/route.ts");
	assert.match(complete, /\.from\("storage_objects"\)[\s\S]*?\.eq\("kind", "upload-link"\)/);
	assert.doesNotMatch(complete, /provider: "supabase"/);
	assert.ok(
		!/locationId/.test(read("app/(shared)/upload/upload-client.tsx")),
		"the upload page no longer sends a HighLevel location",
	);

	const sources = read(
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	);
	assert.ok(sources.includes("record-direct-upload"));
	assert.ok(
		sources.includes("void recordDirectUpload("),
		"recorded without blocking the upload it describes",
	);
});

test("the editor's My Files uploads name their file to the target", async () => {
	// The target judges the type by the name. Asked with no name it judged
	// "file", which HighLevel does not take, and under STORAGE_USAGE_ENFORCE=1
	// every editor upload went to Included Storage instead of the folder it was
	// dropped in (2026-10-27 to 2026-11-19, found on a 471 MB recording.mp4).
	const { sharedTargetBody } = await import("../packages/actioneditor-editor/services/pipeline-source-upload");
	assert.deepEqual(JSON.parse(sharedTargetBody({ name: "recording.mp4", type: "video/mp4", size: 471155518 })), {
		filename: "recording.mp4",
		contentType: "video/mp4",
		sizeBytes: 471155518,
	});
	const sources = read("packages/actioneditor-editor/services/pipeline-source-upload.ts");
	// The availability check that sent a failing My Files to Included Storage is gone:
	// only the per-file target is asked.
	assert.equal(
		sources.match(/body: sharedTargetBody\(file(, parentFolderId)?\)/g)?.length,
		1,
		"the per-file target sends the file",
	);
	// A folder goes with the request only when there is one, so the body above is unchanged.
	assert.equal(JSON.parse(sharedTargetBody({ name: "a.mp4", type: "video/mp4", size: 1 }, "f1")).parent_id, "f1");
	assert.match(
		sources,
		/target\.storage === "supabase"\) \{[\s\S]{0,200}uploadToMyFilesFallback\(target, file\)/,
		"a fallback answer is uploaded to Supabase, not posted to HighLevel with no token",
	);
	assert.match(
		read("app/api/editor/shared-ghl-upload-target/route.ts"),
		/checkType: named,/,
		"an unnamed request is not judged by type (older tabs)",
	);
});
