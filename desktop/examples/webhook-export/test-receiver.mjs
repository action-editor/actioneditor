#!/usr/bin/env node
/**
 * A stand-in for the service the webhook sample sends to: a small server on
 * this computer, so the sample can be tried with no network at all.
 *
 *     node desktop/examples/webhook-export/test-receiver.mjs [port]
 *
 * It listens on 127.0.0.1:8787 (the port the sample's plugin.json names) and
 * prints, for every request, its method, its address, its headers and how
 * many bytes arrived. Nothing is kept.
 *
 *   POST /upload         reads the body and answers { ok, size, name }
 *   ANY  /echo           answers with the request's own headers and body
 *   GET  /redirect-out   sends the request on to port 8788, which the sample may not reach
 *   GET  /large          answers with 30 MB, more than a plugin's request may read
 *   GET  /sample.png     a one-pixel picture, for trying media.add({ url })
 *
 * Not part of the plugin: scripts/desktop/pack-example.mjs leaves it out of the package.
 */
import http from "node:http";

const port = Number(process.argv[2] ?? 8787);
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function json(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
	res.end(body);
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
	const chunks = [];
	let size = 0;
	req.on("data", (chunk) => {
		size += chunk.length;
		// Kept only for /echo, and only when small.
		if (url.pathname === "/echo" && size <= 64 * 1024) chunks.push(chunk);
	});
	req.on("end", () => {
		console.log(`${new Date().toISOString()} ${req.method} ${url.pathname}${url.search}`);
		for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) console.log(`    ${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
		console.log(`    received ${size} bytes`);
		if (url.pathname === "/upload" && req.method === "POST") {
			json(res, 200, { ok: true, size, name: url.searchParams.get("name") ?? "" });
		} else if (url.pathname === "/echo") {
			json(res, 200, { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
		} else if (url.pathname === "/redirect-out") {
			res.writeHead(302, { location: "http://127.0.0.1:8788/elsewhere" });
			res.end();
		} else if (url.pathname === "/large") {
			const total = 30 * 1024 * 1024;
			res.writeHead(200, { "content-type": "application/octet-stream", "content-length": total });
			const block = Buffer.alloc(1024 * 1024);
			let sent = 0;
			const more = () => {
				while (sent < total) {
					sent += block.length;
					if (!res.write(block)) return res.once("drain", more);
				}
				res.end();
			};
			res.on("error", () => {});
			more();
		} else if (url.pathname === "/sample.png") {
			res.writeHead(200, { "content-type": "image/png", "content-length": PIXEL.length });
			res.end(PIXEL);
		} else {
			json(res, 404, { ok: false, error: "nothing here" });
		}
	});
});

server.listen(port, "127.0.0.1", () => {
	console.log(`test receiver listening on http://127.0.0.1:${port} (Ctrl+C to stop)`);
});
