#!/usr/bin/env node
/**
 * A stand-in for ComfyUI, for trying the comfy-image sample without a
 * graphics card. It answers the four addresses the sample uses, on
 * 127.0.0.1:8188, and "generates" a picture by drawing one from the prompt's
 * text (the same prompt gives the same picture).
 *
 *   node desktop/examples/comfy-image/mock-comfy.mjs
 *   node desktop/examples/comfy-image/mock-comfy.mjs --port 8188 --delay 1500
 *
 * `--delay` is how long a picture takes, so the sample's polling is used.
 * It is packed into the sample's .aeplugin with the other files and never
 * runs there: a plugin's frame has no Node.
 *
 *   GET  /object_info/CheckpointLoaderSimple   the "installed" checkpoint
 *   POST /prompt                               queue a workflow → { prompt_id }
 *   GET  /history/<prompt_id>                  {} until ready, then the outputs
 *   GET  /view?filename=…&type=output          the PNG
 */
import http from "node:http";
import zlib from "node:zlib";

function option(name, fallback) {
	const at = process.argv.indexOf(`--${name}`);
	const value = at >= 0 ? Number(process.argv[at + 1]) : Number.NaN;
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

const PORT = option("port", 8188);
const DELAY_MS = option("delay", 1500);
const SIZE = 512;

/** prompt_id → { readyAt, filename, text } */
const jobs = new Map();
/** filename → PNG bytes */
const pictures = new Map();
let counter = 0;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function crc32(bytes) {
	let c = 0xffffffff;
	for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "ascii");
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
	return Buffer.concat([head, data, tail]);
}

function hash(text) {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h;
}

/** A 512×512 PNG: two colours taken from the prompt, blended corner to corner, with rings. */
function drawPng(text) {
	const h = hash(text);
	const a = [h & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff];
	const b = [255 - a[1], 255 - a[2], 255 - a[0]];
	const rings = 6 + ((h >>> 24) % 10);
	const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
	for (let y = 0; y < SIZE; y++) {
		const row = y * (SIZE * 3 + 1);
		raw[row] = 0;
		for (let x = 0; x < SIZE; x++) {
			const blend = (x + y) / (2 * SIZE);
			const wave = 0.5 + 0.5 * Math.sin((Math.hypot(x - SIZE / 2, y - SIZE / 2) / SIZE) * rings * Math.PI);
			for (let c = 0; c < 3; c++) raw[row + 1 + x * 3 + c] = Math.round((a[c] * (1 - blend) + b[c] * blend) * (0.6 + 0.4 * wave));
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(SIZE, 0);
	header.writeUInt32BE(SIZE, 4);
	header[8] = 8; // bits per channel
	header[9] = 2; // RGB
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", zlib.deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function json(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
	res.end(text);
}

function readBody(req, max = 1024 * 1024) {
	return new Promise((resolve, reject) => {
		const parts = [];
		let size = 0;
		req.on("data", (part) => {
			size += part.length;
			if (size > max) {
				reject(new Error("too large"));
				req.destroy();
			} else parts.push(part);
		});
		req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
		req.on("error", reject);
	});
}

/** The text of the first CLIPTextEncode node that has any: the positive prompt. */
function promptText(workflow) {
	for (const node of Object.values(workflow ?? {})) {
		if (node?.class_type === "CLIPTextEncode" && typeof node.inputs?.text === "string" && node.inputs.text.trim()) return node.inputs.text.trim();
	}
	return "";
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
	console.log(`[mock-comfy] ${req.method} ${url.pathname}${url.search}`);
	try {
		if (req.method === "GET" && url.pathname === "/system_stats") {
			return json(res, 200, { system: { comfyui_version: "mock" }, devices: [] });
		}
		if (req.method === "GET" && url.pathname === "/object_info/CheckpointLoaderSimple") {
			return json(res, 200, {
				CheckpointLoaderSimple: { input: { required: { ckpt_name: [["mock-checkpoint.safetensors"]] } }, output: ["MODEL", "CLIP", "VAE"] },
			});
		}
		if (req.method === "POST" && url.pathname === "/prompt") {
			const body = JSON.parse(await readBody(req));
			const text = promptText(body?.prompt);
			if (!text) return json(res, 400, { error: { type: "prompt_no_outputs", message: "The workflow has no prompt text." } });
			counter += 1;
			const id = `mock-${Date.now().toString(36)}-${counter}`;
			const filename = `action-editor_${String(counter).padStart(5, "0")}_.png`;
			pictures.set(filename, drawPng(text));
			jobs.set(id, { readyAt: Date.now() + DELAY_MS, filename, text });
			console.log(`[mock-comfy] queued ${id}: "${text.slice(0, 80)}"`);
			return json(res, 200, { prompt_id: id, number: counter, node_errors: {} });
		}
		if (req.method === "GET" && url.pathname.startsWith("/history/")) {
			const id = decodeURIComponent(url.pathname.slice("/history/".length));
			const job = jobs.get(id);
			if (!job || Date.now() < job.readyAt) return json(res, 200, {});
			return json(res, 200, {
				[id]: {
					outputs: { 9: { images: [{ filename: job.filename, subfolder: "", type: "output" }] } },
					status: { status_str: "success", completed: true },
				},
			});
		}
		if (req.method === "GET" && url.pathname === "/view") {
			const picture = pictures.get(url.searchParams.get("filename") ?? "");
			if (!picture) return json(res, 404, { error: "no such file" });
			res.writeHead(200, { "content-type": "image/png", "content-length": picture.length });
			return res.end(picture);
		}
		return json(res, 404, { error: "not found" });
	} catch (err) {
		return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
	}
});

server.on("error", (err) => {
	console.error(`[mock-comfy] could not listen on 127.0.0.1:${PORT}: ${err.message}`);
	process.exit(1);
});
// This computer only, as a real ComfyUI listens by default.
server.listen(PORT, "127.0.0.1", () => {
	console.log(`[mock-comfy] a stand-in ComfyUI on http://127.0.0.1:${PORT} (a picture takes ${DELAY_MS} ms). Ctrl+C stops it.`);
});
