/**
 * Link ingestion used to accept any URL string. A YouTube link "succeeded" and
 * then failed silently much later — as a failed transcript, a throw at export,
 * or a black frame, because the render path skips a clip whose media has no
 * blob. These tests hold the honest behaviour in place: reject at the call, say
 * why, and say what to do instead.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import {
	classifyMediaLink,
	contentTypeVerdict,
	EXTRACTOR_GUIDANCE,
	mediaLinkRejection,
	probeMediaUrl,
} from "../lib/mcp/classify-media-link";
import { MCP_DOCS } from "../lib/mcp/markdown-loader";
import { verifyMediaLink } from "../lib/mcp/verify-media-link";
import {
	dropboxFolderUrl,
	driveFolderId,
	googleDocId,
	listShareFolderMedia,
	parseDocLinks,
	parseDriveEmbeddedFolder,
} from "../lib/share/folder-files";
import { waitFor, withStandInNet } from "./helpers/public-net";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// ── the patterns we can rule out without a network call ──────────────────────

test("platform pages are rejected, not stored", () => {
	const pages = [
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		"https://youtu.be/dQw4w9WgXcQ",
		"https://m.youtube.com/watch?v=abc",
		"https://vimeo.com/123456789",
		"https://player.vimeo.com/video/123456789",
		"https://www.loom.com/share/abc123",
		"https://www.tiktok.com/@user/video/123",
		"https://x.com/user/status/123",
	];
	for (const url of pages) {
		const c = classifyMediaLink(url);
		assert.equal(c.kind, "extractor-required", `${url} must be extractor-required`);
		assert.equal(c.ingestible, false, `${url} must not be ingestible`);
		assert.ok(c.guidance.includes("ytdlp.online"), "offers the no-install path");
		assert.ok(
			c.guidance.includes("github.com/yt-dlp/yt-dlp/releases"),
			"offers the local-install path",
		);
		assert.ok(
			c.guidance.includes("account_upload_link"),
			"points at the way the file can still come back in",
		);
	}
});

test("the extractor guidance carries the rights caveat", () => {
	assert.match(EXTRACTOR_GUIDANCE, /terms of service/i);
	assert.match(EXTRACTOR_GUIDANCE, /copyright/i);
	assert.match(
		EXTRACTOR_GUIDANCE,
		/own or have the rights to/i,
		"the caveat must say whose content this is for, not just that a caveat exists",
	);
});

test("Google Drive share links are rewritten to direct download", () => {
	const byPath = classifyMediaLink(
		"https://drive.google.com/file/d/1AbC_dEf/view?usp=sharing",
	);
	assert.equal(byPath.kind, "needs-normalization");
	assert.equal(byPath.ingestible, true);
	assert.equal(
		byPath.fetchUrl,
		"https://drive.google.com/uc?export=download&id=1AbC_dEf",
	);

	const byQuery = classifyMediaLink("https://drive.google.com/open?id=1AbC_dEf");
	assert.equal(
		byQuery.fetchUrl,
		"https://drive.google.com/uc?export=download&id=1AbC_dEf",
	);
});

test("Dropbox share links are rewritten to dl=1", () => {
	const zero = classifyMediaLink(
		"https://www.dropbox.com/scl/fi/abc/clip.mp4?rlkey=xyz&dl=0",
	);
	assert.equal(zero.kind, "needs-normalization");
	assert.ok(zero.fetchUrl.includes("dl=1"), "dl=0 is flipped");
	assert.ok(!zero.fetchUrl.includes("dl=0"), "dl=0 does not survive");
	assert.equal(zero.mediaType, "video", "the extension still classifies the kind");

	const none = classifyMediaLink("https://www.dropbox.com/s/abc/clip.mov");
	assert.ok(none.fetchUrl.includes("dl=1"), "dl=1 is added when absent");
});

test("folder links are rejected with a route that handles many files", () => {
	for (const url of [
		"https://drive.google.com/drive/folders/1AbC",
		"https://www.dropbox.com/scl/fo/abc/folder?rlkey=x",
		"https://www.dropbox.com/sh/abc/folder",
	]) {
		const c = classifyMediaLink(url);
		assert.equal(c.kind, "folder-link", `${url} must be a folder-link`);
		assert.equal(c.ingestible, false);
		assert.ok(
			c.guidance.includes("account_upload_link"),
			"a folder of files still has a way in",
		);
	}
});

test("direct media and provider URLs are accepted", () => {
	const mp4 = classifyMediaLink("https://cdn.example.com/a/b/clip.MP4");
	assert.equal(mp4.kind, "direct-media");
	assert.equal(mp4.mediaType, "video");

	const wav = classifyMediaLink("https://cdn.example.com/take.wav");
	assert.equal(wav.mediaType, "audio");

	const png = classifyMediaLink("https://cdn.example.com/still.png");
	assert.equal(png.mediaType, "image");

	// Presigned URLs routinely have no extension; the content type decides.
	const presigned = classifyMediaLink(
		"https://project.supabase.co/storage/v1/object/sign/media/abc?token=xyz",
	);
	assert.equal(presigned.kind, "provider-file");
	assert.equal(presigned.ingestible, true);

	const ghl = classifyMediaLink("https://cdn.msgsndr.com/location/abc123");
	assert.equal(ghl.kind, "provider-file");
	assert.equal(ghl.ingestible, true);
});

test("unreachable and non-http inputs are rejected", () => {
	for (const url of ["file:///Users/me/clip.mp4", "not a url", ""]) {
		const c = classifyMediaLink(url);
		assert.equal(c.ingestible, false, `${url || "(empty)"} must be rejected`);
		assert.equal(c.kind, "not-media");
	}
	assert.ok(
		classifyMediaLink("file:///Users/me/clip.mp4").guidance.includes(
			"account_upload_link",
		),
		"a local path has an obvious remedy and should say so",
	);
});

test("a rejection always carries reason, guidance, and the doc", () => {
	const text = mediaLinkRejection(
		classifyMediaLink("https://www.youtube.com/watch?v=abc"),
	);
	assert.match(text, /player page/i, "says what the link actually is");
	assert.match(text, /ytdlp\.online/, "says what to do");
	assert.match(text, /mcp\/docs\/link-ingestion/, "points at the matrix");
});

// ── content types ────────────────────────────────────────────────────────────

test("HTML is rejected regardless of how large the body is", () => {
	// This is the case a size floor cannot catch: an interstitial is well over
	// the 1KB minimum editor_add_media used to rely on.
	for (const ct of [
		"text/html",
		"text/html; charset=utf-8",
		"application/xhtml+xml",
		"application/json",
		"text/plain",
	]) {
		const v = contentTypeVerdict(ct.split(";")[0]);
		assert.equal(v.ok, false, `${ct} must be rejected`);
		assert.match(v.reason, /web page|not video/i);
	}
});

test("real media, containers, and opaque binaries pass", () => {
	for (const ct of [
		"video/mp4",
		"audio/mpeg",
		"image/png",
		"application/mp4",
		"application/octet-stream",
		"application/x-mpegurl",
	]) {
		assert.equal(contentTypeVerdict(ct).ok, true, `${ct} must pass`);
	}
	assert.equal(
		contentTypeVerdict(null).ok,
		true,
		"a backend that sets no content type must not block ingestion",
	);
});

test("the claimed media kind has to match what the URL serves", () => {
	const wrong = contentTypeVerdict("image/png", "video");
	assert.equal(wrong.ok, false);
	assert.equal(wrong.mediaType, "image");
	assert.match(wrong.reason, /asked for video/i);

	assert.equal(contentTypeVerdict("video/mp4", "video").ok, true);
});

test("sound in a video container is audio only for a caller that decodes it", () => {
	// An audio-only .mp4 is served as video/mp4; the editor's add used to refuse
	// kind "audio" with "You asked for audio, but the URL returns video/mp4
	// (video)". It decodes the file and refuses one with no sound, so it may
	// take it.
	const decodes = { decodesForSound: true };
	const voice = contentTypeVerdict("video/mp4", "audio", decodes);
	assert.equal(voice.ok, true);
	assert.equal(voice.mediaType, "audio");
	assert.equal(contentTypeVerdict("video/quicktime", "audio", decodes).ok, true);
	// A server ingest cannot look inside (source_add_from_url, source_add_folder,
	// RSS and website ingest, through verifyMediaLink): still refused there.
	const ingest = contentTypeVerdict("video/mp4", "audio");
	assert.equal(ingest.ok, false);
	assert.match(ingest.reason, /asked for audio/i);
	// The other mismatches still mean the wrong file, decoded or not.
	assert.equal(contentTypeVerdict("audio/mpeg", "video", decodes).ok, false);
	assert.equal(contentTypeVerdict("image/png", "audio", decodes).ok, false);
	assert.equal(contentTypeVerdict("video/mp4", "image", decodes).ok, false);
});

// ── the probe ────────────────────────────────────────────────────────────────

function fakeFetch(
	responses: Array<{
		status: number;
		headers?: Record<string, string>;
		throws?: string;
	}>,
): { impl: typeof fetch; calls: string[] } {
	const calls: string[] = [];
	let i = 0;
	const impl = (async (url: string | URL, init?: RequestInit) => {
		const spec = responses[Math.min(i, responses.length - 1)];
		i++;
		calls.push(String(init?.method ?? "GET"));
		if (spec.throws) throw new Error(spec.throws);
		return {
			ok: spec.status >= 200 && spec.status < 300,
			status: spec.status,
			url: String(url),
			headers: new Headers(spec.headers ?? {}),
		} as Response;
	}) as unknown as typeof fetch;
	return { impl, calls };
}

test("a HEAD-hostile host falls back to a ranged GET", async () => {
	// S3 presigned URLs signed for GET answer HEAD with 403. That is not a
	// missing file, and treating it as one would reject working media.
	const { impl, calls } = fakeFetch([
		{ status: 403 },
		{
			status: 206,
			headers: {
				"content-type": "video/mp4",
				"content-range": "bytes 0-0/52428800",
			},
		},
	]);
	const probe = await probeMediaUrl("https://s3.example.com/x", { fetchImpl: impl });
	assert.deepEqual(calls, ["HEAD", "GET"]);
	assert.equal(probe.ok, true);
	assert.equal(probe.contentType, "video/mp4");
	assert.equal(
		probe.sizeBytes,
		52_428_800,
		"content-range reports the whole object, not the one byte fetched",
	);
});

// verifyMediaLink's probe goes through requestPublicUrl, so these tests give it
// stand-ins for the resolver and the socket (test/helpers/public-net.ts): each
// name resolves as the test says and every request reaches a local server.

/** What the stand-in server answers one request with. */
type Answer = { status: number; headers?: Record<string, string>; body?: string };

/** A stand-in server answering each request with what `spec` says for it. */
const serve =
	(spec: (req: IncomingMessage) => Answer) =>
	(req: IncomingMessage, res: ServerResponse) => {
		const answer = spec(req);
		res.writeHead(answer.status, answer.headers ?? {});
		res.end(answer.body ?? "");
	};

/** Hosts these tests use, each resolving to a public address. */
const PUBLIC_NAMES = {
	"cdn.example.com": ["93.184.216.7"],
	"example.com": ["93.184.216.8"],
	"drive.google.com": ["93.184.216.9"],
	"www.dropbox.com": ["93.184.216.10"],
	"media2.example.com": ["151.101.1.9"],
};

test("a 404 is reported as unreachable, not accepted", async () => {
	await withStandInNet(serve(() => ({ status: 404 })), PUBLIC_NAMES, async (s) => {
		await assert.rejects(
			verifyMediaLink("https://cdn.example.com/gone.mp4", { net: s.net }),
			/answered 404/,
		);
	});
});

test("an unrecognized URL serving HTML is caught by the probe", async () => {
	await withStandInNet(
		serve(() => ({ status: 200, headers: { "content-type": "text/html" } })),
		PUBLIC_NAMES,
		async (s) => {
			await assert.rejects(
				verifyMediaLink("https://example.com/some/share/page", { net: s.net }),
				/web page/i,
				"the pattern layer can't know this host, so the content type must catch it",
			);
		},
	);
});

test("Drive's virus-scan interstitial gets its own explanation", async () => {
	await withStandInNet(
		serve(() => ({ status: 200, headers: { "content-type": "text/html" } })),
		PUBLIC_NAMES,
		async (s) => {
			await assert.rejects(
				verifyMediaLink("https://drive.google.com/file/d/1AbC/view", { net: s.net }),
				(err: Error) => {
					assert.match(err.message, /download warning page|Anyone with the link/i);
					return true;
				},
				"normalizing a Drive link and then trusting it is how HTML-as-video comes back",
			);
		},
	);
});

test("a verified link reports the normalized URL, not the redirect target", async () => {
	// A redirect target is often a short-lived signed URL, so storing it would
	// work now and 404 later.
	await withStandInNet(
		serve(() => ({ status: 200, headers: { "content-type": "video/mp4", "content-length": "1024" } })),
		PUBLIC_NAMES,
		async (s) => {
			const verified = await verifyMediaLink(
				"https://www.dropbox.com/scl/fi/abc/clip.mp4?dl=0",
				{ expected: "video", net: s.net },
			);
			assert.ok(verified.url.includes("dl=1"), "the stored URL is the fetchable one");
			assert.equal(verified.mediaType, "video");
			assert.equal(verified.sizeBytes, 1024);
			assert.deepEqual(
				s.asked.map((a) => [a.method, a.headers.host, a.path.includes("dl=1")]),
				[["HEAD", "www.dropbox.com", true]],
			);
		},
	);
});

// ── addresses that are not public ────────────────────────────────────────────

const NOT_PUBLIC = /could not be reached \(the address is not a public internet address\)[\s\S]*publicly reachable/;

test("a link to an address that is not public is refused before any request", async () => {
	await withStandInNet(
		serve(() => ({ status: 200, headers: { "content-type": "video/mp4" } })),
		{
			"private.example.com": ["10.0.0.5"],
			"mixed.example.com": ["93.184.216.7", "127.0.0.1"],
			"metadata.example.com": ["::ffff:169.254.169.254"],
		},
		async (s) => {
			for (const url of [
				"http://127.0.0.1/clip.mp4",
				"http://10.0.0.5/clip.mp4",
				"http://169.254.169.254/latest/meta-data/clip.mp4",
				"http://[::1]/clip.mp4",
				"http://[::ffff:127.0.0.1]/clip.mp4",
				"http://localhost:3000/clip.mp4",
				"https://private.example.com/clip.mp4",
				"https://mixed.example.com/clip.mp4",
				"https://metadata.example.com/clip.mp4",
			]) {
				await assert.rejects(verifyMediaLink(url, { net: s.net }), NOT_PUBLIC, url);
			}
			assert.deepEqual(
				s.lookups,
				["private.example.com", "mixed.example.com", "metadata.example.com"],
				"each name looked up once: the ranged GET after a refused HEAD asks nothing",
			);
			assert.deepEqual([s.connects, s.asked], [[], []], "nothing was connected to or asked");
		},
	);
});

test("a host name that does not resolve is reported so, after the ranged GET has looked it up again", async () => {
	await withStandInNet(serve(() => ({ status: 200 })), {}, async (s) => {
		await assert.rejects(
			verifyMediaLink("https://nowhere.example.com/clip.mp4", { net: s.net }),
			/could not be reached \(the host name does not resolve\)/,
		);
		assert.deepEqual(s.lookups, ["nowhere.example.com", "nowhere.example.com"], "once for the HEAD, once for the GET");
		assert.deepEqual(s.connects, []);
	});
});

test("a redirect to an address that is not public is refused, and that address never asked", async () => {
	await withStandInNet(
		serve(() => ({ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/clip.mp4" } })),
		PUBLIC_NAMES,
		async (s) => {
			await assert.rejects(verifyMediaLink("https://cdn.example.com/clip.mp4", { net: s.net }), NOT_PUBLIC);
			assert.deepEqual(s.asked.map((a) => [a.method, a.headers.host]), [["HEAD", "cdn.example.com"]]);
			assert.equal(s.connects.length, 1);
		},
	);
	// A name that answers public, then loopback when the redirect comes back to it.
	await withStandInNet(
		serve(() => ({ status: 302, headers: { location: "/elsewhere.mp4" } })),
		{ "rebind.example.com": (nth: number) => (nth === 1 ? ["93.184.216.7"] : ["127.0.0.1"]) },
		async (s) => {
			await assert.rejects(verifyMediaLink("https://rebind.example.com/clip.mp4", { net: s.net }), NOT_PUBLIC);
			assert.deepEqual(s.connects.map((c) => c.addresses), [[{ address: "93.184.216.7", family: 4 }]]);
		},
	);
});

test("a public link verifies as before: HEAD, then a ranged GET, redirects followed", async () => {
	await withStandInNet(
		serve(() => ({ status: 200, headers: { "content-type": "video/mp4", "content-length": "2048" } })),
		PUBLIC_NAMES,
		async (s) => {
			const verified = await verifyMediaLink("https://cdn.example.com/a/clip.mp4", { net: s.net });
			assert.deepEqual([verified.url, verified.contentType, verified.sizeBytes, verified.mediaType], [
				"https://cdn.example.com/a/clip.mp4",
				"video/mp4",
				2048,
				"video",
			]);
			assert.deepEqual(s.asked.map((a) => [a.method, a.path, a.headers.range]), [["HEAD", "/a/clip.mp4", undefined]]);
			assert.deepEqual(s.connects.map((c) => [c.addresses[0].address, c.hostname, c.port, c.tls]), [
				["93.184.216.7", "cdn.example.com", 443, true],
			]);
		},
	);

	// HEAD refused (as S3 does for a URL signed for GET): one ranged GET, same URL.
	await withStandInNet(
		serve((req) =>
			req.method === "HEAD"
				? { status: 403 }
				: { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/52428800" }, body: "x" },
		),
		PUBLIC_NAMES,
		async (s) => {
			const verified = await verifyMediaLink("https://cdn.example.com/signed", { net: s.net });
			assert.deepEqual([verified.probe.method, verified.sizeBytes], ["GET", 52_428_800]);
			assert.deepEqual(s.asked.map((a) => [a.method, a.headers.range]), [
				["HEAD", undefined],
				["GET", "bytes=0-0"],
			]);
		},
	);

	// A redirect to another public host is followed, its address checked first.
	await withStandInNet(
		serve((req): Answer =>
			req.headers.host === "cdn.example.com"
				? { status: 302, headers: { location: "https://media2.example.com/b.mp4" } }
				: { status: 200, headers: { "content-type": "video/mp4" } },
		),
		PUBLIC_NAMES,
		async (s) => {
			const verified = await verifyMediaLink("https://cdn.example.com/a.mp4", { net: s.net });
			assert.equal(verified.url, "https://cdn.example.com/a.mp4");
			assert.equal(verified.probe.finalUrl, "https://media2.example.com/b.mp4");
			assert.deepEqual(s.lookups, ["cdn.example.com", "media2.example.com"]);
			assert.deepEqual(s.asked.map((a) => [a.method, a.headers.host, a.path]), [
				["HEAD", "cdn.example.com", "/a.mp4"],
				["HEAD", "media2.example.com", "/b.mp4"],
			]);
		},
	);

	// fetch's own limit: 20 redirects are followed, the 21st fails.
	let hop = 0;
	await withStandInNet(
		serve(() => ({ status: 307, headers: { location: `/hop-${++hop}` } })),
		PUBLIC_NAMES,
		async (s) => {
			await assert.rejects(verifyMediaLink("https://cdn.example.com/a.mp4", { net: s.net }), /could not be reached \(fetch failed\)/);
			assert.deepEqual(
				[s.asked.filter((a) => a.method === "HEAD").length, s.asked.filter((a) => a.method === "GET").length],
				[21, 21],
				"21 requests for the HEAD, then 21 for the ranged GET",
			);
		},
	);
});

// ── the wiring, so a new entry point cannot skip the check ───────────────────

test("every URL entry point runs the classifier", () => {
	const sources = read("lib/mcp/tools/sources.ts");
	assert.match(
		sources,
		/verifyMediaLink\(url/,
		"source_add_from_url must verify before inserting a row",
	);
	assert.match(
		sources,
		/originalUrl: url/,
		"the caller's original link is kept for provenance",
	);

	const editorOps = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(
		editorOps,
		/contentTypeVerdict\(blob\.type/,
		"editor_add_media must judge the body's content type, not just its size",
	);
	assert.match(
		editorOps,
		/classifyMediaLink\(src\)/,
		"editor_add_media must reject a player page before fetching it",
	);

	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(
		relay,
		/classifyMediaLink\(url\)/,
		"source_transcribe must not spend a Whisper load discovering a share page",
	);
});

test("the supported-link matrix is a readable MCP resource", () => {
	const doc = MCP_DOCS.find((d) => d.slug === "link-ingestion");
	if (!doc) throw new Error("link-ingestion must be registered as a resource");
	assert.equal(doc.resourceUri, "action-editor://skills/link-ingestion");

	const md = read(`docs/mcp/${doc.filename}`);
	// The guidance exists in two places by necessity — the constant reaches an
	// agent that never reads a resource. Hold them together.
	for (const anchor of [
		"ytdlp.online",
		"github.com/yt-dlp/yt-dlp/releases",
		"terms of service",
		"copyright",
		"account_upload_link",
	]) {
		assert.ok(
			md.includes(anchor),
			`the doc must carry "${anchor}" so it matches EXTRACTOR_GUIDANCE`,
		);
	}
	for (const tool of [
		"source_add_from_url",
		"editor_add_media",
		"source_transcribe",
	]) {
		assert.ok(md.includes(tool), `the matrix must name ${tool}`);
	}
});

test("a public Drive folder listing yields file links", () => {
	const files = parseDriveEmbeddedFolder(
		'<div class="flip-entry"><a href="https://drive.google.com/file/d/FILE123/view?usp=drive_web"><div class="flip-entry-title">clip.mp4</div></a></div>',
	);
	assert.equal(files[0]?.url, "https://drive.google.com/file/d/FILE123/view");
	assert.equal(files[0]?.name, "clip.mp4");
	const links = parseDocLinks(
		"Folder https://drive.google.com/drive/folders/abc and https://www.dropbox.com/scl/fi/x/a.mp4?dl=0",
	);
	assert.equal(links.length, 2);
});

// ── share folders: what counts as one, and how its pages are read ────────────
// listShareFolderMedia reads Drive, Docs and Dropbox pages through
// requestPublicUrl, so these tests give it the same stand-ins as above.

/** Links that only mention a provider. None is a folder link, and none is ever asked. */
const LOOKALIKE_FOLDER_LINKS = [
	"http://169.254.169.254/latest/meta-data/?dropbox.com/sh/x",
	"https://evil.example/dropbox.com/sh/x",
	"https://dropbox.com.evil.example/sh/x",
	"https://evil.example/?next=https://www.dropbox.com/scl/fo/abc/def",
	"https://drive.google.com.evil.example/drive/folders/F1",
	"https://evil.example/drive.google.com/drive/folders/F1",
	"https://docs.google.com.evil.example/document/d/DOC1/edit",
	"https://www.dropbox.com:8443/sh/x",
	"https://user:pw@www.dropbox.com/sh/x",
	"ftp://drive.google.com/drive/folders/F1",
	"dropbox.com/sh/x",
];

/**
 * The hosts these tests name, each resolving to a public address, the
 * lookalikes' hosts too: a request to one would have been answered, so an
 * empty record shows that none was made.
 */
const SHARE_NAMES = {
	"docs.google.com": ["93.184.216.20"],
	"drive.google.com": ["93.184.216.21"],
	"www.dropbox.com": ["93.184.216.22"],
	"dropbox.com": ["93.184.216.23"],
	"accounts.google.com": ["93.184.216.24"],
	"evil.example": ["151.101.1.30"],
	"dropbox.com.evil.example": ["151.101.1.31"],
	"drive.google.com.evil.example": ["151.101.1.32"],
	"docs.google.com.evil.example": ["151.101.1.33"],
};

/** A Drive embedded folder page listing these files (each named `<id>.mp4`) and child folders. */
const driveFolderPage = (files: string[], folders: string[] = []) =>
	[
		...files.map(
			(id) =>
				`<div class="flip-entry"><a href="https://drive.google.com/file/d/${id}/view?usp=drive_web"><div class="flip-entry-title">${id}.mp4</div></a></div>`,
		),
		...folders.map(
			(id) =>
				`<div class="flip-entry"><a href="https://drive.google.com/drive/folders/${id}"><div class="flip-entry-title">${id}</div></a></div>`,
		),
	].join("\n");

/** A Dropbox folder page: a clip as Dropbox escapes it in its page data, and a text file, which is not media. */
const DROPBOX_FOLDER_PAGE = String.raw`<script>{"href":"https:\/\/www.dropbox.com\/scl\/fi\/f1\/clip.mp4?rlkey=a&dl=0"}</script><a href="https://www.dropbox.com/scl/fi/f2/notes.txt?rlkey=b&amp;dl=0">notes.txt</a>`;

const DROPBOX_CLIP = { name: "clip.mp4", url: "https://www.dropbox.com/scl/fi/f1/clip.mp4?rlkey=a&dl=0" };

/** The message `work` rejects with. */
async function rejection(work: Promise<unknown>): Promise<string> {
	try {
		await work;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	throw new Error("expected a rejection");
}

test("a share-folder link is judged by its parsed host and path, not by what its text mentions", () => {
	assert.equal(driveFolderId("https://drive.google.com/drive/folders/F1?usp=sharing"), "F1");
	assert.equal(driveFolderId("https://drive.google.com/drive/u/0/folders/F1"), "F1");
	assert.equal(googleDocId("https://docs.google.com/document/d/DOC1/edit"), "DOC1");
	assert.equal(
		dropboxFolderUrl("https://www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0"),
		"https://www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0",
	);
	assert.equal(dropboxFolderUrl("https://dropbox.com/sh/abc/def?dl=0"), "https://dropbox.com/sh/abc/def?dl=0");
	assert.equal(
		dropboxFolderUrl("http://www.dropbox.com/sh/abc/def"),
		"https://www.dropbox.com/sh/abc/def",
		"an http link is read over https",
	);
	assert.equal(dropboxFolderUrl("https://www.dropbox.com/scl/fi/abc/clip.mp4?dl=0"), null, "a file, not a folder");
	for (const link of LOOKALIKE_FOLDER_LINKS) {
		assert.deepEqual([driveFolderId(link), googleDocId(link), dropboxFolderUrl(link)], [null, null, null], link);
	}
	const real = [
		"https://drive.google.com/drive/folders/F1",
		"https://www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0",
		"https://docs.google.com/document/d/DOC2/edit",
	];
	assert.deepEqual(parseDocLinks([...LOOKALIKE_FOLDER_LINKS, ...real].join("\n")), real, "a doc's lookalike links are dropped");
});

test("a link that only mentions Drive, Docs or Dropbox lists nothing and asks nothing", async () => {
	await withStandInNet(serve(() => ({ status: 200, body: DROPBOX_FOLDER_PAGE })), SHARE_NAMES, async (s) => {
		for (const link of LOOKALIKE_FOLDER_LINKS) {
			assert.deepEqual(await listShareFolderMedia(link, { net: s.net }), [], link);
		}
		assert.deepEqual([s.lookups, s.connects, s.asked], [[], [], []], "nothing looked up, connected to or asked");
	});
});

test("a Google Doc's folder links are read through the checked request, and a lookalike in it is never asked", async () => {
	const doc = [
		"Campaign brief",
		"Footage: https://drive.google.com/drive/folders/F1?usp=sharing",
		"More: https://www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0.",
		...LOOKALIKE_FOLDER_LINKS,
		// Taken for a Dropbox folder before, this link opened the doc again, and again.
		"Self: https://docs.google.com/document/d/DOC1/edit?from=dropbox.com/sh/x",
	].join("\n");
	await withStandInNet(
		serve((req): Answer => {
			switch (`${req.headers.host}${req.url}`) {
				case "docs.google.com/document/d/DOC1/export?format=txt":
					return { status: 200, headers: { "content-type": "text/plain" }, body: doc };
				case "drive.google.com/embeddedfolderview?id=F1":
					return { status: 200, headers: { "content-type": "text/html" }, body: driveFolderPage(["D1"]) };
				case "www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0":
					return { status: 200, headers: { "content-type": "text/html" }, body: DROPBOX_FOLDER_PAGE };
				default:
					return { status: 404 };
			}
		}),
		SHARE_NAMES,
		async (s) => {
			const files = await listShareFolderMedia("https://docs.google.com/document/d/DOC1/edit", { net: s.net });
			assert.deepEqual(files, [{ name: "D1.mp4", url: "https://drive.google.com/file/d/D1/view" }, DROPBOX_CLIP]);
			assert.deepEqual(
				s.asked.map((a) => [a.method, a.headers.host, a.path]),
				[
					["GET", "docs.google.com", "/document/d/DOC1/export?format=txt"],
					["GET", "drive.google.com", "/embeddedfolderview?id=F1"],
					["GET", "www.dropbox.com", "/scl/fo/abc/def?rlkey=k1&dl=0"],
				],
				"the doc once, then its two folders: no lookalike, and the doc not again",
			);
			assert.deepEqual(s.lookups, ["docs.google.com", "drive.google.com", "www.dropbox.com"]);
			assert.deepEqual(
				s.connects.map((c) => [c.addresses[0].address, c.port, c.tls]),
				[
					["93.184.216.20", 443, true],
					["93.184.216.21", 443, true],
					["93.184.216.22", 443, true],
				],
			);
			for (const a of s.asked) {
				assert.deepEqual(
					[a.headers["user-agent"], a.headers.accept, a.headers["accept-encoding"]],
					["Mozilla/5.0", "text/html", "identity"],
					"the headers the pages were asked with before, and no compression asked for",
				);
			}
		},
	);
});

test("a public Drive or Dropbox folder is read as before, through the checked request", async () => {
	await withStandInNet(
		serve((req): Answer => {
			if (req.url === "/embeddedfolderview?id=ROOT") return { status: 200, body: driveFolderPage(["R1"], ["CHILD"]) };
			if (req.url === "/embeddedfolderview?id=CHILD") return { status: 200, body: driveFolderPage(["C1"]) };
			return { status: 404 };
		}),
		SHARE_NAMES,
		async (s) => {
			const files = await listShareFolderMedia("https://drive.google.com/drive/folders/ROOT?usp=sharing", {
				net: s.net,
			});
			assert.deepEqual(files, [
				{ name: "R1.mp4", url: "https://drive.google.com/file/d/R1/view" },
				{ name: "C1.mp4", url: "https://drive.google.com/file/d/C1/view" },
			]);
			assert.deepEqual(
				s.asked.map((a) => [a.headers.host, a.path]),
				[
					["drive.google.com", "/embeddedfolderview?id=ROOT"],
					["drive.google.com", "/embeddedfolderview?id=CHILD"],
				],
			);
		},
	);

	// An http link is asked over https, and a page the server compressed although asked not to is read.
	await withStandInNet(
		(_req, res) => {
			res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
			res.end(gzipSync(DROPBOX_FOLDER_PAGE));
		},
		SHARE_NAMES,
		async (s) => {
			const files = await listShareFolderMedia("http://www.dropbox.com/sh/abc/def?dl=0", { net: s.net });
			assert.deepEqual(files, [DROPBOX_CLIP]);
			assert.deepEqual(
				s.connects.map((c) => [c.addresses[0].address, c.hostname, c.port, c.tls]),
				[["93.184.216.22", "www.dropbox.com", 443, true]],
			);
			assert.deepEqual(s.asked.map((a) => [a.headers.host, a.path]), [["www.dropbox.com", "/sh/abc/def?dl=0"]]);
		},
	);
});

test("a share page that redirects to an address that is not public is refused, and that address never asked", async () => {
	await withStandInNet(
		serve(() => ({ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })),
		SHARE_NAMES,
		async (s) => {
			await assert.rejects(
				listShareFolderMedia("https://www.dropbox.com/scl/fo/abc/def?rlkey=k1&dl=0", { net: s.net }),
				{ message: "Could not read the Dropbox folder: it leads to an address that is not a public internet address." },
			);
			assert.deepEqual(s.asked.map((a) => [a.headers.host, a.path]), [["www.dropbox.com", "/scl/fo/abc/def?rlkey=k1&dl=0"]]);
			assert.deepEqual(s.connects.map((c) => c.addresses), [[{ address: "93.184.216.22", family: 4 }]]);
		},
	);

	// A redirect to a name that resolves to loopback: looked up, refused, never connected to.
	await withStandInNet(
		serve(() => ({ status: 302, headers: { location: "https://inside.example/listing" } })),
		{ ...SHARE_NAMES, "inside.example": ["127.0.0.1"] },
		async (s) => {
			await assert.rejects(listShareFolderMedia("https://drive.google.com/drive/folders/F1", { net: s.net }), {
				message: "Could not read the Google Drive folder: it leads to an address that is not a public internet address.",
			});
			assert.deepEqual(s.lookups, ["drive.google.com", "inside.example"]);
			assert.deepEqual(s.connects.map((c) => c.hostname), ["drive.google.com"]);
		},
	);

	// Google's own sign-in redirect for a doc that is not shared is still followed, and still read as such.
	await withStandInNet(
		serve(
			(req): Answer =>
				req.headers.host === "docs.google.com"
					? { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin?continue=doc" } }
					: {
							status: 200,
							headers: { "content-type": "text/html" },
							body: "<!doctype html><title>Sign in - Google Accounts</title>",
						},
		),
		SHARE_NAMES,
		async (s) => {
			await assert.rejects(listShareFolderMedia("https://docs.google.com/document/d/DOC9/edit", { net: s.net }), {
				message: "That Google Doc is not shared as anyone with the link.",
			});
			assert.deepEqual(
				s.asked.map((a) => [a.headers.host, a.path]),
				[
					["docs.google.com", "/document/d/DOC9/export?format=txt"],
					["accounts.google.com", "/ServiceLogin?continue=doc"],
				],
			);
		},
	);
});

test("a share page that fails names the page and its status, never its address", async () => {
	await withStandInNet(serve(() => ({ status: 404, body: "gone" })), SHARE_NAMES, async (s) => {
		const dropbox = await rejection(
			listShareFolderMedia("https://www.dropbox.com/scl/fo/abc/def?rlkey=SECRET1&dl=0", { net: s.net }),
		);
		assert.equal(dropbox, "Could not read the Dropbox folder (HTTP 404).");
		const doc = await rejection(
			listShareFolderMedia("https://docs.google.com/document/d/SECRET2/edit?usp=sharing", { net: s.net }),
		);
		assert.equal(doc, "Could not read the Google Doc (HTTP 404).");
		const drive = await rejection(
			listShareFolderMedia("https://drive.google.com/drive/folders/SECRET3?usp=sharing", { net: s.net }),
		);
		assert.equal(drive, "Could not read the Google Drive folder (HTTP 404).");
		for (const said of [dropbox, doc, drive]) {
			assert.doesNotMatch(said, /SECRET|rlkey|usp=|\?|:\/\//, "no address and no query string");
		}
	});

	// A folder linked from a doc says so, without repeating the link either.
	await withStandInNet(
		serve(
			(req): Answer =>
				req.headers.host === "docs.google.com"
					? { status: 200, body: "See https://www.dropbox.com/sh/abc/def?rlkey=SECRET4" }
					: { status: 500 },
		),
		SHARE_NAMES,
		async (s) => {
			const nested = await rejection(listShareFolderMedia("https://docs.google.com/document/d/DOC1/edit", { net: s.net }));
			assert.equal(nested, "Could not read a Dropbox folder linked from the Google Doc (HTTP 500).");
		},
	);
});

test("a share page that redirects too often, breaks off, never answers or runs past its cap is given up", async () => {
	const link = "https://www.dropbox.com/scl/fo/abc/def";
	let hop = 0;
	await withStandInNet(
		serve(() => ({ status: 307, headers: { location: `/scl/fo/abc/hop-${++hop}` } })),
		SHARE_NAMES,
		async (s) => {
			await assert.rejects(listShareFolderMedia(link, { net: s.net }), {
				message: "Could not read the Dropbox folder: it redirected more than 5 times.",
			});
			assert.equal(s.asked.length, 6, "the first request and the five redirects followed");
		},
	);
	await withStandInNet(
		(req) => req.socket.destroy(),
		SHARE_NAMES,
		async (s) => {
			await assert.rejects(listShareFolderMedia(link, { net: s.net }), {
				message: "Could not read the Dropbox folder: the connection failed.",
			});
		},
	);
	await withStandInNet(
		() => {},
		SHARE_NAMES,
		async (s) => {
			await assert.rejects(listShareFolderMedia(link, { net: s.net, timeoutMs: 50 }), {
				message: "Could not read the Dropbox folder: it took longer than 0.05 seconds.",
			});
		},
	);
	// Over the cap by its Content-Length (refused before the body is read), or by what it sends.
	for (const declared of [true, false]) {
		let hungUp = false;
		await withStandInNet(
			(_req, res) => {
				res.on("close", () => {
					hungUp = true;
				});
				res.writeHead(200, declared ? { "content-length": "1000" } : {});
				res.write("x".repeat(200));
			},
			SHARE_NAMES,
			async (s) => {
				await assert.rejects(listShareFolderMedia(link, { net: s.net, maxBytes: 100 }), {
					message: "Could not read the Dropbox folder: the page is larger than 100 bytes.",
				});
				await waitFor(() => hungUp);
			},
		);
	}
});

console.log("link-classify.test.ts: ok");
