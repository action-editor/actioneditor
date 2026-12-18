/**
 * Routes that fetch a URL someone typed and answer with the bytes from this
 * origin: they read only the hosts they name (each redirect checked again),
 * cap what they read, and never answer with an upstream type that a browser
 * would run as a page here (HTML, SVG), so a stored file is never script on
 * this site.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { GET as socialAvatar } from "../app/api/social-avatar/route";
import { safeServedType, streamedReadHeaders } from "../lib/storage/serve-read";
import { readAllowedUrlBytes, readStoredOrPublicUrlBytes, UrlReadError } from "../lib/util/url-bytes";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

type Respond = (url: string, init?: RequestInit) => Response;

async function withFetch<T>(respond: Respond, fn: () => Promise<T>): Promise<{ result: T; asked: string[]; inits: (RequestInit | undefined)[] }> {
	const original = globalThis.fetch;
	const asked: string[] = [];
	const inits: (RequestInit | undefined)[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		asked.push(String(input));
		inits.push(init);
		return respond(String(input), init);
	}) as typeof fetch;
	try {
		return { result: await fn(), asked, inits };
	} finally {
		globalThis.fetch = original;
	}
}

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const onlyGood = (u: URL) => u.hostname === "good.test";

test("an allowed read follows a redirect only to an allowed host, by hand", async () => {
	const ok = await withFetch(
		(url) =>
			url.startsWith("https://good.test/a")
				? new Response(null, { status: 302, headers: { location: "https://good.test/b" } })
				: new Response(png, { headers: { "content-type": "image/png" } }),
		() => readAllowedUrlBytes("https://good.test/a", onlyGood),
	);
	assert.equal(ok.result.bytes.byteLength, png.byteLength);
	assert.deepEqual(ok.asked, ["https://good.test/a", "https://good.test/b"]);
	assert.ok(ok.inits.every((i) => i?.redirect === "manual"), "fetch never follows a redirect itself");

	await assert.rejects(
		withFetch(
			() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
			() => readAllowedUrlBytes("https://good.test/a", onlyGood),
		),
		(err: unknown) => err instanceof UrlReadError && err.reason === "refused",
	);
	await assert.rejects(
		withFetch(() => new Response(png), () => readAllowedUrlBytes("https://evil.test/a", onlyGood)),
		(err: unknown) => err instanceof UrlReadError && err.reason === "refused",
	);
});

test("an allowed read stops at its cap", async () => {
	await assert.rejects(
		withFetch(
			() => new Response(new Uint8Array(2048)),
			() => readAllowedUrlBytes("https://good.test/big", onlyGood, { cap: 1024 }),
		),
		(err: unknown) => err instanceof UrlReadError && err.reason === "too-large",
	);
});

test("a URL that is not our storage goes through the public-only reader", async () => {
	await assert.rejects(
		readStoredOrPublicUrlBytes("https://looks-public.test/room.glb", {
			net: { lookup: async () => [{ address: "10.0.0.7", family: 4 }] },
		}),
		(err: unknown) => err instanceof UrlReadError && err.reason === "refused",
	);
	await assert.rejects(
		readStoredOrPublicUrlBytes("http://127.0.0.1:8080/storage/v1/object/public/x.glb"),
		(err: unknown) => err instanceof UrlReadError && err.reason === "refused",
		"a Supabase-shaped path on a host that is not ours is not ours",
	);
});

test("streamed storage reads: media keeps its type and ranges, anything else downloads", () => {
	assert.equal(safeServedType("video/mp4"), "video/mp4");
	assert.equal(safeServedType("audio/mpeg; charset=x"), "audio/mpeg");
	assert.equal(safeServedType("image/webp"), "image/webp");
	for (const t of ["text/html", "image/svg+xml", "application/xhtml+xml", "application/javascript", "", null]) {
		assert.equal(safeServedType(t), "application/octet-stream", String(t));
	}

	const video = streamedReadHeaders(
		new Headers({
			"content-type": "video/mp4",
			"content-length": "100",
			"content-range": "bytes 0-99/5000",
			"accept-ranges": "bytes",
			etag: '"e"',
		}),
		{ "Cache-Control": "private, no-store" },
	);
	assert.equal(video.get("content-type"), "video/mp4");
	assert.equal(video.get("content-range"), "bytes 0-99/5000", "a video still seeks");
	assert.equal(video.get("accept-ranges"), "bytes");
	assert.equal(video.get("content-disposition"), null);
	assert.equal(video.get("x-content-type-options"), "nosniff");
	assert.equal(video.get("content-security-policy"), "sandbox");

	const page = streamedReadHeaders(new Headers({ "content-type": "text/html" }), {});
	assert.equal(page.get("content-type"), "application/octet-stream");
	assert.equal(page.get("content-disposition"), "attachment");
	assert.equal(page.get("content-security-policy"), "sandbox");

	for (const route of ["lib/storage/serve-read.ts", "app/api/share-links/file/[token]/route.ts"]) {
		assert.match(read(route), /streamedReadHeaders\(upstream\.headers,/, route);
		assert.doesNotMatch(read(route), /PASS_HEADERS = \["content-type"/, route);
	}
});

const avatarAt = (url: string) =>
	socialAvatar(new AppRequest(`http://localhost/api/social-avatar?url=${encodeURIComponent(url)}&name=Ann`));

test("social avatars: raster images only, redirects held to the allowlist", async () => {
	const good = await withFetch(
		() => new Response(png, { headers: { "content-type": "image/png" } }),
		() => avatarAt("https://scontent.fbcdn.net/a.png"),
	);
	assert.equal(good.result.headers.get("content-type"), "image/png");
	assert.equal(good.result.headers.get("x-content-type-options"), "nosniff");
	assert.equal(good.result.headers.get("content-security-policy"), "sandbox");

	const svg = await withFetch(
		() => new Response("<svg onload=alert(1)>", { headers: { "content-type": "image/svg+xml" } }),
		() => avatarAt("https://scontent.fbcdn.net/a.svg"),
	);
	assert.match(await svg.result.text(), /<text /, "the upstream SVG is replaced by the initials");

	const hop = await withFetch(
		() => new Response(null, { status: 302, headers: { location: "https://evil.test/x.png" } }),
		() => avatarAt("https://scontent.fbcdn.net/a.png"),
	);
	assert.deepEqual(hop.asked, ["https://scontent.fbcdn.net/a.png"], "the redirect off the allowlist is not followed");

	for (const host of ["d123.cloudfront.net", "x.akamaihd.net", "storage.googleusercontent.com"]) {
		const open = await withFetch(() => new Response(png, { headers: { "content-type": "image/png" } }), () => avatarAt(`https://${host}/a.png`));
		assert.deepEqual(open.asked, [], `${host}: anyone can publish there`);
	}
});

test("the set tour, avatar proxy and still fetch answer fixed types", () => {
	const tour = read("app/api/sets/[setId]/file/[...asset]/route.ts");
	assert.match(tour, /readStoredOrPublicUrlBytes\(url,/);
	assert.match(tour, /kind === "model" \? "model\/gltf-binary"/);
	assert.match(tour, /"X-Content-Type-Options": "nosniff"/);
	assert.doesNotMatch(tour, /await fetch\(/);
	assert.match(tour, /setMayServeModel\(supabase, set, \{ kind: "avatar", refId: set\.walker_avatar_id \}\)/);
	assert.match(tour, /setMayServeModel\(supabase, set, \{ kind: place\.kind, refId: place\.refId \}\)/);

	const still = read("app/api/ai-content/fetch-still/route.ts");
	assert.doesNotMatch(still, /endsWith\("\.supabase\.co"\)/);
	assert.match(still, /"X-Content-Type-Options": "nosniff"/);

	for (const p of ["lib/sets/cuboid-glb.ts", "app/api/avatars/[avatarId]/looks-dedupe/route.ts", "lib/product-lab/zip-pack.ts"]) {
		assert.match(read(p), /readStoredOrPublicUrlBytes\(url, \{ cap:/, p);
	}
});
