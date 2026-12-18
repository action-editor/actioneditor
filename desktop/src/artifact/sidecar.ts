/**
 * The artifact editor's helper: the desktop app's main-process code, run
 * under Node by the copied app's own Electron binary (ELECTRON_RUN_AS_NODE=1).
 *
 * The editor page (an installed Claude artifact) starts it with full access
 * and talks to it over stdin and stdout, one JSON message per line
 * (protocol.ts). It answers the same `desktop:*` calls the Electron app does,
 * from the same handlers (bridge.ts), and carries the requests the page is
 * not allowed to make: to this helper's loopback asset server (library media,
 * FFmpeg, captions, the language model) and to other hosts (model downloads,
 * public feeds).
 *
 * stdout belongs to the protocol. Anything else that writes there (the log
 * falls back to it) goes to stderr instead.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { startAgentIfEnabled, stopAgent } from "../agent";
import { localUrlFor, startAssetServer } from "../assets";
import { registerBridge } from "../bridge";
import { initLog, log } from "../log";
import { stopLlm } from "../native/helpers";
import { app, eventFor, handlers, sendHandlers, setPageLine } from "./electron-shim";
import { isWireBytes, type HelperToPage, type PageToHelper } from "./protocol";

const out = process.stdout;
const writeOut = out.write.bind(out) as (chunk: string, cb?: (err?: Error | null) => void) => boolean;
// Everything but the protocol goes to stderr.
(out as unknown as { write: typeof process.stderr.write }).write = process.stderr.write.bind(process.stderr);

/** One line to the page; resolves once it can take more (large answers wait for the pipe). */
function emit(message: HelperToPage): Promise<void> {
	const line = `${JSON.stringify(message)}\n`;
	if (writeOut(line)) return Promise.resolve();
	return new Promise((resolve) => out.once("drain", () => resolve()));
}

/* ---------- bytes in arguments ---------- */

function decodeArgs(value: unknown): unknown {
	if (isWireBytes(value)) {
		const buf = Buffer.from(value.__aeBytes, "base64");
		return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
	}
	if (Array.isArray(value)) return value.map(decodeArgs);
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeArgs(v)]));
	}
	return value;
}

function encodeResult(value: unknown): unknown {
	if (value instanceof ArrayBuffer) return { __aeBytes: Buffer.from(value).toString("base64") };
	if (ArrayBuffer.isView(value)) return { __aeBytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
	if (Array.isArray(value)) return value.map(encodeResult);
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeResult(v)]));
	}
	return value;
}

/* ---------- asking the page ---------- */

let nextAsk = 1;
const asks = new Map<number, (value: unknown) => void>();

setPageLine({
	ask: (kind, payload) =>
		new Promise((resolve) => {
			const id = nextAsk++;
			asks.set(id, resolve);
			void emit({ t: "ask", id, kind, payload });
		}),
	event: (ch, args) => void emit({ t: "event", ch, args: encodeResult(args) as unknown[] }),
});

/* ---------- calls ---------- */

async function invoke(id: number, ch: string, args: unknown[]): Promise<void> {
	const handler = handlers.get(ch);
	if (!handler) {
		await emit({ t: "result", id, ok: false, error: `nothing answers ${ch} here` });
		return;
	}
	try {
		const value = await handler(eventFor(), ...(decodeArgs(args) as unknown[]));
		await emit({ t: "result", id, ok: true, value: encodeResult(value ?? null) });
	} catch (err) {
		await emit({ t: "result", id, ok: false, error: err instanceof Error ? err.message : String(err) });
	}
}

function sendTo(ch: string, args: unknown[]): void {
	for (const fn of sendHandlers.get(ch) ?? []) {
		try {
			fn(eventFor(), ...(decodeArgs(args) as unknown[]));
		} catch (err) {
			log("artifact", `${ch} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

/* ---------- the request tunnel ---------- */

const inflight = new Map<number, AbortController>();
/** A request's body arrives as base64 lines of up to this many bytes. */
const CHUNK = 1024 * 1024;
const DROP_HEADERS = new Set(["host", "origin", "referer", "content-length", "connection", "cookie", "accept-encoding"]);

/** The body the page wrote to temp files, read back in order and removed once sent. */
function filesBody(files: string[]): Readable {
	const tmp = os.tmpdir();
	const safe = files.filter((f) => path.resolve(f).startsWith(tmp + path.sep) && path.basename(f).startsWith("ae-upload-"));
	return Readable.from(
		(async function* () {
			try {
				for (const file of safe) {
					for await (const chunk of fs.createReadStream(file)) yield chunk as Buffer;
				}
			} finally {
				for (const file of safe) fs.rm(file, { force: true }, () => {});
			}
		})(),
	);
}

/** Types for the app copy's own files (appFile). */
const APP_FILE_TYPES: Record<string, string> = {
	wasm: "application/wasm",
	json: "application/json",
	txt: "text/plain; charset=utf-8",
	gz: "application/gzip",
	vrm: "model/gltf-binary",
};

/**
 * A large file the artifact leaves out (scripts/artifact/build.mjs, step 3b),
 * from this app copy's Resources/server/public, when it is the size the page
 * expects: an older copy's WebAssembly must not meet newer code.
 */
async function appFile(m: Extract<PageToHelper, { t: "http" }>, url: URL, signal: AbortSignal): Promise<void> {
	const root = path.join(process.resourcesPath || "", "server", "public");
	const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
	const file = path.resolve(root, rel);
	const expected = Number(url.searchParams.get("size"));
	let size = -1;
	try {
		if (file.startsWith(root + path.sep)) size = fs.statSync(file).size;
	} catch {
		/* not there */
	}
	if (size < 0 || (expected && size !== expected)) {
		log("artifact", `app file ${rel}: ${size < 0 ? "missing" : `size ${size}, page expects ${expected}`}`);
		await emit({ t: "http-head", id: m.id, status: 404, statusText: "Not Found", headers: [["content-type", "text/plain"]], url: m.url });
		await emit({ t: "http-end", id: m.id });
		return;
	}
	const type = APP_FILE_TYPES[rel.split(".").pop() || ""] || "application/octet-stream";
	await emit({ t: "http-head", id: m.id, status: 200, statusText: "OK", headers: [["content-type", type], ["content-length", String(size)]], url: m.url });
	for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK })) {
		if (signal.aborted) throw new Error("aborted");
		await emit({ t: "http-data", id: m.id, b64: (chunk as Buffer).toString("base64") });
	}
	await emit({ t: "http-end", id: m.id });
}

async function tunnel(m: Extract<PageToHelper, { t: "http" }>): Promise<void> {
	const ac = new AbortController();
	inflight.set(m.id, ac);
	try {
		const asked = new URL(m.url);
		if (asked.hostname === "ae-app.invalid") {
			await appFile(m, asked, ac.signal);
			return;
		}
		let target = m.url;
		// A model or a font the app holds is answered from this computer, as the app's session does.
		if (m.method === "GET" || m.method === "HEAD") target = localUrlFor(m.url) ?? m.url;
		const headers = new Headers();
		for (const [k, v] of m.headers) if (!DROP_HEADERS.has(k.toLowerCase())) headers.append(k, v);
		let body: BodyInit | undefined;
		if (m.body && "b64" in m.body) body = Buffer.from(m.body.b64, "base64");
		else if (m.body && "files" in m.body) body = Readable.toWeb(filesBody(m.body.files)) as unknown as BodyInit;
		const res = await fetch(target, {
			method: m.method,
			headers,
			body,
			signal: ac.signal,
			redirect: "follow",
			...(body ? { duplex: "half" } : {}),
		} as RequestInit);
		const answerHeaders: [string, string][] = [];
		res.headers.forEach((v, k) => {
			// The page gets the body already decoded.
			if (k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") answerHeaders.push([k, v]);
		});
		await emit({ t: "http-head", id: m.id, status: res.status, statusText: res.statusText, headers: answerHeaders, url: m.url });
		if (res.body && m.method !== "HEAD") {
			for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
				for (let i = 0; i < chunk.byteLength; i += CHUNK) {
					await emit({ t: "http-data", id: m.id, b64: Buffer.from(chunk.subarray(i, i + CHUNK)).toString("base64") });
				}
			}
		}
		await emit({ t: "http-end", id: m.id });
	} catch (err) {
		await emit({ t: "http-error", id: m.id, error: ac.signal.aborted ? "aborted" : err instanceof Error ? err.message : String(err) });
	} finally {
		inflight.delete(m.id);
	}
}

/* ---------- streaming out: not in the artifact yet ---------- */

function registerLiveStubs(): void {
	const why = "Streaming out from the artifact version is not available yet. Use OBS with the player page, or the Action Editor app.";
	handlers.set("desktop:live-capabilities", () => ({ ok: false, error: why }));
	handlers.set("desktop:live-status", () => ({ state: "idle", playlistId: null, startedAt: null, error: null, target: null, targets: [], behind: false, others: 0 }));
	handlers.set("desktop:live-open-player", () => ({ ok: false, error: why }));
	handlers.set("desktop:live-start", () => ({ ok: false, error: why }));
	handlers.set("desktop:live-stop", () => true);
}

/* ---------- the version check ---------- */

/**
 * artifact:check: which of the large files the page leaves to this app copy
 * (path → size, scripts/artifact/build.mjs step 3b) are here at that size,
 * and this copy's version. The page loads the others from the artifact.
 */
function registerCheck(): void {
	handlers.set("artifact:check", (_event: unknown, local: unknown) => {
		const root = path.join(process.resourcesPath || "", "server", "public");
		const ok: string[] = [];
		const mismatched: string[] = [];
		for (const [rel, size] of Object.entries((local ?? {}) as Record<string, number>)) {
			const file = path.resolve(root, rel);
			let have = -1;
			try {
				if (file.startsWith(root + path.sep)) have = fs.statSync(file).size;
			} catch {
				/* missing */
			}
			(have === size ? ok : mismatched).push(rel);
		}
		if (mismatched.length) log("artifact", `app copy differs from the page's build in ${mismatched.length} files: ${mismatched.slice(0, 5).join(", ")}`);
		return { appVersion: app.getVersion(), ok, mismatched };
	});
}

/* ---------- start ---------- */

async function main(): Promise<void> {
	initLog(path.join(app.getPath("userData"), "logs", "artifact"));
	log("artifact", `helper ${app.getVersion()} on ${process.platform} ${process.arch}, node ${process.versions.node}, resources ${process.resourcesPath}`);

	const assetOrigin = await startAssetServer();
	registerBridge({
		trustedSender: () => true,
		offline: false,
		window: () => null,
		open: () => false,
	});
	registerLiveStubs();
	registerCheck();
	await startAgentIfEnabled();

	let buf = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buf += chunk;
		let i: number;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			if (!line) continue;
			let m: PageToHelper;
			try {
				m = JSON.parse(line);
			} catch {
				continue;
			}
			if (m.t === "invoke") void invoke(m.id, m.ch, m.args);
			else if (m.t === "send") sendTo(m.ch, m.args);
			else if (m.t === "http") void tunnel(m);
			else if (m.t === "http-cancel") inflight.get(m.id)?.abort();
			else if (m.t === "answer") {
				asks.get(m.id)?.(m.value);
				asks.delete(m.id);
			}
		}
	});
	// The page went away (window closed, reloaded): stop what this helper started.
	process.stdin.on("end", shutdown);
	process.on("SIGTERM", shutdown);

	await emit({ t: "ready", assetOrigin, version: app.getVersion(), pid: process.pid });
	log("artifact", `ready, assets at ${assetOrigin}`);
}

let stopping = false;
function shutdown(): void {
	if (stopping) return;
	stopping = true;
	log("artifact", "page gone: stopping");
	try {
		stopAgent();
		stopLlm();
	} finally {
		setTimeout(() => process.exit(0), 300);
	}
}

main().catch((err) => {
	log("artifact", `could not start: ${err instanceof Error ? err.stack || err.message : String(err)}`);
	process.stderr.write(`could not start: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
