/**
 * The artifact editor's side of the desktop bridge. Loaded first in <head>
 * of the editor page published as a Claude artifact (scripts/artifact/build.mjs).
 *
 * It does four things before any of the editor's own code runs:
 *
 * 1. Puts `window.actionEditorDesktop` on the page, the same shape the
 *    Electron preload gives (desktop/src/preload.ts). Each call goes to the
 *    helper (sidecar.ts), which answers from the app's own handlers.
 * 2. Fixes the editor's addresses. An artifact is served under a folder of
 *    its own that changes with each version (/_f/<version>/), so a root path
 *    such as /ae/… or /lib/… is sent there instead.
 * 3. Carries requests the page may not make (loopback, other hosts) through
 *    the helper: fetch, workers' fetch, and the src of images and media.
 * 4. Gets the helper running: asks for full access, copies Action Editor.app
 *    into Application Support the first time (and when it changes), and
 *    starts it with the app's own Electron binary as Node.
 *
 * Nothing here is the editor's: if it fails, the editor still opens and its
 * desktop calls fail, as they would in a browser.
 */
import type { HelperToPage, PageToHelper } from "./protocol";
import { PROJECT_HOME, PROJECT_HOME_HOST } from "../../../lib/site/project-home";
import { STANDALONE_DARK as D, STANDALONE_FONT } from "../../../lib/theme/standalone-page";
import { addedResponse, askForFile, isAskable } from "./added-files";
import { type Floating, type FloatingDesktop, startFloating } from "./floating";

declare const __AE_VERSION__: string;
/**
 * The SHA-256 (hex) of ae-bridge/sidecar.js as this build made it, for
 * scripts/artifact/build.mjs to define once it builds the helper before this
 * file. The helper runs as Node with full access, so a copy that is not this
 * build's is not started. Not defined (an older build script): not checked.
 */
declare const __AE_SIDECAR_SHA256__: string | undefined;
const SIDECAR_SHA256 = typeof __AE_SIDECAR_SHA256__ === "string" && /^[0-9a-f]{64}$/.test(__AE_SIDECAR_SHA256__) ? __AE_SIDECAR_SHA256__ : "";

/* ------------------------------------------------------------------ */
/* Addresses                                                           */
/* ------------------------------------------------------------------ */

const ORIGIN = location.origin;
/** The artifact version's folder, e.g. /_f/1795593622-684e/. */
const BASE = location.pathname.replace(/[^/]*$/, "");

// Where the app's root is ("/" in the regular app): scripts that build module
// addresses from location.origin, which nothing can redirect for import(),
// read it instead (build.mjs rewrites them).
(globalThis as unknown as { __AE_ROOT__: string }).__AE_ROOT__ = ORIGIN + BASE.slice(0, -1);

// Plugins live in this browser here, not in the desktop app (lib/desktop/browser-plugins.ts).
(globalThis as unknown as { __AE_BROWSER_PLUGINS__: boolean }).__AE_BROWSER_PLUGINS__ = true;

/* ---------- packed chunks ---------- */

declare const __AE_VFS__: Record<string, [number, number, number]>;
/** Chunk path (from this version's folder) → [pack, start, end] in the pack's text. */
const VFS: Record<string, [number, number, number]> = typeof __AE_VFS__ === "object" ? __AE_VFS__ : {};

/** The pack index key for an address of this page, or null when it is not a packed chunk. */
function vfsKey(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value, location.href);
	} catch {
		return null;
	}
	if (url.origin !== ORIGIN || url.protocol === "blob:") return null;
	const p = decodeURIComponent(url.pathname);
	const key = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\/+/, "");
	return VFS[key] ? key : null;
}

declare const __AE_STORED__: Record<string, number>;
/**
 * Files the artifact cannot serve as they are (over 15 MB, or a type it does
 * not serve), published as <path>.ae<n>.wasm parts: path → number of parts.
 */
const SPLIT: Record<string, number> = typeof __AE_STORED__ === "object" ? __AE_STORED__ : {};
declare const __AE_ALIAS__: Record<string, string>;
/** A file the copy answers with a byte-identical one it carries (build.mjs: SHARED_ALIASES). */
const ALIAS: Record<string, string> = typeof __AE_ALIAS__ === "object" ? __AE_ALIAS__ : {};
declare const __AE_GZIP__: string[];
/** Files of those whose one part is gzipped (build.mjs: SHARED_GZIP): unpacked as they are read. */
const GZIP = new Set<string>(typeof __AE_GZIP__ === "object" ? __AE_GZIP__ : []);
const MIME_BY_EXT: Record<string, string> = {
	wasm: "application/wasm",
	js: "text/javascript",
	mjs: "text/javascript",
	json: "application/json",
	txt: "text/plain; charset=utf-8",
	gz: "application/gzip",
	vrm: "model/gltf-binary",
	glb: "model/gltf-binary",
	pfb: "application/x-font-type1",
};

/** The key of a file published in parts, or null. */
function splitKey(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value, location.href);
	} catch {
		return null;
	}
	if (url.origin !== ORIGIN || url.protocol === "blob:") return null;
	const p = decodeURIComponent(url.pathname);
	const own = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\/+/, "");
	const key = ALIAS[own] ?? own;
	return SPLIT[key] ? key : null;
}

/** The whole file, from its parts. */
async function joinParts(key: string): Promise<Response> {
	const parts = await Promise.all(
		Array.from({ length: SPLIT[key] }, (_, i) =>
			nativeFetch(`${BASE}${key}.ae${i}.wasm`).then((r) => {
				if (!r.ok) throw new TypeError("Failed to fetch");
				return r.blob();
			}),
		),
	);
	const type = MIME_BY_EXT[key.split(".").pop() || ""] || "application/octet-stream";
	if (GZIP.has(key)) {
		const body = new Blob(parts).stream().pipeThrough(new DecompressionStream("gzip"));
		return new Response(body, { status: 200, headers: { "content-type": type } });
	}
	return new Response(new Blob(parts, { type }), { status: 200, headers: { "content-type": type } });
}

declare const __AE_LOCAL__: Record<string, number>;
/**
 * Large files left out of the artifact (it may hold 256 MiB): the helper
 * serves them from its copy of Action Editor.app. Path → size.
 */
const LOCAL: Record<string, number> = typeof __AE_LOCAL__ === "object" ? __AE_LOCAL__ : {};
/** The address the helper answers for a file of its app copy. */
const APP_FILES = "https://ae-app.invalid/";

function localKey(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value, location.href);
	} catch {
		return null;
	}
	if (url.origin !== ORIGIN || url.protocol === "blob:") return null;
	const p = decodeURIComponent(url.pathname);
	const key = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\/+/, "");
	return LOCAL[key] !== undefined ? key : null;
}

const packTexts = new Map<number, Promise<string>>();
function packText(n: number): Promise<string> {
	let p = packTexts.get(n);
	if (!p) {
		p = fetch(`${BASE}ae-vfs/p${n}.js`).then((r) => {
			if (!r.ok) throw new Error(`pack ${n}: HTTP ${r.status}`);
			return r.text();
		});
		p.catch(() => packTexts.delete(n));
		packTexts.set(n, p);
	}
	return p;
}

/** Runs a packed chunk as a script would: in the global scope. */
async function runPackedChunk(key: string): Promise<void> {
	const [n, start, end] = VFS[key];
	const code = (await packText(n)).slice(start, end);
	// biome-ignore lint/security/noGlobalEval: the chunk is the app's own build output, packed by scripts/artifact/build.mjs; an artifact cannot serve each chunk as a file, so it runs from the pack in the global scope.
	(0, eval)(`${code}\n//# sourceURL=${ORIGIN}${BASE}${key}`);
}

/** A same-origin address with a root path that is not in this version's folder, moved into it. */
function fixUrl(value: string, relativeTo: string = location.href): string {
	let url: URL;
	try {
		url = new URL(value, relativeTo);
	} catch {
		return value;
	}
	// A blob: address names its page's origin too, but it is an object in memory, not a file.
	if (url.origin !== ORIGIN || url.protocol === "blob:") return value;
	// This version's folder, another version's, and the artifact's assets (/_blob/<id>) are where they say.
	if (url.pathname.startsWith(BASE) || url.pathname.startsWith("/_f/") || url.pathname.startsWith("/_blob/")) return url.href;
	return `${ORIGIN}${BASE}${url.pathname.slice(1)}${url.search}${url.hash}`;
}

/** An http(s) address on another host, which the page itself may not reach. */
function needsTunnel(value: string): boolean {
	try {
		const url = new URL(value, location.href);
		return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== ORIGIN;
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------ */
/* Base64                                                              */
/* ------------------------------------------------------------------ */

type B64 = { fromBase64?: (s: string) => Uint8Array };
const toB64 = (u8: Uint8Array): string => {
	const native = (u8 as unknown as { toBase64?: () => string }).toBase64;
	if (native) return native.call(u8);
	let s = "";
	for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
	return btoa(s);
};
const fromB64 = (s: string): Uint8Array => {
	const native = (Uint8Array as unknown as B64).fromBase64;
	if (native) return native(s);
	const bin = atob(s);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
};

function encodeArgs(value: unknown): unknown {
	if (value instanceof ArrayBuffer) return { __aeBytes: toB64(new Uint8Array(value)) };
	if (ArrayBuffer.isView(value)) return { __aeBytes: toB64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
	if (Array.isArray(value)) return value.map(encodeArgs);
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeArgs(v)]));
	}
	return value;
}
function decodeResult(value: unknown): unknown {
	if (value && typeof value === "object" && typeof (value as { __aeBytes?: unknown }).__aeBytes === "string") {
		const u8 = fromB64((value as { __aeBytes: string }).__aeBytes);
		return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
	}
	if (Array.isArray(value)) return value.map(decodeResult);
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeResult(v)]));
	}
	return value;
}

/* ------------------------------------------------------------------ */
/* The Claude desktop API (only what this file uses)                   */
/* ------------------------------------------------------------------ */

interface ChildProcess {
	stdout: { on(e: "data", f: (c: string) => void): void };
	stderr: { on(e: "data", f: (c: string) => void): void };
	stdin: { write(d: string): Promise<unknown>; end(): Promise<unknown> };
	on(e: "exit" | "close", f: (code: number | null, signal: string | null) => void): void;
	on(e: "error", f: (err: Error) => void): void;
	kill(signal?: string): Promise<unknown>;
}
interface Desktop {
	install: { state(): Promise<string>; request(): Promise<string> };
	permissions: { state(name: string): Promise<string>; request(names?: string[]): Promise<Record<string, string>>; manage(): Promise<void> };
	window: { setOptions(o: Record<string, unknown>): Promise<{ applied: string }>; show(): Promise<void> };
	app: { dock: { setIcon(png: string): Promise<unknown>; setBadge(text: string): Promise<boolean> } };
	fs: {
		writeFile(p: string, d: string | Uint8Array, enc?: string): Promise<void>;
		appendFile(p: string, d: string | Uint8Array): Promise<void>;
		readFile(p: string, enc: "utf8"): Promise<string>;
		exists(p: string): Promise<boolean>;
		mkdir(p: string, o?: { recursive?: boolean }): Promise<void>;
		rm(p: string, o?: { recursive?: boolean; force?: boolean }): Promise<void>;
	};
	childProcess: {
		exec(c: string, o?: { timeout?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; code: number | null }>;
		spawn(c: string, a?: string[], o?: { env?: Record<string, string>; cwd?: string }): ChildProcess;
	};
	os: { platform(): Promise<string>; arch(): Promise<string>; homedir(): Promise<string>; tmpdir(): Promise<string> };
	shell: { showItemInFolder(p: string): Promise<void> };
	notification: { show(o: { body: string }): Promise<void> };
}
type ClaudeGlobal = { use(name: string): Promise<unknown> };

async function claudeUse(name: string): Promise<unknown> {
	for (let i = 0; i < 200; i++) {
		const c = (window as unknown as { claude?: ClaudeGlobal }).claude;
		if (c && typeof c.use === "function") return c.use(name).catch(() => null);
		await new Promise((r) => setTimeout(r, 50));
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* The helper connection                                               */
/* ------------------------------------------------------------------ */

type State = "starting" | "ready" | "failed";
let state: State = "starting";
let failure = "";
let helper: ChildProcess | null = null;
let desktop: Desktop | null = null;
let tmpDir = "";
let readyWaiters: Array<{ ok: () => void; no: (e: Error) => void }> = [];

function whenReady(): Promise<void> {
	if (state === "ready") return Promise.resolve();
	if (state === "failed") return Promise.reject(new Error(failure || "The Action Editor helper is not running."));
	return new Promise((ok, no) => readyWaiters.push({ ok, no }));
}
function settle(next: State, why = ""): void {
	state = next;
	failure = why;
	const waiting = readyWaiters;
	readyWaiters = [];
	for (const w of waiting) next === "ready" ? w.ok() : w.no(new Error(why));
}

let writing: Promise<unknown> = Promise.resolve();
function toHelper(message: PageToHelper): void {
	const line = `${JSON.stringify(message)}\n`;
	const h = helper;
	if (!h) return;
	// In order, one write at a time.
	writing = writing.then(() => h.stdin.write(line)).catch(() => {});
}

let nextId = 1;
const pendingCalls = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
const channelListeners = new Map<string, Set<(...args: unknown[]) => void>>();

async function invoke(ch: string, ...args: unknown[]): Promise<unknown> {
	await whenReady();
	const id = nextId++;
	return new Promise((ok, no) => {
		pendingCalls.set(id, { ok, no });
		toHelper({ t: "invoke", id, ch, args: encodeArgs(args) as unknown[] });
	});
}
function send(ch: string, ...args: unknown[]): void {
	void whenReady()
		.then(() => toHelper({ t: "send", ch, args: encodeArgs(args) as unknown[] }))
		.catch(() => {});
}
function onChannel(ch: string, fn: (...args: unknown[]) => void): () => void {
	const set = channelListeners.get(ch) ?? new Set();
	set.add(fn);
	channelListeners.set(ch, set);
	return () => set.delete(fn);
}

/* ---------- the request tunnel ---------- */

interface Stream {
	head: (h: Extract<HelperToPage, { t: "http-head" }>) => void;
	data: (u8: Uint8Array) => void;
	end: () => void;
	error: (msg: string) => void;
}
const streams = new Map<number, Stream>();
/** A body larger than this goes as temp files rather than inline. */
const INLINE_MAX = 4 * 1024 * 1024;
const FILE_PART = 64 * 1024 * 1024;
const NULL_BODY = new Set([101, 204, 205, 304]);

interface TunnelRequest {
	url: string;
	method: string;
	headers: [string, string][];
	body: Uint8Array | null;
	signal?: AbortSignal | null;
}

/** Sends a request through the helper; resolves with its Response once the head is in. */
async function tunnel(req: TunnelRequest): Promise<Response> {
	try {
		await whenReady();
	} catch {
		// Browser mode has no network: a model file the person added is used, or they are asked for it (added-files.ts).
		if (isAskable(req.url, req.method)) return (await addedResponse(req.url)) ?? askForFile(req.url, undefined, req.signal);
		throw new TypeError("Failed to fetch");
	}
	const id = nextId++;
	let body: { b64: string } | { files: string[] } | null = null;
	if (req.body && req.body.byteLength) {
		if (req.body.byteLength <= INLINE_MAX) body = { b64: toB64(req.body) };
		else {
			const files: string[] = [];
			for (let i = 0, n = 0; i < req.body.byteLength; i += FILE_PART, n++) {
				const file = `${tmpDir}/ae-upload-${Date.now()}-${id}-${n}`;
				await desktop!.fs.writeFile(file, req.body.subarray(i, i + FILE_PART));
				files.push(file);
			}
			body = { files };
		}
	}
	return new Promise<Response>((resolve, reject) => {
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		let settled = false;
		const stream: Stream = {
			head: (h) => {
				settled = true;
				const noBody = NULL_BODY.has(h.status) || req.method === "HEAD";
				const readable = noBody
					? null
					: new ReadableStream<Uint8Array>({
							start: (c) => {
								controller = c;
							},
							cancel: () => toHelper({ t: "http-cancel", id }),
						});
				const res = new Response(readable, { status: h.status, statusText: h.statusText, headers: h.headers });
				Object.defineProperty(res, "url", { value: req.url });
				resolve(res);
				if (noBody) streams.delete(id);
			},
			// Bytes still on their way after the reader cancelled: an enqueue on the closed stream threw,
			// uncaught, and in a worker that killed it (the voice clone's load, 2026-12-20).
			data: (u8) => {
				try {
					controller?.enqueue(u8);
				} catch {
					streams.delete(id);
					toHelper({ t: "http-cancel", id });
				}
			},
			end: () => {
				streams.delete(id);
				try {
					controller?.close();
				} catch {
					/* cancelled */
				}
			},
			error: (msg) => {
				streams.delete(id);
				if (!settled) reject(msg === "aborted" ? new DOMException("The user aborted a request.", "AbortError") : new TypeError("Failed to fetch"));
				else
					try {
						controller?.error(new TypeError(msg));
					} catch {
						/* closed */
					}
			},
		};
		streams.set(id, stream);
		req.signal?.addEventListener("abort", () => toHelper({ t: "http-cancel", id }), { once: true });
		toHelper({ t: "http", id, url: req.url, method: req.method, headers: req.headers, body });
	});
}

async function tunnelFromRequest(r: Request): Promise<Response> {
	const hasBody = r.method !== "GET" && r.method !== "HEAD";
	const body = hasBody ? new Uint8Array(await r.arrayBuffer()) : null;
	const headers: [string, string][] = [];
	r.headers.forEach((v, k) => headers.push([k, v]));
	return tunnel({ url: r.url, method: r.method, headers, body, signal: r.signal });
}

/** A blob: URL for an address only the helper can reach, for an <img> or <video>. */
const blobCache = new Map<string, Promise<string>>();
function tunnelledObjectUrl(url: string): Promise<string> {
	let p = blobCache.get(url);
	if (!p) {
		p = tunnel({ url, method: "GET", headers: [], body: null })
			.then((res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return res.blob();
			})
			.then((blob) => URL.createObjectURL(blob));
		p.catch(() => blobCache.delete(url));
		blobCache.set(url, p);
	}
	return p;
}

/* ---------- messages from the helper ---------- */

let lineBuf = "";
function fromHelper(chunk: string): void {
	lineBuf += chunk;
	let i: number;
	while ((i = lineBuf.indexOf("\n")) >= 0) {
		const line = lineBuf.slice(0, i);
		lineBuf = lineBuf.slice(i + 1);
		if (!line) continue;
		let m: HelperToPage;
		try {
			m = JSON.parse(line);
		} catch {
			continue;
		}
		switch (m.t) {
			case "ready":
				assetOrigin = m.assetOrigin;
				ui.set("ready");
				settle("ready");
				checkAppCopy();
				switchMode("full");
				break;
			case "result": {
				const p = pendingCalls.get(m.id);
				pendingCalls.delete(m.id);
				if (!p) break;
				m.ok ? p.ok(decodeResult(m.value)) : p.no(new Error(m.error));
				break;
			}
			case "event":
				for (const fn of channelListeners.get(m.ch) ?? []) {
					try {
						fn(...(decodeResult(m.args) as unknown[]));
					} catch (err) {
						console.error("[action-editor bridge]", err);
					}
				}
				break;
			case "http-head":
				streams.get(m.id)?.head(m);
				break;
			case "http-data":
				streams.get(m.id)?.data(fromB64(m.b64));
				break;
			case "http-end":
				streams.get(m.id)?.end();
				break;
			case "http-error":
				streams.get(m.id)?.error(m.error);
				break;
			case "ask":
				void answerAsk(m.kind, m.payload).then((value) => toHelper({ t: "answer", id: m.id, value }));
				break;
		}
	}
}
let assetOrigin = "";

/* ------------------------------------------------------------------ */
/* Patching the page                                                   */
/* ------------------------------------------------------------------ */

const nativeFetch = window.fetch.bind(window);
window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
	const parts = splitKey(raw);
	if (parts) return joinParts(parts);
	const appFile = localKey(raw);
	if (appFile) return fetchLocal(appFile, init?.signal ?? (input instanceof Request ? input.signal : null));
	if (needsTunnel(raw)) return tunnelFromRequest(new Request(input, init));
	const fixed = fixUrl(raw);
	// The artifact's own files are served only with its frame's cookie: a call that leaves
	// credentials out (as one asking the app's server would) still gets the file.
	const own = fixed.startsWith(ORIGIN + BASE) && init?.credentials === "omit" ? { ...init, credentials: "same-origin" as const } : init;
	if (fixed === raw) return nativeFetch(input, own);
	return nativeFetch(input instanceof Request ? new Request(fixed, input) : fixed, own);
} as typeof fetch;

const xhrOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
	const fixed = fixUrl(String(url));
	return (xhrOpen as (...a: unknown[]) => void).call(this, method, fixed, ...rest);
} as typeof XMLHttpRequest.prototype.open;

function patchUrlProperty(proto: object, prop: string, tunnelled: boolean): void {
	const desc = Object.getOwnPropertyDescriptor(proto, prop);
	if (!desc?.set || !desc.get) return;
	const set = desc.set;
	Object.defineProperty(proto, prop, {
		...desc,
		set(this: Element, value: string) {
			const v = String(value);
			if (tunnelled && needsTunnel(v)) {
				// Shown once the helper has fetched it; the element keeps the original address meanwhile in a data attribute.
				(this as HTMLElement).dataset.aeSrc = v;
				void tunnelledObjectUrl(v)
					.then((blobUrl) => {
						if ((this as HTMLElement).dataset.aeSrc === v) set.call(this, blobUrl);
					})
					.catch(() => this.dispatchEvent(new Event("error")));
				return;
			}
			if ((this as HTMLElement).dataset?.aeSrc) delete (this as HTMLElement).dataset.aeSrc;
			set.call(this, fixUrl(v));
		},
	});
}
patchUrlProperty(HTMLScriptElement.prototype, "src", false);
{
	// A packed chunk is never fetched: the element gets no src, and the chunk runs from its pack.
	const desc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src")!;
	Object.defineProperty(HTMLScriptElement.prototype, "src", {
		...desc,
		set(this: HTMLScriptElement, value: string) {
			const key = vfsKey(String(value));
			if (!key) {
				desc.set!.call(this, value);
				return;
			}
			this.dataset.aeChunk = key;
			void runPackedChunk(key).then(
				() => this.dispatchEvent(new Event("load")),
				(err) => {
					console.error("[action-editor] chunk", key, err);
					this.dispatchEvent(new Event("error"));
				},
			);
		},
		get(this: HTMLScriptElement) {
			const key = this.dataset?.aeChunk;
			return key ? `${ORIGIN}${BASE}${key}` : desc.get!.call(this);
		},
	});
}
patchUrlProperty(HTMLLinkElement.prototype, "href", false);
patchUrlProperty(HTMLImageElement.prototype, "src", true);
patchUrlProperty(HTMLMediaElement.prototype, "src", true);
patchUrlProperty(HTMLSourceElement.prototype, "src", true);

const setAttr = Element.prototype.setAttribute;
Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
	const n = name.toLowerCase();
	if (
		(n === "src" && (this instanceof HTMLScriptElement || this instanceof HTMLImageElement || this instanceof HTMLMediaElement || this instanceof HTMLSourceElement)) ||
		(n === "href" && this instanceof HTMLLinkElement)
	) {
		(this as unknown as Record<string, string>)[n] = String(value);
		return;
	}
	return setAttr.call(this, name, value);
};

const NativeFontFace = window.FontFace;
window.FontFace = function (family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
	const fixed = typeof source === "string" ? source.replace(/url\((['"]?)([^'")]+)\1\)/g, (_m, q, u) => `url(${q}${fixUrl(u)}${q})`) : source;
	return new NativeFontFace(family, fixed, descriptors);
} as unknown as typeof FontFace;
window.FontFace.prototype = NativeFontFace.prototype;

/* ---------- workers ---------- */

/**
 * Runs first in every worker: the same address fixing, and fetch through the
 * page (which passes it to the helper) for addresses the worker may not reach.
 * `self.location` reads as the worker's real address, so code that finds its
 * own files beside it (Emscripten, ONNX) still does.
 */
function workerPrelude(target: string): string {
	return `(() => {
const ORIGIN = ${JSON.stringify(ORIGIN)}, BASE = ${JSON.stringify(BASE)}, TARGET = ${JSON.stringify(target)};
self.__AE_ROOT__ = ORIGIN + BASE.slice(0, -1);
const fixUrl = (v, rel) => { let u; try { u = new URL(v, rel || TARGET); } catch { return v; } if (u.origin !== ORIGIN || u.protocol === "blob:") return u.href; if (u.pathname.startsWith(BASE) || u.pathname.startsWith("/_f/") || u.pathname.startsWith("/_blob/")) return u.href; return ORIGIN + BASE + u.pathname.slice(1) + u.search + u.hash; };
const needsTunnel = (v) => { try { const u = new URL(v, TARGET); return (u.protocol === "http:" || u.protocol === "https:") && u.origin !== ORIGIN; } catch { return false; } };
try { const loc = new URL(TARGET); Object.defineProperty(self, "location", { configurable: true, get: () => loc }); } catch {}
let port = null; const waiting = []; let nextId = 1; const pending = new Map();
self.addEventListener("message", (e) => {
  if (e.data && e.data.__aeTunnel === 1 && e.ports && e.ports[0]) {
    e.stopImmediatePropagation();
    port = e.ports[0];
    port.onmessage = (ev) => { const m = ev.data; const p = pending.get(m.id); if (!p) return;
      if (m.t === "head") { p.head(m); } else if (m.t === "data") { try { p.ctrl && p.ctrl.enqueue(new Uint8Array(m.buf)); } catch { pending.delete(m.id); port.postMessage({ t: "cancel", id: m.id }); } } else if (m.t === "end") { pending.delete(m.id); try { p.ctrl && p.ctrl.close(); } catch {} } else if (m.t === "error") { pending.delete(m.id); if (!p.done) p.no(new TypeError("Failed to fetch")); else try { p.ctrl && p.ctrl.error(new TypeError(m.error)); } catch {} } };
    for (const w of waiting.splice(0)) w();
  }
});
const viaPage = async (req) => {
  if (!port) await new Promise((r) => waiting.push(r));
  const id = nextId++;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody ? await req.arrayBuffer() : null;
  const headers = []; req.headers.forEach((v, k) => headers.push([k, v]));
  return new Promise((ok, no) => {
    const p = { no, done: false, ctrl: null, head: (m) => { p.done = true; const nb = [101, 204, 205, 304].includes(m.status) || req.method === "HEAD";
      const rs = nb ? null : new ReadableStream({ start: (c) => { p.ctrl = c; }, cancel: () => { pending.delete(id); port.postMessage({ t: "cancel", id }); } });
      const res = new Response(rs, { status: m.status, statusText: m.statusText, headers: m.headers }); Object.defineProperty(res, "url", { value: req.url }); ok(res); } };
    pending.set(id, p);
    port.postMessage({ t: "fetch", id, url: req.url, method: req.method, headers, body }, body ? [body] : []);
  });
};
const nativeFetch = self.fetch.bind(self);
const SPLIT = ${JSON.stringify(SPLIT)};
const MIME = ${JSON.stringify(MIME_BY_EXT)};
const LOCAL = ${JSON.stringify(LOCAL)};
const ALIAS = ${JSON.stringify(ALIAS)};
const GZIP = new Set(${JSON.stringify([...GZIP])});
const localKey = (v) => { let u; try { u = new URL(v, TARGET); } catch { return null; } if (u.origin !== ORIGIN || u.protocol === "blob:") return null; const p = decodeURIComponent(u.pathname); const k = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\\/+/, ""); return LOCAL[k] !== undefined ? k : null; };
const splitKey = (v) => { let u; try { u = new URL(v, TARGET); } catch { return null; } if (u.origin !== ORIGIN || u.protocol === "blob:") return null; const p = decodeURIComponent(u.pathname); const o = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\\/+/, ""); const k = ALIAS[o] || o; return SPLIT[k] ? k : null; };
const joinParts = async (k) => { const parts = await Promise.all(Array.from({ length: SPLIT[k] }, (_, i) => nativeFetch(ORIGIN + BASE + k + ".ae" + i + ".wasm").then((r) => { if (!r.ok) throw new TypeError("Failed to fetch"); return r.blob(); }))); const type = MIME[k.split(".").pop()] || "application/octet-stream"; if (GZIP.has(k)) return new Response(new Blob(parts).stream().pipeThrough(new DecompressionStream("gzip")), { status: 200, headers: { "content-type": type } }); return new Response(new Blob(parts, { type }), { status: 200, headers: { "content-type": type } }); };
self.fetch = (input, init) => {
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  const abs = (() => { try { return new URL(raw, TARGET).href; } catch { return raw; } })();
  const sk = splitKey(abs); if (sk) return joinParts(sk);
  const lk = localKey(abs); if (lk) return viaPage(new Request("https://ae-app.invalid/" + lk + "?size=" + LOCAL[lk]));
  if (needsTunnel(abs)) return viaPage(new Request(abs, input instanceof Request ? input : init));
  const fixed = fixUrl(abs);
  return nativeFetch(input instanceof Request ? new Request(fixed, input) : fixed, input instanceof Request ? undefined : init);
};
const VFS = ${JSON.stringify(VFS)};
const vfsKey = (v) => { let u; try { u = new URL(v, TARGET); } catch { return null; } if (u.origin !== ORIGIN || u.protocol === "blob:") return null; const p = decodeURIComponent(u.pathname); const k = p.startsWith(BASE) ? p.slice(BASE.length) : p.replace(/^\\/+/, ""); return VFS[k] ? k : null; };
const packs = new Map();
const packText = (n) => { if (!packs.has(n)) { const x = new XMLHttpRequest(); x.open("GET", BASE + "ae-vfs/p" + n + ".js", false); x.send(); if (x.status !== 200) throw new Error("pack " + n + ": HTTP " + x.status); packs.set(n, x.responseText); } return packs.get(n); };
if (typeof importScripts === "function") { const imp = importScripts.bind(self); self.importScripts = (...urls) => { for (const u of urls) { const k = vfsKey(String(u)); if (k) { const [n, s, e] = VFS[k]; (0, eval)(packText(n).slice(s, e) + "\\n//# sourceURL=" + ORIGIN + BASE + k); } else imp(fixUrl(String(u))); } }; }
if (typeof XMLHttpRequest === "function") { const open = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u, ...r) { return open.call(this, m, fixUrl(String(u)), ...r); }; }
if (typeof Worker === "function") { const W = Worker; self.Worker = function (u, o) { return new W(fixUrl(String(u)), o); }; self.Worker.prototype = W.prototype; }
})();
`;
}

/** Serves one worker's fetches that need the helper. */
function serveWorkerPort(port: MessagePort): void {
	const readers = new Map<number, ReadableStreamDefaultReader<Uint8Array>>();
	port.onmessage = async (ev) => {
		const m = ev.data as { t: string; id: number; url: string; method: string; headers: [string, string][]; body: ArrayBuffer | null };
		if (m.t === "cancel") {
			void readers.get(m.id)?.cancel();
			return;
		}
		if (m.t !== "fetch") return;
		try {
			const appFile = m.url.startsWith(APP_FILES) ? decodeURIComponent(new URL(m.url).pathname.slice(1)) : null;
			const res = appFile
				? await fetchLocal(appFile)
				: await tunnel({ url: m.url, method: m.method, headers: m.headers, body: m.body ? new Uint8Array(m.body) : null });
			const headers: [string, string][] = [];
			res.headers.forEach((v, k) => headers.push([k, v]));
			port.postMessage({ t: "head", id: m.id, status: res.status, statusText: res.statusText, headers });
			if (res.body) {
				const reader = res.body.getReader();
				readers.set(m.id, reader);
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
					port.postMessage({ t: "data", id: m.id, buf }, [buf]);
				}
				readers.delete(m.id);
			}
			port.postMessage({ t: "end", id: m.id });
		} catch (err) {
			port.postMessage({ t: "error", id: m.id, error: err instanceof Error ? err.message : String(err) });
		}
	};
}

const NativeWorker = window.Worker;
function wrapWorker(url: string | URL, options?: WorkerOptions): Worker {
	const raw = url instanceof URL ? url.href : String(url);
	let target: string;
	try {
		target = new URL(raw, location.href).href;
	} catch {
		return new NativeWorker(url, options);
	}
	if (target.startsWith("data:")) return new NativeWorker(url, options);
	if (!target.startsWith("blob:")) target = fixUrl(target);
	const prelude = workerPrelude(target);
	// A module worker's script loads asynchronously (await import), and messages
	// that arrive meanwhile would find no listener yet: they are held, then
	// given to the script once it has run, as the browser does for its own.
	const hold = `const __aeHeld = []; const __aeHold = (e) => { e.stopImmediatePropagation(); __aeHeld.push(e); }; self.addEventListener("message", __aeHold);`;
	const release = `self.removeEventListener("message", __aeHold); for (const e of __aeHeld) self.dispatchEvent(new MessageEvent("message", { data: e.data, ports: [...e.ports] }));`;
	const code =
		options?.type === "module"
			? `${prelude}\n${hold}\ntry { await import(${JSON.stringify(target)}); } finally { ${release} }\n`
			: `${prelude}\nimportScripts(${JSON.stringify(target)});\n`;
	const blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	const worker = new NativeWorker(blobUrl, options);
	const channel = new MessageChannel();
	serveWorkerPort(channel.port1);
	worker.postMessage({ __aeTunnel: 1 }, [channel.port2]);
	return worker;
}
window.Worker = function (url: string | URL, options?: WorkerOptions) {
	return wrapWorker(url, options);
} as unknown as typeof Worker;
window.Worker.prototype = NativeWorker.prototype;

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

/**
 * An artifact may not start a download itself (an <a download> click does
 * nothing). The editor saves exports and files that way, so the click is
 * caught here: in desktop mode the file is written to Downloads by the page's
 * full access; in browser mode it is offered through Claude's downloads
 * capability, which asks the viewer to confirm.
 */
interface DownloadsApi {
	save(r: { filename: string; data: Blob }): Promise<{ status: string }>;
}
const DOWNLOAD_PART = 64 * 1024 * 1024;

function isDownloadLink(a: HTMLAnchorElement): boolean {
	if (!a.hasAttribute("download")) return false;
	const href = a.getAttribute("href") || "";
	return href.startsWith("blob:") || href.startsWith("data:") || (!!href && !needsTunnel(href));
}

/** Starts reading the file at once: the editor revokes its blob: address right after the click. */
function catchDownload(a: HTMLAnchorElement): void {
	const name = (a.getAttribute("download") || a.href.split("/").pop() || "download").replace(/[/\\:]/g, "-").trim() || "download";
	const body = nativeFetch(a.href).then((r) => r.blob());
	void saveDownload(body, name).catch((err) => {
		console.error("[action-editor] save failed", err);
		ui.show(`${name} could not be saved: ${err instanceof Error ? err.message : String(err)}`, undefined, undefined, true);
	});
}

async function saveDownload(body: Promise<Blob>, name: string): Promise<void> {
	const blob = await body;
	if (state === "ready" && desktop?.fs) {
		const dir = `${await desktop.os.homedir()}/Downloads`;
		const dot = name.lastIndexOf(".");
		const stem = dot > 0 ? name.slice(0, dot) : name;
		const ext = dot > 0 ? name.slice(dot) : "";
		let target = `${dir}/${name}`;
		for (let i = 1; await desktop.fs.exists(target); i++) target = `${dir}/${stem} (${i})${ext}`;
		ui.show(`Saving ${name} to Downloads…`);
		for (let i = 0; i < Math.max(blob.size, 1); i += DOWNLOAD_PART) {
			const part = new Uint8Array(await blob.slice(i, i + DOWNLOAD_PART).arrayBuffer());
			if (i === 0) await desktop.fs.writeFile(target, part);
			else await desktop.fs.appendFile(target, part);
		}
		const shown = target.split("/").pop();
		ui.show(`Saved to Downloads: ${shown}`, { label: "Show in Finder", run: () => void desktop!.shell.showItemInFolder(target).catch(() => {}) }, undefined, true);
		return;
	}
	const downloads = (await claudeUse("downloads")) as DownloadsApi | null;
	if (!downloads) {
		ui.show(`Saving files is not available here, so ${name} was not saved.`, undefined, undefined, true);
		return;
	}
	try {
		await downloads.save({ filename: name, data: blob });
	} catch (err) {
		const code = (err as { code?: string }).code;
		if (code === "declined") return;
		const ext = name.split(".").pop()?.toLowerCase() || "";
		ui.show(
			code === "rejected_extension" || code === "extension_not_enabled"
				? `.${ext} files cannot be saved from the browser editor. Export as MP4, WebM, GIF or PNG, or use desktop mode.`
				: code === "rate_limited"
					? `Another save is waiting for an answer; try ${name} again in a moment.`
					: `${name} was not saved (${code || "error"}).`,
			undefined,
			undefined,
			true,
		);
	}
}

{
	const nativeClick = HTMLAnchorElement.prototype.click;
	HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
		if (isDownloadLink(this)) return catchDownload(this);
		return nativeClick.call(this);
	};
	const nativeDispatch = EventTarget.prototype.dispatchEvent;
	EventTarget.prototype.dispatchEvent = function (this: EventTarget, event: Event) {
		if (event.type === "click" && this instanceof HTMLAnchorElement && isDownloadLink(this)) {
			catchDownload(this);
			return false;
		}
		return nativeDispatch.call(this, event);
	};
	// A person's own click on a download link in the page.
	document.addEventListener(
		"click",
		(e) => {
			const a = (e.target as Element | null)?.closest?.("a[download]") as HTMLAnchorElement | null;
			if (a && isDownloadLink(a)) {
				e.preventDefault();
				catchDownload(a);
			}
		},
		true,
	);
}

/* ------------------------------------------------------------------ */
/* window.actionEditorDesktop                                          */
/* ------------------------------------------------------------------ */

/* ---------- large files: the app copy, else the artifact's assets ---------- */

/** Large files the helper's app copy has at the size this build expects (set by the version check). */
let appFilesOk: Set<string> | null = null;
let checkDone: Promise<void> = Promise.resolve();

/**
 * The same files, each in a one-entry zip, in the artifact's asset storage or,
 * in the shared copy, among its own files (ae-bridge/assets.json: path → its
 * /_blob/ or ae-store/ address). Used in browser mode,
 * and for a file the app copy does not have at the right size.
 */
let assetMap: Promise<Record<string, string>> | null = null;
function assets(): Promise<Record<string, string>> {
	if (!assetMap) {
		assetMap = nativeFetch(`${BASE}ae-bridge/assets.json`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
	}
	return assetMap;
}

/** Where each file the shared copy left out can be downloaded (scripts/artifact/build.mjs: sources.json). */
let sourceMap: Promise<Record<string, string>> | null = null;
function sources(): Promise<Record<string, string>> {
	if (!sourceMap) {
		sourceMap = nativeFetch(`${BASE}ae-bridge/sources.json`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}));
	}
	return sourceMap;
}

const SITE = `${PROJECT_HOME}/app`;
/** The project site's name as people say it: `actioneditor.com`. */
const SITE_NAME = PROJECT_HOME_HOST.replace(/^www\./, "");
function openSite(): void {
	const a = document.createElement("a");
	a.href = SITE;
	a.target = "_blank";
	a.rel = "noopener";
	document.body.append(a);
	a.click();
	a.remove();
}
const OPEN_SITE = { label: `Open ${SITE_NAME}`, run: openSite };

/**
 * What the copy shared outside our organization goes without
 * (scripts/artifact/build.mjs: leftOut), by where its files are. A file with
 * no entry here is one nobody notices missing (pdf.js falls back to other fonts).
 */
const MISSING: [prefix: string, what: string][] = [
	["lib/ffmpeg", "FFmpeg (some imports, conversions and exports) is"],
	["lib/chatterbox/", "Voice cloning is"],
	["lib/ort-asyncify/", "Some on-device AI (visual search, talking portraits, content checks) is"],
	["lib/transformers/", "GPU-accelerated on-device AI is"],
	["lib/mediapipe/", "Face, pose and object tracking and background removal are"],
	["avatars/", "The built-in 3D avatars are"],
	["generated/speech-g2p/kuromoji/", "Japanese speech is"],
];
const saidMissing = new Set<string>();
/** Says once, when a feature first asks for a file this copy lacks, where that feature works. */
function sayMissing(key: string): void {
	if (manifestAsksFullAccess()) return;
	const what = MISSING.find(([prefix]) => key.startsWith(prefix))?.[1];
	if (!what || saidMissing.has(what)) return;
	saidMissing.add(what);
	ui.show(`${what} not part of this shared copy of Action Editor. Everything works at ${SITE_NAME}.`, OPEN_SITE, undefined, true);
}

async function fetchLocal(key: string, signal?: AbortSignal | null): Promise<Response> {
	if (state === "starting") await whenReady().catch(() => {});
	if (state === "ready") {
		await checkDone;
		if (appFilesOk?.has(key)) {
			return tunnel({ url: `${APP_FILES}${key}?size=${LOCAL[key]}`, method: "GET", headers: [], body: null, signal });
		}
	}
	const address = (await assets())[key];
	if (!address) {
		// The shared copy left it out: the person can download it from where it comes from and add it (added-files.ts).
		const source = (await sources())[key];
		if (source) return (await addedResponse(source)) ?? askForFile(source, key);
		sayMissing(key);
		throw new TypeError("Failed to fetch");
	}
	// Asset storage ("/_blob/…"), or in the shared copy a file of the artifact's own ("ae-store/…").
	const url = address.startsWith("/") ? address : `${BASE}${address}`;
	const zip = await nativeFetch(url, { signal: signal ?? undefined }).then((r) => {
		if (!r.ok) throw new TypeError("Failed to fetch");
		return r.arrayBuffer();
	});
	const type = MIME_BY_EXT[key.split(".").pop() || ""] || "application/octet-stream";
	return new Response(await unzipOne(zip, type), { status: 200, headers: { "content-type": type } });
}

/** The one file in a zip the build made (scripts/artifact/build.mjs: zipOne): stored or deflated. */
async function unzipOne(zip: ArrayBuffer, type: string): Promise<Blob> {
	const v = new DataView(zip);
	if (v.getUint32(0, true) !== 0x04034b50) throw new TypeError("Failed to fetch");
	const method = v.getUint16(8, true);
	const size = v.getUint32(18, true);
	const start = 30 + v.getUint16(26, true) + v.getUint16(28, true);
	const data = new Blob([zip.slice(start, start + size)]);
	if (method === 0) return new Blob([data], { type });
	const inflated = data.stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Blob([await new Response(inflated).arrayBuffer()], { type });
}

/** After the helper starts: which large files its app copy has as this build expects, and whether the app is the same version. */
function checkAppCopy(): void {
	checkDone = invoke("artifact:check", LOCAL)
		.then((r) => {
			const res = r as { appVersion: string; ok: string[]; mismatched: string[] };
			appFilesOk = new Set(res.ok);
			const total = Object.keys(LOCAL).length;
			const off = res.mismatched.length;
			if (off || res.appVersion !== bridge.version) {
				ui.show(
					`Action Editor.app on this Mac (${res.appVersion}) is not the build this editor was made with (${bridge.version})` +
						(off ? `: ${off} of ${total} large files differ, and are loaded from the artifact instead, which is slower` : "") +
						". Update Action Editor.app (pnpm desktop:build) to match.",
					undefined,
					undefined,
					true,
				);
			}
		})
		.catch(() => {
			appFilesOk = new Set();
		});
}

/* ---------- full or browser mode ---------- */

/**
 * full: the desktop bridge is on the page and the helper runs (needs the
 * installed app on a Mac, full access and Action Editor.app).
 * browser: the editor runs as it does in a browser, with its projects in this
 * app's own storage; chosen when the desktop setup is not possible.
 * browser-chosen: the person asked for the browser editor.
 * The page must know before the editor starts, so the last answer is kept.
 */
type Mode = "full" | "browser" | "browser-chosen";
const MODE_KEY = "ae.artifact.mode";
function readMode(): Mode | null {
	try {
		const v = localStorage.getItem(MODE_KEY);
		return v === "full" || v === "browser" || v === "browser-chosen" ? v : null;
	} catch {
		return null;
	}
}
const startMode = readMode();
const bridgeInstalled = startMode !== "browser" && startMode !== "browser-chosen";

/** Keeps the mode; reloads when the page started in the other one. Twice a session at most. */
function switchMode(next: Mode): boolean {
	try {
		localStorage.setItem(MODE_KEY, next);
	} catch {
		/* not kept: the next load decides again */
	}
	if ((next === "full") === bridgeInstalled) return false;
	let reloads = 0;
	try {
		reloads = Number(sessionStorage.getItem("ae.artifact.reloads")) || 0;
		sessionStorage.setItem("ae.artifact.reloads", String(reloads + 1));
	} catch {
		/* counted as the first */
	}
	if (reloads >= 2) return false;
	location.reload();
	return true;
}

const ua = (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData;
const platform = /mac/i.test(ua?.platform || navigator.platform) ? "darwin" : /win/i.test(ua?.platform || navigator.platform) ? "win32" : "linux";

const bridge = {
	version: typeof __AE_VERSION__ === "string" ? __AE_VERSION__ : "0.0.0",
	platform,
	arch: "arm64",
	mode: "bundled" as const,
	/** The artifact shows the bundled copy only: the live site is opened in the browser. */
	open: (where: "bundled" | "live") => {
		if (where === "live") {
			const a = document.createElement("a");
			a.href = SITE;
			a.target = "_blank";
			a.rel = "noopener";
			document.body.append(a);
			a.click();
			a.remove();
		}
		return Promise.resolve(where === "live");
	},
	hardware: () => invoke("desktop:hardware"),
	llm: {
		start: (modelUrl: string) => invoke("desktop:llm-start", modelUrl).catch((e: Error) => ({ ok: false, error: e.message })),
		stop: () => invoke("desktop:llm-stop").catch(() => false),
	},
	stt: { endpoint: () => invoke("desktop:stt-endpoint").catch((e: Error) => ({ ok: false, error: e.message })) },
	media: { endpoint: () => invoke("desktop:media-endpoint").catch((e: Error) => ({ ok: false, error: e.message })) },
	live: {
		capabilities: () => invoke("desktop:live-capabilities").catch((e: Error) => ({ ok: false, error: e.message })),
		openPlayer: (playlistId: string, size?: { width: number; height: number }) => invoke("desktop:live-open-player", playlistId, size),
		start: (opts: unknown) => invoke("desktop:live-start", opts),
		stop: (playlistId?: string) => invoke("desktop:live-stop", playlistId),
		status: (playlistId?: string) => invoke("desktop:live-status", playlistId),
		chunk: (data: ArrayBuffer) => send("desktop:live-chunk", data),
		captureState: (s: string, detail?: string) => send("desktop:live-capture-state", s, detail),
	},
	web: {
		fetch: (url: string, opts?: unknown) => invoke("desktop:fetch-public", url, opts).catch((e: Error) => ({ ok: false, error: e.message })),
		saveMedia: (url: string, opts?: unknown) => invoke("desktop:save-web-media", url, opts).catch((e: Error) => ({ ok: false, error: e.message })),
		fetchFile: (url: string, opts: unknown) => invoke("desktop:fetch-public-file", url, opts).catch((e: Error) => ({ ok: false, error: e.message })),
	},
	agent: {
		status: () => invoke("desktop:agent-status").catch(() => null),
		enable: (on: boolean) => invoke("desktop:agent-enable", on).catch(() => null),
		tunnel: (on: boolean) => invoke("desktop:agent-tunnel", on).catch(() => null),
		newAddress: () => invoke("desktop:agent-new-address").catch(() => null),
		attach: () => send("desktop:agent-attach"),
		send: (message: unknown) => send("desktop:agent-from-page", message),
		onMessage: (fn: (m: unknown) => void) => onChannel("desktop:agent-to-page", fn as (...a: unknown[]) => void),
		onStatus: (fn: (s: unknown) => void) => onChannel("desktop:agent-status", fn as (...a: unknown[]) => void),
	},
	library: {
		info: () => invoke("desktop:library-info").catch(() => null),
		list: () => invoke("desktop:library-list").catch(() => []),
		read: (id: string) => invoke("desktop:library-read", id).catch(() => null),
		write: (row: unknown) => invoke("desktop:library-write", row).catch(() => null),
		rename: (id: string, name: string) => invoke("desktop:library-rename", id, name).catch(() => null),
		remove: (id: string) => invoke("desktop:library-remove", id).catch(() => false),
		clone: (id: string, newId: string, name?: string) => invoke("desktop:library-clone", id, newId, name).catch(() => null),
		versions: (id: string) => invoke("desktop:library-versions", id).catch(() => []),
		restoreVersion: (id: string, name: string) => invoke("desktop:library-restore-version", id, name).catch(() => null),
		media: (projectId: string, mediaId: string) => invoke("desktop:library-media", projectId, mediaId).catch(() => null),
		mediaUploadUrl: (projectId: string, mediaId: string) => invoke("desktop:library-media-upload-url", projectId, mediaId).catch(() => null),
		removeMedia: (projectId: string, mediaId: string) => invoke("desktop:library-remove-media", projectId, mediaId).catch(() => false),
		/**
		 * A page in an artifact cannot read a dropped file's path, so a file
		 * is never linked where it is: null makes the editor copy it into the
		 * project instead, as it does in a browser.
		 */
		linkFile: (_file: File) => Promise.resolve(null),
		linked: (id: string) => invoke("desktop:library-linked", id).catch(() => null),
		relink: (id: string) => invoke("desktop:library-relink", id).catch(() => null),
	},
};
if (bridgeInstalled) Object.defineProperty(window, "actionEditorDesktop", { value: Object.freeze(bridge), configurable: false, writable: false });

/* ------------------------------------------------------------------ */
/* The status strip and dialogs                                        */
/* ------------------------------------------------------------------ */

const ui = (() => {
	let host: HTMLElement | null = null;
	let root: ShadowRoot | null = null;
	const css = `
:host{all:initial}
.strip{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483646;display:flex;gap:12px;align-items:center;max-width:min(92vw,640px);
  padding:10px 14px;border-radius:12px;background:${D.surface};color:${D.text};font:14px/1.45 ${STANDALONE_FONT};box-shadow:0 8px 30px rgba(0,0,0,.45);border:1px solid ${D.border}}
.strip p{margin:0;flex:1}
.bar{height:4px;border-radius:4px;background:${D.border};overflow:hidden;margin-top:6px}.bar i{display:block;height:100%;background:${D.accent};width:0}
button{font:600 14px ${STANDALONE_FONT};min-height:36px;padding:0 14px;border-radius:9px;border:0;background:${D.accent};color:${D.onAccent};cursor:pointer}
button.ghost{background:transparent;color:${D.muted};border:1px solid ${D.borderStrong}}
.scrim{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:grid;place-items:center}
.box{width:min(92vw,440px);background:${D.surface};color:${D.text};border:1px solid ${D.border};border-radius:14px;padding:20px;font:14px/1.5 ${STANDALONE_FONT}}
.box h2{font-size:16px;margin:0 0 8px}.box p{margin:0 0 16px;color:${D.muted};white-space:pre-wrap}.row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}`;
	function mount(): ShadowRoot {
		if (root) return root;
		host = document.createElement("action-editor-desktop");
		root = host.attachShadow({ mode: "closed" });
		const style = document.createElement("style");
		style.textContent = css;
		root.append(style);
		(document.body || document.documentElement).append(host);
		return root;
	}
	let strip: HTMLElement | null = null;
	type Action = { label: string; run: () => void };
	function show(text: string, action?: Action | Action[], progress?: number, dismiss = false): void {
		const r = mount();
		strip?.remove();
		strip = document.createElement("div");
		strip.className = "strip";
		const body = document.createElement("div");
		body.style.flex = "1";
		const p = document.createElement("p");
		p.textContent = text;
		body.append(p);
		if (typeof progress === "number") {
			const bar = document.createElement("div");
			bar.className = "bar";
			const fill = document.createElement("i");
			fill.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
			bar.append(fill);
			body.append(bar);
		}
		strip.append(body);
		(Array.isArray(action) ? action : action ? [action] : []).forEach((a, i) => {
			const b = document.createElement("button");
			b.textContent = a.label;
			if (i > 0) b.className = "ghost";
			b.onclick = a.run;
			strip!.append(b);
		});
		if (dismiss) {
			const b = document.createElement("button");
			b.className = "ghost";
			b.textContent = "Dismiss";
			b.onclick = () => {
				strip?.remove();
				strip = null;
			};
			strip.append(b);
		}
		r.append(strip);
	}
	function set(kind: "ready"): void {
		if (kind === "ready") {
			strip?.remove();
			strip = null;
		}
	}
	function dialog(o: { type?: string; message?: string; detail?: string; buttons?: string[]; defaultId?: number; cancelId?: number }): Promise<number> {
		const r = mount();
		return new Promise((resolve) => {
			const scrim = document.createElement("div");
			scrim.className = "scrim";
			const box = document.createElement("div");
			box.className = "box";
			box.setAttribute("role", "dialog");
			const h = document.createElement("h2");
			h.textContent = o.message || "Action Editor";
			const p = document.createElement("p");
			p.textContent = o.detail || "";
			const row = document.createElement("div");
			row.className = "row";
			const buttons = o.buttons?.length ? o.buttons : ["OK"];
			buttons.forEach((label, i) => {
				const b = document.createElement("button");
				b.textContent = label;
				if (i !== (o.defaultId ?? buttons.length - 1)) b.className = "ghost";
				b.onclick = () => {
					scrim.remove();
					resolve(i);
				};
				row.append(b);
			});
			box.append(h, p, row);
			scrim.append(box);
			r.append(scrim);
			(row.lastElementChild as HTMLButtonElement | null)?.focus();
		});
	}
	return { show, set, dialog };
})();

async function answerAsk(kind: string, payload: unknown): Promise<unknown> {
	if (kind === "dialog") {
		void desktop?.window.show().catch(() => {});
		return { response: await ui.dialog(payload as Parameters<typeof ui.dialog>[0]) };
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* Starting the helper                                                 */
/* ------------------------------------------------------------------ */

const SUPPORT = "Library/Application Support/Action Editor Artifact";
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const FIND_APP = [
	"$HOME/Applications/Action Editor.app",
	"/Applications/Action Editor.app",
	"$HOME/Desktop/Action Editor.app",
	"$HOME/Documents/ExtensibleContentApp/desktop/release/mac-arm64/Action Editor.app",
	"$HOME/Documents/ExtensibleContentApp/desktop/release/mac/Action Editor.app",
];

async function sh(command: string, timeout = 60_000): Promise<{ code: number | null; out: string }> {
	const r = await desktop!.childProcess.exec(command, { timeout });
	return { code: r.code, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}

/** A long command, without exec's time limit; resolves with its exit code. */
function shLong(command: string): Promise<number | null> {
	return new Promise((resolve) => {
		const p = desktop!.childProcess.spawn("/bin/sh", ["-c", command]);
		p.on("error", () => resolve(-1));
		p.on("close", (code) => resolve(code));
	});
}

/** Where the Action Editor app is that the programs come from, or "". */
async function findSourceApp(): Promise<string> {
	const loop = FIND_APP.map((p) => `"${p}"`).join(" ");
	const r = await sh(
		`for p in ${loop}; do [ -x "$p/Contents/MacOS/Action Editor" ] && echo "$p" && exit 0; done; mdfind "kMDItemCFBundleIdentifier == 'com.actioneditor.desktop'" 2>/dev/null | grep -v "/${SUPPORT.split("/").pop()}/" | head -1`,
	);
	return r.out.split("\n")[0]?.trim() || "";
}

/** Copies the app into Application Support when it is not there or the source changed. Answers the copy's path. */
async function ensureAppCopy(home: string): Promise<string> {
	const support = `${home}/${SUPPORT}`;
	const dest = `${support}/Action Editor.app`;
	const marker = `${support}/source.json`;
	const src = await findSourceApp();
	const haveCopy = await desktop!.fs.exists(`${dest}/Contents/MacOS/Action Editor`);
	if (!src) {
		if (haveCopy) return dest;
		throw new Error(
			"Action Editor.app was not found. Put it in Applications (or build it with pnpm desktop:build) and reopen this app.",
		);
	}
	const stamp = (await sh(`stat -f %m ${q(`${src}/Contents/Resources/app.asar`)} ${q(`${src}/Contents/Info.plist`)} 2>/dev/null | tr '\\n' ' '`)).out;
	let saved: { src?: string; stamp?: string } = {};
	try {
		saved = JSON.parse(await desktop!.fs.readFile(marker, "utf8"));
	} catch {
		/* first run */
	}
	if (haveCopy && saved.src === src && saved.stamp === stamp) return dest;

	// Room for it: the copy plus a quarter again.
	const need = Number((await sh(`du -sk ${q(src)} | cut -f1`)).out) || 0;
	const free = Number((await sh(`df -k ${q(home)} | tail -1 | awk '{print $4}'`)).out) || 0;
	if (need && free && free < need * 1.25) {
		throw new Error(
			`Setting up needs about ${Math.ceil(need / 1048576)} GB free to copy Action Editor's programs and models; this Mac has ${(free / 1048576).toFixed(1)} GB.`,
		);
	}
	await desktop!.fs.mkdir(support, { recursive: true });
	const tmp = `${dest}.partial`;
	ui.show(haveCopy ? "Updating Action Editor's programs…" : "Setting up: copying Action Editor's programs and models (first run only)…", undefined, 0);
	const poll = setInterval(() => {
		void sh(`du -sk ${q(tmp)} 2>/dev/null | cut -f1`, 10_000).then((r) => {
			const done = Number(r.out) || 0;
			if (need) ui.show(haveCopy ? "Updating Action Editor's programs…" : "Setting up: copying Action Editor's programs and models (first run only)…", undefined, done / need);
		});
	}, 1000);
	try {
		// Into a folder of its own first, then swapped in: a stopped copy never looks finished.
		const code = await shLong(`rm -rf ${q(tmp)} && ditto ${q(src)} ${q(tmp)} && rm -rf ${q(dest)} && mv ${q(tmp)} ${q(dest)}`);
		if (code !== 0) throw new Error("Copying Action Editor.app into Application Support failed.");
	} finally {
		clearInterval(poll);
	}
	await desktop!.fs.writeFile(marker, JSON.stringify({ src, stamp, at: new Date().toISOString() }), "utf8");
	return dest;
}

/** The browser editor: why, and what the person can do about it. Reloads into it when the page started in full mode. */
function goBrowser(why: string, action?: { label: string; run: () => void }, quiet = false): void {
	settle("failed", why);
	try {
		sessionStorage.setItem("ae.artifact.why", why);
	} catch {
		/* shown now only */
	}
	if (switchMode(startMode === "browser-chosen" ? "browser-chosen" : "browser")) return;
	// The floating view is a few hundred pixels: the strip would cover it, and says nothing new there.
	if (quiet) return;
	if (!manifestAsksFullAccess()) {
		// The shared copy: said once per browser, since the strip sits over the editor's own windows.
		try {
			if (localStorage.getItem("ae.artifact.introSeen") === "1") return;
			localStorage.setItem("ae.artifact.introSeen", "1");
		} catch {
			/* said every time */
		}
		ui.show(
			`AI here is Claude on your own Claude plan: Claude asks you first. A Claude artifact cannot download from the internet, so when a feature needs a file (a voice or speech model, FFmpeg) Action Editor asks you to download it and add it, once. Your work stays in this browser; Export → Account Data takes it with you.`,
			action ? [action, OPEN_SITE] : OPEN_SITE,
			undefined,
			true,
		);
		return;
	}
	ui.show(`${why} The editor runs as it does in a browser: projects stay in this app, without FFmpeg, captions or local AI on this Mac.`, action, undefined, true);
}

/** Setup failed in full mode this session: the browser editor until the app is opened again, so it does not loop. */
function setupFailed(): boolean {
	try {
		return sessionStorage.getItem("ae.artifact.setupFailed") === "1";
	} catch {
		return false;
	}
}

/** Whether this build's manifest lists "full-access": the shared build leaves it out. */
function manifestAsksFullAccess(): boolean {
	try {
		const tag = document.getElementById("claude-artifacts-manifest");
		const permissions = (JSON.parse(tag?.textContent || "{}") as { permissions?: unknown }).permissions;
		return Array.isArray(permissions) && permissions.includes("full-access");
	} catch {
		return true;
	}
}

async function startHelper(): Promise<void> {
	desktop = (await claudeUse("desktop")) as Desktop | null;
	// The installed app's window (the editor's, or the floating view), its menu and global shortcuts.
	// A window with setOptions is the app's own; elsewhere the object holds only `install`.
	let floating: Floating | null = null;
	if (desktop?.window?.setOptions) {
		floating = await startFloating(desktop as unknown as FloatingDesktop, ui.show).catch(() => null);
		void setIcon();
	}
	if (!desktop?.fs) {
		if (floating && !manifestAsksFullAccess()) {
			// Installed, and the copy shared outside our organization (scripts/artifact/build.mjs: PERMISSIONS).
			goBrowser("This is the shared copy of Action Editor, which does not ask for access to this computer.", floating.offer, floating.active);
			return;
		}
		const installState = await desktop?.install?.state().catch(() => "unavailable");
		goBrowser(
			"Action Editor's desktop features need it installed as an app (Claude for Mac).",
			installState === "available" ? { label: "Install as app", run: () => void desktop!.install.request().catch(() => {}) } : undefined,
		);
		return;
	}
	if ((await desktop.os.platform()) !== "darwin") {
		goBrowser("Action Editor's desktop features are on a Mac for now.");
		return;
	}

	const access = await desktop.permissions.state("full-access").catch(() => "unavailable");
	if (access === "unavailable") {
		if (!manifestAsksFullAccess()) {
			// The copy shared outside our organization (scripts/artifact/build.mjs: PERMISSIONS).
			goBrowser("This is the shared copy of Action Editor, which does not ask for access to this computer.", floating?.offer, floating?.active);
			return;
		}
		goBrowser("Full access is not available for this app (it is allowed only for apps made in your organization).");
		return;
	}
	if (access === "denied") {
		goBrowser("Full access is turned off for this app.", { label: "Permissions…", run: () => void desktop!.permissions.manage().then(() => location.reload()) });
		return;
	}
	const desktopOffer = { label: "Use desktop mode", run: () => void desktop!.permissions.request(["full-access"]).then((st) => st["full-access"] === "granted" && (switchMode("full") || location.reload())) };
	if (startMode === "browser-chosen") {
		settle("failed", "browser editor chosen");
		ui.show("Browser editor. Desktop mode keeps projects in Documents and runs FFmpeg, captions and local AI on this Mac.", desktopOffer, undefined, true);
		return;
	}
	if (setupFailed() && !bridgeInstalled) {
		let why = "Desktop mode could not start.";
		try {
			why = sessionStorage.getItem("ae.artifact.why") || why;
		} catch {
			/* the general line */
		}
		settle("failed", why);
		ui.show(`${why} The editor runs as it does in a browser until you try again.`, { label: "Try again", run: retryDesktop }, undefined, true);
		return;
	}
	if (access !== "granted") {
		const choice = await new Promise<"full" | "browser">((resolve) => {
			const ask = () =>
				void desktop!.permissions
					.request(["full-access"])
					.then((st) => resolve(st["full-access"] === "granted" ? "full" : "browser"))
					.catch(() => resolve("browser"));
			ui.show("Action Editor can keep projects in Documents and run its programs (FFmpeg, captions, local AI) on this Mac with full access.", [
				{ label: "Allow", run: ask },
				{ label: "Use in browser", run: () => resolve("browser") },
			]);
		});
		if (choice === "browser") {
			settle("failed", "browser editor chosen");
			if (!switchMode("browser-chosen")) ui.show("Browser editor. Desktop mode keeps projects in Documents and runs FFmpeg, captions and local AI on this Mac.", desktopOffer, undefined, true);
			return;
		}
	}
	if (!bridgeInstalled) {
		// Desktop mode is possible now: start the page again with the bridge on it.
		if (switchMode("full")) return;
	}

	try {
		const home = await desktop.os.homedir();
		tmpDir = await desktop.os.tmpdir();
		const appCopy = await ensureAppCopy(home);
		ui.show("Starting Action Editor's helper…");
		// The helper is this artifact version's own file, beside this one. It is checked against
		// the hash this build wrote in (SIDECAR_SHA256) before it is written out and run.
		const fetched = await nativeFetch(`${BASE}ae-bridge/sidecar.js`, { cache: "no-store" });
		if (!fetched.ok) throw new Error(`the helper script is missing (HTTP ${fetched.status})`);
		const script = new Uint8Array(await fetched.arrayBuffer());
		if (SIDECAR_SHA256) {
			const got = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", script)), (b) => b.toString(16).padStart(2, "0")).join("");
			if (got !== SIDECAR_SHA256) throw new Error("The helper script is not the one this version of the app was built with. Reload the app.");
		}
		const scriptPath = `${home}/${SUPPORT}/sidecar.cjs`;
		await desktop.fs.writeFile(scriptPath, script);
		const version = (await sh(`plutil -extract CFBundleShortVersionString raw ${q(`${appCopy}/Contents/Info.plist`)}`)).out || "0.0.0";

		const p = desktop.childProcess.spawn(`${appCopy}/Contents/MacOS/Action Editor`, [scriptPath], {
			cwd: `${home}/${SUPPORT}`,
			env: {
				ELECTRON_RUN_AS_NODE: "1",
				AE_RESOURCES: `${appCopy}/Contents/Resources`,
				AE_APP_VERSION: version,
				HOME: home,
				TMPDIR: tmpDir,
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
				LANG: "en_US.UTF-8",
			},
		});
		helper = p;
		let errTail = "";
		p.stdout.on("data", fromHelper);
		p.stderr.on("data", (c) => {
			errTail = (errTail + c).slice(-4000);
		});
		p.on("error", (err) => {
			settle("failed", err.message);
			ui.show(`Action Editor's helper could not start: ${err.message}`, undefined, undefined, true);
		});
		p.on("exit", (code) => {
			const duringSetup = state === "starting";
			helper = null;
			// The error itself, not the end of its stack: the first line that names one, else the last line.
			const lines = errTail.split("\n").map((l) => l.trim()).filter(Boolean);
			const named = lines.filter((l) => /(Error|error:|Cannot |could not start)/.test(l) && !/^at /.test(l));
			const why = `Action Editor's helper stopped (exit ${code}). ${(named.length ? named.slice(0, 2) : lines.slice(-1)).join(" ")}`;
			console.error("[action-editor] helper stderr:\n" + errTail);
			for (const [, s] of streams) s.error("helper stopped");
			streams.clear();
			for (const [, c] of pendingCalls) c.no(new Error(why));
			pendingCalls.clear();
			if (duringSetup) {
				try {
					sessionStorage.setItem("ae.artifact.setupFailed", "1");
				} catch {
					/* may try again once */
				}
				goBrowser(why, { label: "Try again", run: retryDesktop });
				return;
			}
			settle("failed", why);
			ui.show(why, { label: "Restart", run: () => location.reload() });
		});
		setTimeout(() => {
			if (state === "starting") {
				try {
					sessionStorage.setItem("ae.artifact.setupFailed", "1");
				} catch {
					/* may try again once */
				}
				void p.kill().catch(() => {});
				goBrowser(`Action Editor's helper did not answer in time. ${errTail.slice(-300)}`, { label: "Try again", run: retryDesktop });
			}
		}, 45_000);
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		try {
			sessionStorage.setItem("ae.artifact.setupFailed", "1");
		} catch {
			/* may loop once more */
		}
		goBrowser(why, { label: "Try again", run: retryDesktop });
	}
}

/** Desktop mode once more, after a failed setup. */
function retryDesktop(): void {
	try {
		sessionStorage.removeItem("ae.artifact.setupFailed");
		sessionStorage.removeItem("ae.artifact.reloads");
	} catch {
		/* reload anyway */
	}
	if (!switchMode("full")) location.reload();
}

/** The app's icon in the Dock, from the editor's own mark. */
async function setIcon(): Promise<void> {
	try {
		const img = new Image();
		img.src = `${BASE}ae-bridge/icon.svg`;
		await img.decode();
		const c = document.createElement("canvas");
		c.width = c.height = 512;
		const g = c.getContext("2d")!;
		g.fillStyle = D.page;
		g.beginPath();
		g.roundRect(24, 24, 464, 464, 104);
		g.fill();
		g.drawImage(img, 96, 96, 320, 320);
		await desktop?.app.dock.setIcon(c.toDataURL("image/png"));
	} catch {
		/* the stock icon then */
	}
}

/**
 * Claude, on the person's own Claude plan, for the editor's AI
 * (lib/llm/backends/claude-plan-backend.ts). Only where the artifact declares
 * the "sample" capability and no helper runs a model on this computer: there
 * an artifact can download no model, and Claude is the one the page may ask.
 * Claude asks the person to allow it at the first question, and each answer
 * spends their usage, never the publisher's.
 */
async function offerClaude(): Promise<void> {
	if (bridgeInstalled) return;
	const sample = (await claudeUse("sample")) as ((input: unknown, options?: unknown) => Promise<{ text: string; truncated?: boolean }>) | null;
	if (typeof sample !== "function") return;
	Object.defineProperty(window, "actionEditorClaude", {
		value: Object.freeze({ complete: (input: unknown, options?: unknown) => sample(input, options) }),
		configurable: false,
		writable: false,
	});
}
void offerClaude();

void startHelper();
