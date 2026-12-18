/**
 * The desktop app's download of a feed item's or web page's media into its
 * library folder (lib/desktop/node/web-media.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { type AddressInfo, connect as connectTcp } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { downloadWebMedia, safeFileBase, WEB_MEDIA_DISK_RESERVE, webMediaKind } from "../lib/desktop/node/web-media";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A site at a public address, served from this machine through the socket stand-in. */
async function withSite(handler: Handler, run: (ctx: { dir: string; net: { connect: () => ReturnType<typeof connectTcp> }; hits: string[] }) => Promise<void>) {
	const hits: string[] = [];
	const server = http.createServer((req, res) => {
		hits.push(req.url ?? "");
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-media-"));
	try {
		await run({ dir, net: { connect: () => connectTcp(port, "127.0.0.1") }, hits });
	} finally {
		server.closeAllConnections();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const BYTES = Buffer.alloc(300_000, 7);

test("what a download is saved as goes by its content type, then by its address", () => {
	const u = (s: string) => new URL(s);
	assert.deepEqual(webMediaKind(u("https://x.example.com/a/ep.mp3?token=1"), "audio/mpeg"), { ext: "mp3", kind: "audio", type: "audio/mpeg" });
	assert.deepEqual(webMediaKind(u("https://x.example.com/download"), "video/mp4; codecs=avc1"), { ext: "mp4", kind: "video", type: "video/mp4" });
	assert.deepEqual(webMediaKind(u("https://x.example.com/clip.mov"), "application/octet-stream"), { ext: "mov", kind: "video", type: "video/quicktime" });
	assert.equal(webMediaKind(u("https://x.example.com/article"), "text/html; charset=utf-8"), null);
	assert.equal(webMediaKind(u("https://x.example.com/page.mp4"), "text/html"), null, "a page named like a video is still a page");
	assert.equal(webMediaKind(u("https://x.example.com/logo.svg"), "image/svg+xml"), null);
	assert.equal(safeFileBase('  a/b\\c: "d" <e>|f?*  '), "a b c d e f");
	assert.equal(safeFileBase("../.."), "media");
	assert.equal(safeFileBase("x".repeat(200)).length, 80);
});

test("a media file is saved whole under the item's name, and the same address is not downloaded twice", async () => {
	await withSite(
		(_req, res) => {
			res.writeHead(200, { "content-type": "audio/mpeg", "content-length": String(BYTES.length) });
			res.end(BYTES);
		},
		async ({ dir, net, hits }) => {
			const saved = await downloadWebMedia({ url: "http://93.184.216.7/audio/ep3.mp3", dir, name: "Episode 3: The / Return", net });
			assert.equal(saved.size, BYTES.length);
			assert.deepEqual([saved.kind, saved.type, saved.reused], ["audio", "audio/mpeg", false]);
			assert.match(saved.name, /^Episode 3 The Return [0-9a-f]{8}\.mp3$/);
			assert.equal(path.dirname(saved.file), dir);
			assert.ok(fs.readFileSync(saved.file).equals(BYTES));
			assert.deepEqual(fs.readdirSync(dir), [saved.name], "no partial file is left");

			const again = await downloadWebMedia({ url: "http://93.184.216.7/audio/ep3.mp3", dir, name: "Episode 3: The / Return", net });
			assert.deepEqual([again.file, again.reused], [saved.file, true]);
			assert.equal(hits.length, 1);
		},
	);
});

test("a redirect is followed and checked again; one to a private address is refused", async () => {
	await withSite(
		(req, res) => {
			if (req.url === "/go") return void res.writeHead(302, { location: "/files/clip.mp4" }).end();
			if (req.url === "/inside") return void res.writeHead(302, { location: "http://127.0.0.1/secret.mp4" }).end();
			res.writeHead(200, { "content-type": "video/mp4" });
			res.end(BYTES);
		},
		async ({ dir, net }) => {
			const saved = await downloadWebMedia({ url: "http://93.184.216.7/go", dir, net });
			assert.match(saved.name, /^go [0-9a-f]{8}\.mp4$/);
			assert.equal(saved.size, BYTES.length);
			await assert.rejects(downloadWebMedia({ url: "http://93.184.216.7/inside", dir, net }), /not allowed/i);
			await assert.rejects(downloadWebMedia({ url: "http://192.168.1.4/a.mp4", dir, net }), /not allowed/i);
			await assert.rejects(downloadWebMedia({ url: "file:///etc/passwd", dir, net }), /http/i);
		},
	);
});

test("refused, with nothing left on the disk: a page, an error, a file too large, a full disk, a download cut short", async () => {
	await withSite(
		(req, res) => {
			if (req.url === "/page") return void res.writeHead(200, { "content-type": "text/html" }).end("<html></html>");
			if (req.url === "/gone.mp4") return void res.writeHead(404).end();
			if (req.url === "/short.mp4") {
				res.writeHead(200, { "content-type": "video/mp4", "content-length": String(BYTES.length) });
				res.write(BYTES.subarray(0, 1000));
				setTimeout(() => res.destroy(), 50);
				return;
			}
			if (req.url === "/unsized.mp4") {
				res.writeHead(200, { "content-type": "video/mp4" });
				res.end(BYTES);
				return;
			}
			res.writeHead(200, { "content-type": "video/mp4", "content-length": String(BYTES.length) });
			res.end(BYTES);
		},
		async ({ dir, net }) => {
			const at = (p: string) => `http://93.184.216.7${p}`;
			await assert.rejects(downloadWebMedia({ url: at("/page"), dir, net }), /not a video, audio or image/);
			await assert.rejects(downloadWebMedia({ url: at("/gone.mp4"), dir, net }), /HTTP 404/);
			await assert.rejects(downloadWebMedia({ url: at("/big.mp4"), dir, net, maxBytes: 1000 }), /larger than/);
			await assert.rejects(downloadWebMedia({ url: at("/unsized.mp4"), dir, net, maxBytes: 1000 }), /larger than/, "counted when the site gives no length");
			await assert.rejects(downloadWebMedia({ url: at("/big.mp4"), dir, net, freeBytes: () => WEB_MEDIA_DISK_RESERVE + 1000 }), /not enough room/);
			await assert.rejects(downloadWebMedia({ url: at("/short.mp4"), dir, net }));
			assert.deepEqual(fs.readdirSync(dir), []);
		},
	);
});
