/**
 * Shared folder links on Google Drive, Dropbox, S3 and Hugging Face: the storage
 * plugins (integrations/<id>/reader.ts) through the registry
 * (lib/storage/providers): parsing,
 * listing, downloads-off, what an app token may read, no-app mode for Drive.
 * Provider answers are faked; nothing leaves the machine.
 *
 * Run: npx tsx test/storage-share-links.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FetchLike, parseShareLink, ShareLinkError, shareReader, walkShare } from "../lib/storage/providers";

type Call = { url: string; init?: RequestInit };

function fakeFetch(route: (url: string, init?: RequestInit) => Response | undefined): { fetch: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	return {
		calls,
		fetch: async (url, init) => {
			calls.push({ url, init });
			const res = route(url, init);
			if (!res) throw new Error(`unexpected request ${url}`);
			return res;
		},
	};
}
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const header = (c: Call, name: string) => new Headers(c.init?.headers).get(name);

async function rejects(p: Promise<unknown>, code: string) {
	await assert.rejects(p, (e: unknown) => e instanceof ShareLinkError && e.code === code);
}

test("parses each provider's link shapes and refuses look-alikes", () => {
	assert.equal(parseShareLink("https://app.box.com/s/abc123XYZ"), null, "Box links are not read: Box was removed");

	const drive = parseShareLink("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?resourcekey=0-xyz&usp=sharing");
	assert.deepEqual(drive, {
		provider: "google_drive",
		url: "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?resourcekey=0-xyz&usp=sharing",
		kind: "folder",
		id: "1AbCdEfGhIjKlMnOp",
		resourceKey: "0-xyz",
	});
	assert.equal((parseShareLink("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view") as { kind: string }).kind, "file");
	assert.equal(parseShareLink("https://drive.google.com:8443/drive/folders/1AbCdEfGhIjKlMnOp"), null);

	assert.deepEqual(parseShareLink("https://www.dropbox.com/scl/fo/abc/def?rlkey=k&dl=0"), {
		provider: "dropbox",
		url: "https://www.dropbox.com/scl/fo/abc/def?rlkey=k",
	});
	assert.equal(parseShareLink("https://dropbox.com/home/private"), null);

	assert.deepEqual(parseShareLink("s3://my-bucket/clips/2026/"), {
		provider: "s3",
		url: "s3://my-bucket/clips/2026/",
		bucket: "my-bucket",
		prefix: "clips/2026/",
		region: null,
	});
	assert.deepEqual(parseShareLink("https://my-bucket.s3.eu-west-2.amazonaws.com/clips/"), {
		provider: "s3",
		url: "https://my-bucket.s3.eu-west-2.amazonaws.com/clips/",
		bucket: "my-bucket",
		prefix: "clips/",
		region: "eu-west-2",
	});
	const console = parseShareLink("https://us-east-1.console.aws.amazon.com/s3/buckets/my-bucket?region=us-west-2&prefix=raw/&tab=objects");
	assert.equal((console as { region: string }).region, "us-west-2");
	assert.equal((console as { prefix: string }).prefix, "raw/");
	assert.equal(parseShareLink("https://s3.amazonaws.com/My_Bad_Bucket/x"), null);
	assert.equal(parseShareLink("https://example.com/s/abc"), null);
});

test("Drive: lists a public folder with its resource key, skips Docs, keeps downloads-off files unread", async () => {
	const link = parseShareLink("https://drive.google.com/drive/folders/1FolderIdAAAA?resourcekey=0-root")!;
	const f = fakeFetch((url) => {
		if (url.startsWith("https://www.googleapis.com/drive/v3/files/1FolderIdAAAA?")) {
			return json({ id: "1FolderIdAAAA", name: "Shared", mimeType: "application/vnd.google-apps.folder" });
		}
		if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) {
			return json({
				files: [
					{ id: "v1", name: "take1.mov", mimeType: "video/quicktime", size: "2048", capabilities: { canDownload: true } },
					{ id: "d1", name: "Script", mimeType: "application/vnd.google-apps.document" },
					{ id: "v2", name: "locked.mp4", mimeType: "video/mp4", capabilities: { canDownload: false }, resourceKey: "0-v2" },
				],
			});
		}
	});
	const reader = shareReader(link, { googleDrive: { apiKey: "KEY" }, fetch: f.fetch });
	const items = await reader.list();
	assert.deepEqual(
		items.map((i) => i.id),
		["v1", "v2"],
	);
	assert.equal(header(f.calls[1], "X-Goog-Drive-Resource-Keys"), "1FolderIdAAAA/0-root");
	assert.match(f.calls[1].url, /key=KEY/);

	const ok = await reader.read(items[0]);
	assert.equal(ok.url, "https://drive.usercontent.google.com/download?id=v1&export=download&confirm=t");
	assert.doesNotMatch(ok.url, /KEY/);
	assert.equal(ok.portable, true);
	await rejects(reader.read(items[1]), "downloads_off");
});

test("Drive: a private folder asks for a Google connection", async () => {
	const link = parseShareLink("https://drive.google.com/drive/folders/1PrivateFolder")!;
	const f = fakeFetch(() => json({ error: { code: 404 } }, 404));
	await rejects(shareReader(link, { googleDrive: { apiKey: "KEY" }, fetch: f.fetch }).root(), "not_found");
});

// What Google's embedded folder page looked like on 2026-12-01 (one entry per file or folder).
const driveEntry = (kind: "file" | "folder", id: string, name: string, mime = "video/mp4") =>
	`<div class="flip-entry" id="entry-${id}" tabindex="0" role="link"><div class="flip-entry-info"><a href="https://drive.google.com/${
		kind === "file" ? `file/d/${id}/view?usp=drive_web` : `drive/folders/${id}`
	}" target="_blank"><div class="flip-entry-list-icon"><img src="https://drive-thirdparty.googleusercontent.com/16/type/${
		kind === "file" ? mime : "application/vnd.google-apps.folder"
	}" alt=""/></div><div class="flip-entry-title">${name}</div></a></div></div>`;
const drivePage = (title: string, entries: string) =>
	new Response(`<html><head><title>${title}</title></head><body><div class="flip-entries">${entries}</div></body></html>`, {
		status: 200,
		headers: { "Content-Type": "text/html" },
	});

test("Drive with no key: a public folder is read from Google's own page, best-effort", async () => {
	const link = parseShareLink("https://drive.google.com/drive/folders/1PublicFolder?resourcekey=0-rk")!;
	const f = fakeFetch((url) => {
		if (url === "https://drive.google.com/embeddedfolderview?id=1PublicFolder&resourcekey=0-rk") {
			return drivePage(
				"News Segments",
				driveEntry("file", "vid1", "A look &amp; a tour.mp4") +
					driveEntry("folder", "sub1", "More") +
					`<div class="flip-entry" id="entry-doc1"><a href="https://docs.google.com/document/d/doc1/edit"><div class="flip-entry-title">Notes</div></a></div>`,
			);
		}
		if (url === "https://drive.google.com/embeddedfolderview?id=sub1") return drivePage("More", driveEntry("file", "img1", "still.png", "image/png"));
		return undefined;
	});
	const reader = shareReader(link, { fetch: f.fetch });
	const root = await reader.root();
	assert.deepEqual([root.type, root.title, root.bestEffort], ["folder", "News Segments", true]);
	assert.deepEqual(await reader.list(), [
		{ id: "vid1", type: "file", name: "A look & a tour.mp4", mimeType: "video/mp4" },
		{ id: "sub1", type: "folder", name: "More" },
	]);
	const walk = await walkShare(reader, { recursive: true });
	assert.deepEqual(
		walk.files.map((x) => [x.folderPath, x.name]),
		[
			["", "A look & a tour.mp4"],
			["More", "still.png"],
		],
	);
	const read = await reader.read(walk.files[0]);
	assert.equal(read.url, "https://drive.usercontent.google.com/download?id=vid1&export=download&confirm=t");
	assert.deepEqual([read.portable, read.crossSiteBlocked], [true, true]);
	assert.ok(f.calls.every((c) => !c.url.includes("googleapis.com")), "the Drive API is never asked without a key");
});

test("Drive with no key: one public file is named by its page; a private item is reported, not read", async () => {
	const file = parseShareLink("https://drive.google.com/file/d/1SingleFile00/view")!;
	const f = fakeFetch((url) =>
		url === "https://drive.google.com/file/d/1SingleFile00/view" ? drivePage("clip.mp4 - Google Drive", "") : new Response("", { status: 404 }),
	);
	const reader = shareReader(file, { fetch: f.fetch });
	const root = await reader.root();
	assert.deepEqual([root.type, root.name, root.bestEffort], ["file", "clip.mp4", true]);
	assert.deepEqual(await reader.list(), [root]);

	const folder = parseShareLink("https://drive.google.com/drive/folders/1PrivateFolder")!;
	await rejects(shareReader(folder, { fetch: f.fetch }).root(), "not_found");
	// A private item answers with Google's sign-in page after a redirect.
	const signIn = fakeFetch(() => {
		const res = new Response("<html><title>Sign in</title></html>", { status: 200 });
		Object.defineProperty(res, "url", { value: "https://accounts.google.com/v3/signin/identifier?continue=x" });
		return res;
	});
	await rejects(shareReader(folder, { fetch: signIn.fetch }).root(), "not_found");
});

test("STORAGE_PROVIDERS narrows the plugins that are present", async () => {
	const { storageProviders, storageProviderNames } = await import("../lib/storage/providers");
	assert.deepEqual(storageProviders(undefined).map((p) => p.id), ["google-drive", "dropbox", "s3", "huggingface"]);
	assert.deepEqual(storageProviders("s3, Google-Drive").map((p) => p.id), ["google-drive", "s3"]);
	assert.deepEqual(storageProviders("none"), []);
	const before = process.env.STORAGE_PROVIDERS;
	process.env.STORAGE_PROVIDERS = "s3";
	try {
		assert.equal(parseShareLink("https://drive.google.com/drive/folders/1PublicFolder"), null, "a plugin left out reads nothing");
		assert.ok(parseShareLink("s3://open-media/clips/"));
		assert.equal(storageProviderNames(), "S3");
	} finally {
		if (before === undefined) delete process.env.STORAGE_PROVIDERS;
		else process.env.STORAGE_PROVIDERS = before;
	}
});

test("Drive: a key Google refuses is reported as the key, not as a private folder", async () => {
	// What Google answered on 2026-11-27 when the referrer-locked browser key
	// was used from the server: it read as "not open to anyone with the link".
	const link = parseShareLink("https://drive.google.com/drive/folders/1PublicFolder")!;
	const f = fakeFetch(() =>
		json(
			{
				error: {
					code: 403,
					message: "Permission denied on the service.",
					errors: [{ message: "Permission denied on the service.", domain: "global", reason: "forbidden" }],
					status: "PERMISSION_DENIED",
					details: [{ reason: "ACCESS_DENIED", domain: "googleapis.com" }],
				},
			},
			403,
		),
	);
	await assert.rejects(
		shareReader(link, { googleDrive: { apiKey: "KEY" }, fetch: f.fetch }).root(),
		(e: unknown) => e instanceof ShareLinkError && e.code === "not_configured" && /Permission denied on the service/.test(e.message),
	);
});

test("Dropbox: items are paths under the link; downloads are a POST that stays with the token", async () => {
	const link = parseShareLink("https://www.dropbox.com/scl/fo/abc/def?rlkey=k&dl=0")!;
	const f = fakeFetch((url, init) => {
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		if (url.endsWith("/sharing/get_shared_link_metadata")) {
			assert.equal(body.url, "https://www.dropbox.com/scl/fo/abc/def?rlkey=k");
			return json({ ".tag": "folder", name: "Client footage", link_permissions: { allow_download: true } });
		}
		if (url.endsWith("/files/list_folder")) {
			return json({
				entries: [
					{ ".tag": "folder", name: "Day 1" },
					{ ".tag": "file", name: "intro.mp4", size: 5 },
				],
				has_more: true,
				cursor: "c1",
			});
		}
		if (url.endsWith("/files/list_folder/continue")) {
			return json({ entries: [{ ".tag": "file", name: "outro é.mp4", size: 6 }], has_more: false });
		}
	});
	const reader = shareReader(link, { dropbox: { token: "dbx" }, fetch: f.fetch });
	const walk = await walkShare(reader, { recursive: false });
	assert.deepEqual(
		walk.files.map((i) => i.id),
		["/intro.mp4", "/outro é.mp4"],
	);
	const read = await reader.read(walk.files[1]);
	assert.equal(read.method, "POST");
	assert.equal(read.portable, false);
	assert.equal(read.headers?.Authorization, "Bearer dbx");
	assert.match(read.headers?.["Dropbox-API-Arg"] ?? "", /"path":"\/outro \\u00e9\.mp4"/);
	assert.throws(() => shareReader(link, {}), (e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection");
});

test("Dropbox: a password link without its password says so", async () => {
	const link = parseShareLink("https://www.dropbox.com/scl/fo/pw/x?rlkey=k")!;
	const f = fakeFetch(() => json({ error_summary: "shared_link_access_denied/password_required/" }, 409));
	await rejects(shareReader(link, { dropbox: { token: "d" }, fetch: f.fetch }).root(), "password");
});

test("S3: lists a public prefix, follows the region S3 names, never reads outside the link", async () => {
	const link = parseShareLink("s3://open-media/clips/")!;
	const f = fakeFetch((url) => {
		if (url.startsWith("https://open-media.s3.amazonaws.com/")) {
			return new Response("<Error><Code>PermanentRedirect</Code></Error>", { status: 301, headers: { "x-amz-bucket-region": "eu-west-1" } });
		}
		if (url.startsWith("https://open-media.s3.eu-west-1.amazonaws.com/?list-type=2")) {
			return new Response(
				`<ListBucketResult><IsTruncated>false</IsTruncated>
				<Contents><Key>clips/</Key><Size>0</Size></Contents>
				<Contents><Key>clips/a &amp; b.mp4</Key><Size>42</Size><LastModified>2026-11-01T00:00:00Z</LastModified></Contents>
				<CommonPrefixes><Prefix>clips/raw/</Prefix></CommonPrefixes></ListBucketResult>`,
				{ status: 200 },
			);
		}
	});
	const reader = shareReader(link, { fetch: f.fetch });
	const items = await reader.list();
	assert.deepEqual(
		items.map((i) => [i.id, i.type, i.name, i.size]),
		[
			["clips/raw/", "folder", "raw", undefined],
			["clips/a & b.mp4", "file", "a & b.mp4", 42],
		],
	);
	const read = await reader.read(items[1]);
	assert.equal(read.url, "https://open-media.s3.eu-west-1.amazonaws.com/clips/a%20%26%20b.mp4");
	assert.equal(read.portable, true);
	await rejects(reader.list("other/"), "not_found");
	await rejects(reader.read({ id: "secret/key.mp4", name: "key.mp4" }), "not_found");
});

test("S3: a private bucket asks for a connection", async () => {
	const link = parseShareLink("https://s3.us-east-2.amazonaws.com/locked-bucket/")!;
	const f = fakeFetch((url) => {
		assert.ok(url.startsWith("https://locked-bucket.s3.us-east-2.amazonaws.com/"));
		return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	});
	await rejects(shareReader(link, { fetch: f.fetch }).root(), "needs_connection");
});

test("walkShare stops at its limits and reports it", async () => {
	const link = parseShareLink("s3://many-files/")!;
	const keys = Array.from({ length: 5 }, (_, i) => `<Contents><Key>f${i}.mp4</Key><Size>1</Size></Contents>`).join("");
	const f = fakeFetch(() => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`));
	const walk = await walkShare(shareReader(link, { fetch: f.fetch }), { maxFiles: 3 });
	assert.equal(walk.files.length, 3);
	assert.equal(walk.truncated, true);
});
