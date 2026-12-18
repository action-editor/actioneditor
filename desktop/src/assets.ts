/**
 * Files the editor would fetch from the network, served from this computer:
 * model weights (Hugging Face, GitHub's raw host) and fonts (Google Fonts).
 *
 * A small server on a loopback port holds them, and the app's session sends a
 * request there when the file is on disk (`localUrlFor`). A file the app does
 * not have is left alone: online it comes from the network as it always did,
 * offline it fails at once.
 *
 * Models are looked for in the user's own folder first (packs downloaded
 * later), then in the set that ships with the app.
 *
 * Who is answered, and with which CORS headers, is decided for each request
 * in lib/desktop/asset-access.ts: the Host header must be this server's own
 * address, and only the app's two origins may read what is not a public file.
 */
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { app } from "electron";
import { assetAccess } from "../../lib/desktop/asset-access";
import {
	fontFileName,
	fontRequestsFor,
	fontStylesheet,
	mirrorPathFor,
} from "../../lib/desktop/model-mirror-map";
import { handleLocalAiApi } from "./comfy";
import { log } from "./log";
import { handleLibrary } from "./library";
import { llmPort } from "./native/helpers";
import { handleMedia } from "./native/media";
import { handleStt } from "./native/stt";
import { appOrigins } from "./origins";

const MIME: Record<string, string> = {
	".json": "application/json",
	".txt": "text/plain; charset=utf-8",
	".wasm": "application/wasm",
	".ttf": "font/ttf",
	".css": "text/css; charset=utf-8",
};

let origin = "";
let port = 0;
/** Refusals written to the log this launch; a page that keeps knocking must not fill it. */
let refusalsLogged = 0;
const REFUSALS_LOGGED_MAX = 30;
let modelDirs: string[] = [];
let fontDir = "";

function shippedDir(name: string): string {
	if (app.isPackaged) return path.join(process.resourcesPath, name);
	return path.resolve(__dirname, "..", "resources", name);
}

/** Where a model pack downloaded on this computer is kept. */
export function userModelsDir(): string {
	return path.join(app.getPath("userData"), "models");
}

/** The file for a relative model path, in the first folder that has it. */
function findModel(relative: string): string | null {
	for (const dir of modelDirs) {
		const file = path.join(dir, ...relative.split("/"));
		// mirrorPathFor refuses `..`; this is the second lock on the same door.
		if (!file.startsWith(dir + path.sep)) continue;
		try {
			if (fs.statSync(file).isFile()) return file;
		} catch {
			/* next folder */
		}
	}
	return null;
}

function hasFont(fileName: string): boolean {
	try {
		return fs.statSync(path.join(fontDir, fileName)).isFile();
	} catch {
		return false;
	}
}

/** The file on this computer for a model's network address, or null when the app does not hold it. */
export function modelFileFor(url: string): string | null {
	const relative = mirrorPathFor(url);
	return relative ? findModel(relative) : null;
}

/** This server's address, for the parts of the app that hand out their own paths on it. */
export function assetOrigin(): string {
	return origin;
}

/** This server's port, picked at start: one of the app's own, which no plugin's request may name. 0 before it is up. */
export function assetPort(): number {
	return port;
}

/** Where a page sends a media file to be converted on this computer (`/media/<operation>`). */
export function mediaUrl(): string {
	return `${origin}/media`;
}

/** Where a page sends a media file to be captioned on this computer. */
export function sttUrl(): string {
	return `${origin}/stt`;
}

/** Where a page reaches the local language model: this server passes it on. */
export function llmBaseUrl(): string {
	return `${origin}/llm`;
}

/**
 * Pass a request on to llama-server and stream its answer back. llama-server
 * checks the key itself; this only adds the headers the app's own page needs
 * to read the answer (`cors`, from lib/desktop/asset-access.ts).
 */
function proxyLlm(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>, pathAndQuery: string): void {
	const port = llmPort();
	if (!port) {
		send(res, 503, { "content-type": "application/json" }, JSON.stringify({ error: "no language model is running" }));
		return;
	}
	const headers = { ...req.headers, host: `127.0.0.1:${port}` };
	delete headers.origin;
	const upstream = http.request({ host: "127.0.0.1", port, method: req.method, path: pathAndQuery, headers }, (answer) => {
		const out: Record<string, string | string[]> = {};
		for (const [key, value] of Object.entries(answer.headers)) {
			if (value !== undefined && !key.startsWith("access-control-")) out[key] = value;
		}
		res.writeHead(answer.statusCode ?? 502, { ...out, ...cors });
		answer.pipe(res);
	});
	upstream.on("error", () => {
		if (!res.headersSent) send(res, 502, {});
		else res.destroy();
	});
	res.on("close", () => upstream.destroy());
	req.pipe(upstream);
}

/**
 * The address on this computer that answers for `url`, or null when the app
 * holds no copy and the request should go out as it is.
 */
export function localUrlFor(url: string): string | null {
	if (!origin) return null;
	const model = mirrorPathFor(url);
	if (model) {
		if (!findModel(model)) return null;
		return `${origin}/models/${model.split("/").map(encodeURIComponent).join("/")}`;
	}
	const fonts = fontRequestsFor(url);
	if (fonts) {
		// Only when every family asked for is here: a partial answer would leave a family missing with no fallback to Google.
		// One kept weight is enough for a family: the stylesheet lists the weights on disk and the browser draws the
		// others from the nearest (the app keeps 400 and 700, and a page may ask for 300 to 800).
		const complete = fonts.every((f) => [...f.weights, 400].some((weight) => hasFont(fontFileName(f.family, weight))));
		if (!complete) return null;
		return `${origin}/fonts/css${new URL(url).search}`;
	}
	return null;
}

/** The CORS headers for the request are on `res` already (`handle`); these are added to them. */
function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: string): void {
	res.writeHead(status, headers);
	res.end(body);
}

/** One file, whole or the byte range asked for. Large model files are read in ranges. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type?: string, cache = true): void {
	let size: number;
	try {
		size = fs.statSync(file).size;
	} catch {
		send(res, 404, {});
		return;
	}
	const base: Record<string, string> = {
		"content-type": type || (MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream"),
		"accept-ranges": "bytes",
		// Model and font files never change; a user's own file can, under the same address.
		"cache-control": cache ? "public, max-age=31536000, immutable" : "no-store",
	};
	let start = 0;
	let end = size - 1;
	let status = 200;
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
	if (range && (range[1] || range[2])) {
		if (range[1]) {
			start = Number(range[1]);
			if (range[2]) end = Math.min(Number(range[2]), size - 1);
		} else {
			start = Math.max(0, size - Number(range[2]));
		}
		if (start > end || start >= size) {
			send(res, 416, { "content-range": `bytes */${size}` });
			return;
		}
		status = 206;
		base["content-range"] = `bytes ${start}-${end}/${size}`;
	}
	base["content-length"] = String(end - start + 1);
	res.writeHead(status, base);
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	const stream = fs.createReadStream(file, { start, end });
	stream.on("error", () => res.destroy());
	stream.pipe(res);
}

function handle(req: IncomingMessage, res: ServerResponse): void {
	let url: URL | null = null;
	try {
		url = new URL(req.url ?? "/", origin);
	} catch {
		/* answered below, once the caller is known */
	}
	// Before anything else: is this caller answered at all, and may a page read the answer?
	const access = assetAccess({
		host: req.headers.host,
		origin: req.headers.origin,
		method: req.method,
		path: url?.pathname ?? "",
		port,
		appOrigins: appOrigins(),
	});
	const cors = access.headers;
	if (!access.serve) {
		if (refusalsLogged < REFUSALS_LOGGED_MAX) {
			refusalsLogged++;
			// The path without its query: a library address carries the key there.
			const from = access.caller === "bad-host" ? `host ${String(req.headers.host).slice(0, 80)}` : `origin ${String(req.headers.origin).slice(0, 80)}`;
			log("assets", `refused ${req.method} ${(url?.pathname ?? "?").slice(0, 120)} from ${from}`);
		}
		res.writeHead(access.status, cors);
		res.end();
		return;
	}
	// On the answer whichever branch writes it; the handlers that are passed `cors` send the same again.
	for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
	if (req.method === "OPTIONS") {
		send(res, 204, {});
		return;
	}
	if (!url) {
		send(res, 400, {});
		return;
	}
	if (url.pathname.startsWith("/llm/")) {
		proxyLlm(req, res, cors, url.pathname.slice("/llm".length) + url.search);
		return;
	}
	if (url.pathname.startsWith("/library/")) {
		void handleLibrary(req, res, cors, url, sendFile);
		return;
	}
	if (url.pathname.startsWith("/media/")) {
		void handleMedia(req, res, cors, url.pathname.slice("/media/".length), url.searchParams);
		return;
	}
	// Local AI: the GPU panel's job API in front of the person's own ComfyUI (desktop/src/comfy.ts).
	if (url.pathname.startsWith("/api/v1/")) {
		void handleLocalAiApi(req, res, url);
		return;
	}
	if (url.pathname === "/stt") {
		void handleStt(req, res, cors, modelFileFor);
		return;
	}
	// Kept for plugin files (`/plugins/<id>/<token>/…`), which a later stage serves:
	// "How it runs". Nothing else may take this prefix.
	if (url.pathname === "/plugins" || url.pathname.startsWith("/plugins/")) {
		send(res, 404, {});
		return;
	}
	if (req.method !== "GET" && req.method !== "HEAD") {
		send(res, 405, {});
		return;
	}
	if (url.pathname.startsWith("/models/")) {
		// Run the path through the same check a request URL gets, by its Hugging Face or host form.
		const relative = url.pathname.slice("/models/".length);
		let decoded: string[];
		try {
			decoded = relative.split("/").map(decodeURIComponent);
		} catch {
			send(res, 400, {});
			return;
		}
		if (decoded.some((part) => !part || part === "." || part === ".." || /[\\/\0:]/.test(part))) {
			send(res, 400, {});
			return;
		}
		const file = findModel(decoded.join("/"));
		if (!file) {
			send(res, 404, {});
			return;
		}
		sendFile(req, res, file);
		return;
	}
	if (url.pathname === "/fonts/css") {
		const requests = fontRequestsFor(`https://fonts.googleapis.com/css2${url.search}`);
		const css = requests ? fontStylesheet(requests, hasFont, `${origin}/fonts/files`) : "";
		send(res, 200, { "content-type": MIME[".css"], "cache-control": "no-store" }, css);
		return;
	}
	if (url.pathname.startsWith("/fonts/files/")) {
		const name = path.basename(decodeURIComponent(url.pathname.slice("/fonts/files/".length)));
		if (!/^[A-Za-z0-9-]+\.ttf$/.test(name) || !hasFont(name)) {
			send(res, 404, {});
			return;
		}
		sendFile(req, res, path.join(fontDir, name));
		return;
	}
	send(res, 404, {});
}

/** Start the server on a free loopback port. Resolves with its address. */
export function startAssetServer(): Promise<string> {
	modelDirs = [userModelsDir(), shippedDir("models")];
	fontDir = shippedDir("fonts");
	return new Promise((resolve, reject) => {
		const server = http.createServer(handle);
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			port = (server.address() as AddressInfo).port;
			origin = `http://127.0.0.1:${port}`;
			log("assets", `serving models from ${modelDirs.join(", ")} and fonts from ${fontDir} at ${origin}`);
			resolve(origin);
		});
	});
}
