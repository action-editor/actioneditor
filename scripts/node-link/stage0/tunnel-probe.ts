// What a Cloudflare quick tunnel does to long polls, SSE,
// large blobs, Range, CORS and many requests in flight. Usage:
//   pnpm exec tsx scripts/node-link/stage0/tunnel-probe.ts [--holds 25,60,95,110] [--inflight 210]
// Uses the app's own cloudflared fetch (pinned checksum), kept in $NODE_LINK_PROBE_DIR or the OS temp folder.
import { createHash, randomBytes } from "node:crypto";
import { Resolver } from "node:dns";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { ensureCloudflared, startQuickTunnel } from "../../../lib/desktop/node/quick-tunnel";

const arg = (name: string, dflt: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : dflt;
};
const HOLDS = arg("holds", "25,60,95,110").split(",").map(Number);
const INFLIGHT = Number(arg("inflight", "210"));
const BLOB_MB = Number(arg("blob-mb", "50"));
const ORIGIN = "https://www.actioneditor.com";

const blob = randomBytes(BLOB_MB * 1024 * 1024);
const blobSha = createHash("sha256").update(blob).digest("hex");
let uploadedSha = "";

const cors = { "access-control-allow-origin": ORIGIN, "access-control-allow-headers": "content-type, x-node-sig", "access-control-allow-methods": "GET, POST, PUT", "access-control-max-age": "600" };
const server = http.createServer((req, res) => {
	const u = new URL(req.url ?? "/", "http://x");
	if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
	if (u.pathname === "/hold") {
		const s = Number(u.searchParams.get("s") ?? "1");
		const t = setTimeout(() => { res.writeHead(200, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify({ held: s })); }, s * 1000);
		req.on("close", () => clearTimeout(t));
		return;
	}
	if (u.pathname === "/sse") {
		res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" });
		let n = 0;
		const iv = setInterval(() => { res.write(`data: ${n++} ${Date.now()}\n\n`); if (n >= 8) { clearInterval(iv); res.end(); } }, 1000);
		return;
	}
	if (u.pathname === "/chunked") {
		res.writeHead(200, { ...cors, "content-type": "application/x-ndjson" });
		let n = 0;
		const iv = setInterval(() => { res.write(`${JSON.stringify({ n: n++, t: Date.now() })}\n`); if (n >= 8) { clearInterval(iv); res.end(); } }, 1000);
		return;
	}
	if (u.pathname === "/blob" && req.method === "GET") {
		const range = req.headers.range;
		const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
		if (m) {
			const start = Number(m[1]);
			const end = m[2] ? Number(m[2]) : blob.length - 1;
			res.writeHead(206, { ...cors, "content-range": `bytes ${start}-${end}/${blob.length}`, "content-length": end - start + 1, "accept-ranges": "bytes" });
			res.end(blob.subarray(start, end + 1));
		} else {
			res.writeHead(200, { ...cors, "content-length": blob.length, "accept-ranges": "bytes", "content-type": "application/octet-stream" });
			res.end(blob);
		}
		return;
	}
	if (u.pathname === "/blob" && req.method === "PUT") {
		const h = createHash("sha256");
		let n = 0;
		req.on("data", (d: Buffer) => { h.update(d); n += d.length; });
		req.on("end", () => { uploadedSha = h.digest("hex"); res.writeHead(200, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify({ bytes: n, sha256: uploadedSha })); });
		return;
	}
	res.writeHead(404, cors);
	res.end();
});

const resolver = new Resolver();
resolver.setServers(["1.1.1.1", "8.8.8.8"]);
const agent = new https.Agent({
	keepAlive: true,
	maxSockets: 1000,
	lookup: (host, opts, cb) => {
		resolver.resolve4(host, (err, addrs) => {
			if (err) return (cb as (e: Error) => void)(err);
			if ((opts as { all?: boolean }).all) (cb as (e: null, a: { address: string; family: number }[]) => void)(null, addrs.map((a) => ({ address: a, family: 4 })));
			else (cb as (e: null, a: string, f: number) => void)(null, addrs[0], 4);
		});
	},
});
/** fetch over node:https with the public resolver. Enough of fetch for this probe. */
function fetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer; signal?: AbortSignal; duplex?: string } = {}): Promise<Response> {
	return new Promise((resolve, reject) => {
		const req = https.request(url, { method: init.method ?? "GET", headers: init.headers, agent, signal: init.signal }, (res) => {
			const headers = new Headers();
			for (const [k, v] of Object.entries(res.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
			const body = res.statusCode === 204 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
			resolve(new Response(body, { status: res.statusCode ?? 0, headers }));
		});
		req.on("error", reject);
		if (init.body) req.end(init.body);
		else req.end();
	});
}

const report: Record<string, unknown> = {};
const ms = (t: number) => Date.now() - t;

async function main() {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const dir = process.env.NODE_LINK_PROBE_DIR ?? path.join(os.tmpdir(), "node-link-probe");
	const program = await ensureCloudflared({ dir: path.join(dir, "bin"), log: () => {} });
	const tunnel = await startQuickTunnel({ program, port, home: path.join(dir, "home"), log: () => {} });
	const base = tunnel.url;
	console.error(`tunnel ${base} -> 127.0.0.1:${port}`);
	try {
		// The address takes a few seconds to resolve after cloudflared prints it.
		for (let i = 0; i < 30; i++) {
			try { const r = await fetch(`${base}/hold?s=0`); if (r.ok) break; } catch {}
			await new Promise((r) => setTimeout(r, 2000));
		}

		const pre = await fetch(`${base}/hold?s=0`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "x-node-sig" } });
		report.corsPreflight = { status: pre.status, allowOrigin: pre.headers.get("access-control-allow-origin"), allowHeaders: pre.headers.get("access-control-allow-headers") };

		report.holds = await Promise.all(HOLDS.map(async (s) => {
			const t = Date.now();
			try { const r = await fetch(`${base}/hold?s=${s}`, { signal: AbortSignal.timeout((s + 30) * 1000) }); const body = await r.text(); return { s, status: r.status, ms: ms(t), body: body.slice(0, 80) }; }
			catch (e) { return { s, error: String(e), ms: ms(t) }; }
		}));

		for (const kind of ["sse", "chunked"]) {
			const t = Date.now();
			const r = await fetch(`${base}/${kind}`);
			const arrivals: number[] = [];
			const reader = r.body!.getReader();
			for (;;) { const { done } = await reader.read(); if (done) break; arrivals.push(ms(t)); }
			report[kind] = { status: r.status, contentType: r.headers.get("content-type"), chunkArrivalsMs: arrivals, streamed: arrivals.length > 2 && arrivals[arrivals.length - 1] - arrivals[0] > 4000 };
		}

		{
			const t = Date.now();
			const r = await fetch(`${base}/blob`, { method: "PUT", body: blob, headers: { "content-type": "application/octet-stream" } });
			const body = await r.text();
			report.upload = { status: r.status, ms: ms(t), mbps: r.ok ? +((BLOB_MB * 8) / (ms(t) / 1000)).toFixed(1) : null, shaMatches: uploadedSha === blobSha, body: body.slice(0, 200) };
		}
		{
			const t = Date.now();
			const r = await fetch(`${base}/blob`);
			const got = Buffer.from(await r.arrayBuffer());
			report.download = { status: r.status, ms: ms(t), mbps: +((BLOB_MB * 8) / (ms(t) / 1000)).toFixed(1), shaMatches: createHash("sha256").update(got).digest("hex") === blobSha };
		}
		{
			const start = 10 * 1024 * 1024;
			const r = await fetch(`${base}/blob`, { headers: { range: `bytes=${start}-${start + 1023}` } });
			const got = Buffer.from(await r.arrayBuffer());
			report.range = { status: r.status, contentRange: r.headers.get("content-range"), bytes: got.length, matches: got.equals(blob.subarray(start, start + 1024)) };
		}

		{
			const t = Date.now();
			const all = await Promise.all(Array.from({ length: INFLIGHT }, () => fetch(`${base}/hold?s=8`).then((r) => r.status).catch(() => -1)));
			const counts: Record<string, number> = {};
			for (const s of all) counts[s] = (counts[s] ?? 0) + 1;
			report.inflight = { requests: INFLIGHT, statusCounts: counts, ms: ms(t) };
		}
	} finally {
		tunnel.stop();
		server.close();
	}
	console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
