/**
 * Where a desktop plugin's files are served from, and which frame is whose.
 *
 *   ae-plugin://<plugin id>/<token>/<path>     one file of one plugin
 *   ae-plugin://<plugin id>/sdk/v1.js          the app's own script for plugins
 *
 * The plugin id is the host, so each plugin is a site of its own to Chromium
 * (its own process) and `'self'` in its policy means that plugin alone. The
 * token is made when the plugin is switched on or reloaded in this launch:
 * an address from an earlier launch, or from before a reload, answers nothing.
 *
 * The main process (desktop/src/plugins.ts) asks three questions of this
 * file: which file does this address name, may this frame ask for this
 * address, and may the process a hung frame lives in be ended. They are kept
 * here, away from Electron, so they can be tested (test/plugin-frames.test.ts).
 *
 * Pure: no imports but the manifest's own rules.
 */
import { isPluginId, isSafePluginPath, pluginPathExtension } from "./plugin-manifest";

export const PLUGIN_SCHEME = "ae-plugin";
/** The path of the app's script for plugins, on every plugin's own address. Version 1 of the interface. */
export const PLUGIN_SDK_PATH = "/sdk/v1.js";

/**
 * The policy on every answer to a plugin frame. `'self'` is the plugin's own
 * address and nothing else. `connect-src 'self'` lets it read its own JSON and
 * `.wasm`; the request lock is what keeps "own" to its own files. A worker
 * starts from a `blob:` that imports the plugin's script.
 *
 * `sandbox allow-scripts` takes the document's origin away even when the
 * frame it is loaded into was made without a `sandbox` attribute. Without it
 * such a frame has storage, and can reach into an empty frame it makes and
 * take the WebRTC the preload removed from its own window (measured).
 */
export const PLUGIN_CSP = [
	"sandbox allow-scripts",
	"default-src 'none'",
	"script-src 'self' 'wasm-unsafe-eval'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"media-src 'self' blob:",
	"font-src 'self'",
	"worker-src 'self' blob:",
	"connect-src 'self'",
	"frame-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
].join("; ");

/** A token as `newPluginToken` in the main process makes them: 32 hex characters. */
const TOKEN = /^[0-9a-f]{32}$/;

export function isPluginToken(value: unknown): value is string {
	return typeof value === "string" && TOKEN.test(value);
}

/** `ae-plugin://<id>/<token>/`: what a plugin's frame is loaded from, and the start of every address it may ask for. */
export function pluginBaseUrl(id: string, token: string): string {
	return `${PLUGIN_SCHEME}://${id}/${token}/`;
}

export function pluginSdkUrl(id: string): string {
	return `${PLUGIN_SCHEME}://${id}${PLUGIN_SDK_PATH}`;
}

export type PluginUrl =
	/** The app's script for plugins. */
	| { id: string; kind: "sdk" }
	/** One of the plugin's files. `path` is empty for the base itself, which is the manifest's `main`. */
	| { id: string; kind: "file"; token: string; path: string };

/**
 * What an `ae-plugin:` address names, or null when it is not one the app
 * could ever answer: another scheme, a host that is not a plugin id, a port or
 * a name in it, a path that is not a plain file path. The query and the part
 * after `#` are the plugin's own business and are ignored.
 */
export function parsePluginUrl(url: string): PluginUrl | null {
	if (typeof url !== "string" || url.length > 2048) return null;
	const head = `${PLUGIN_SCHEME}://`;
	if (!url.toLowerCase().startsWith(head)) return null;
	let rest = url.slice(head.length);
	for (const mark of ["#", "?"]) {
		const at = rest.indexOf(mark);
		if (at >= 0) rest = rest.slice(0, at);
	}
	const slash = rest.indexOf("/");
	if (slash < 0) return null;
	const id = rest.slice(0, slash);
	// Read as written: no decoding of the host, so nothing spelled another way passes for an id.
	if (!isPluginId(id)) return null;
	const pathname = rest.slice(slash);
	if (pathname === PLUGIN_SDK_PATH) return { id, kind: "sdk" };
	const second = pathname.indexOf("/", 1);
	if (second < 0) return null;
	const token = pathname.slice(1, second);
	if (!isPluginToken(token)) return null;
	const raw = pathname.slice(second + 1);
	if (raw === "") return { id, kind: "file", token, path: "" };
	// A safe path has nothing that needs encoding, so an encoded one is refused and never decoded.
	if (!isSafePluginPath(raw)) return null;
	return { id, kind: "file", token, path: raw };
}

/** What the scheme handler needs to know of one plugin to answer for it. */
export interface PluginServing {
	/** The token its frames are served under right now. */
	token: string;
	/** The manifest's `main`: what the base address answers with. Empty for a plugin with no page. */
	main: string;
}

export type PluginFileAnswer =
	| { kind: "sdk"; id: string }
	| { kind: "file"; id: string; path: string; extension: string }
	| { kind: "refuse"; status: 400 | 404 | 405 };

/**
 * Which file a request to the scheme is for. `serving` answers for plugins
 * that are switched on and nothing else, so a plugin that is off, removed or
 * reloaded since (another token) gets 404, as does a file type a plugin may
 * not hold.
 */
export function resolvePluginRequest(input: {
	url: string;
	method: string;
	serving: (id: string) => PluginServing | null;
	extensions: readonly string[];
}): PluginFileAnswer {
	const method = input.method.toUpperCase();
	if (method !== "GET" && method !== "HEAD") return { kind: "refuse", status: 405 };
	const target = parsePluginUrl(input.url);
	if (!target) return { kind: "refuse", status: 400 };
	const serving = input.serving(target.id);
	if (!serving) return { kind: "refuse", status: 404 };
	if (target.kind === "sdk") return { kind: "sdk", id: target.id };
	if (target.token !== serving.token) return { kind: "refuse", status: 404 };
	const path = target.path || serving.main;
	if (!isSafePluginPath(path)) return { kind: "refuse", status: 404 };
	const extension = pluginPathExtension(path);
	if (!input.extensions.includes(extension)) return { kind: "refuse", status: 404 };
	return { kind: "file", id: target.id, path, extension };
}

const TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	css: "text/css; charset=utf-8",
	json: "application/json; charset=utf-8",
	map: "application/json; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	md: "text/plain; charset=utf-8",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	wasm: "application/wasm",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	mp4: "video/mp4",
	webm: "video/webm",
};

/** The content type for a plugin file, by its extension (lower case, no dot). */
export function pluginContentType(extension: string): string {
	return TYPES[extension] ?? "application/octet-stream";
}

/**
 * The headers on every answer to a plugin frame, found or not.
 *
 * A plugin's frame is sandboxed and has no origin, so its module scripts,
 * `import()` and fonts are cross-origin requests that say `Origin: null`, and
 * fail without an allow header. `null` is the narrowest that works: it names
 * frames with no origin, and the request lock already keeps every frame but
 * the plugin's own from asking at all.
 */
export function pluginResponseHeaders(contentType?: string): Record<string, string> {
	return {
		...(contentType ? { "content-type": contentType } : {}),
		"content-security-policy": PLUGIN_CSP,
		"access-control-allow-origin": "null",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
	};
}

/** The bytes of a file a `Range` header asks for, or "whole", or "unsatisfiable". */
export function parseByteRange(header: string | null | undefined, size: number): { start: number; end: number } | "whole" | "unsatisfiable" {
	const range = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
	if (!range || (!range[1] && !range[2])) return "whole";
	let start = 0;
	let end = size - 1;
	if (range[1]) {
		start = Number(range[1]);
		if (range[2]) end = Math.min(Number(range[2]), size - 1);
	} else {
		start = Math.max(0, size - Number(range[2]));
	}
	if (start > end || start >= size) return "unsatisfiable";
	return { start, end };
}

/**
 * Which frames are plugin frames. A frame becomes one when the editor's own
 * page makes it for a plugin's document, and stays one for as long as the
 * frame lives, whatever it tries to load afterwards: that is the point. It is
 * known by its `frameTreeNodeId`, which Chromium never gives to another frame.
 * Every frame inside a plugin frame belongs to the same plugin.
 */
export class PluginFrameBook {
	private readonly nodes = new Map<number, string>();

	/** Record a frame as a plugin's. A frame already recorded keeps its first owner. */
	note(nodeId: number, pluginId: string): void {
		if (!Number.isInteger(nodeId) || this.nodes.has(nodeId)) return;
		this.nodes.set(nodeId, pluginId);
	}

	/** The plugin a frame belongs to, from its own id and those of the frames above it (nearest first). */
	ownerOf(chain: readonly number[]): string | null {
		for (const nodeId of chain) {
			const owner = this.nodes.get(nodeId);
			if (owner) return owner;
		}
		return null;
	}

	get size(): number {
		return this.nodes.size;
	}
}

/** The frame a request or navigation comes from, in the terms the lock needs. */
export interface PluginRequestInput {
	url: string;
	/** Electron's `resourceType`: "mainFrame", "subFrame", "script", "image"… */
	resourceType: string;
	/** The plugin the asking frame belongs to (`PluginFrameBook.ownerOf`), or null. */
	owner: string | null;
	/** The base address of `owner` right now, or null when it is not being served. */
	ownerBase: string | null;
}

export type PluginRequestVerdict =
	/** Not a plugin's frame and not a plugin's address: the rest of the app's rules decide. */
	| { action: "pass" }
	| { action: "allow" }
	| { action: "cancel"; why: string };

/**
 * The request lock. A plugin frame may ask for its own files, the app's
 * script for plugins, and `data:` and `blob:` contents it made itself (never
 * as a document). Everything else it asks for is cancelled, loopback and the
 * app's own servers included. And a plugin's address is answered to that
 * plugin's frames only: the call that makes the frame is let through by the
 * caller before this is asked (`isPluginFrameBirth`).
 */
export function pluginRequestVerdict(input: PluginRequestInput): PluginRequestVerdict {
	const target = input.url.toLowerCase().startsWith(`${PLUGIN_SCHEME}:`);
	if (!input.owner) {
		return target ? { action: "cancel", why: "a plugin's address, asked for by a frame that is not that plugin's" } : { action: "pass" };
	}
	const document = input.resourceType === "mainFrame" || input.resourceType === "subFrame";
	if (!document && (input.url.startsWith("data:") || input.url.startsWith("blob:"))) return { action: "allow" };
	if (input.url === pluginSdkUrl(input.owner) && !document) return { action: "allow" };
	if (input.ownerBase && input.url.startsWith(input.ownerBase)) return { action: "allow" };
	return { action: "cancel", why: "outside the plugin's own files" };
}

/**
 * Whether a request is the editor making a frame for a plugin: a frame
 * document, for a plugin's address, asked for by a frame whose parent is the
 * top frame of the bundled editor. The live site's page never makes one (D15).
 */
export function isPluginFrameBirth(input: {
	resourceType: string;
	/** The asking frame's parent is the window's top frame. */
	parentIsTop: boolean;
	/** The top frame's address. */
	topUrl: string;
	bundledOrigin: string;
}): boolean {
	if (input.resourceType !== "subFrame" || !input.parentIsTop) return false;
	return isOnOrigin(input.topUrl, input.bundledOrigin);
}

/** Whether an address is on an origin, by parsing it: a prefix test would take `http://127.0.0.1:47615.evil.example`. */
export function isOnOrigin(url: string | null | undefined, origin: string): boolean {
	if (!url) return false;
	try {
		return new URL(url).origin === origin;
	} catch {
		return false;
	}
}

/**
 * The navigation lock: what the request lock cannot see (a `blob:` or
 * `data:` document never passes it). A plugin frame may only go to its own
 * files, and a plugin frame may not send any other frame anywhere.
 */
export function pluginNavigationVerdict(input: {
	url: string;
	/** The plugin the navigating frame belongs to, or null. */
	frameOwner: string | null;
	frameOwnerBase: string | null;
	/** The plugin the frame that started the navigation belongs to, or null. */
	initiatorOwner: string | null;
}): { cancel: boolean; why?: string } {
	if (!input.frameOwner) {
		return input.initiatorOwner ? { cancel: true, why: "a plugin frame tried to move another frame" } : { cancel: false };
	}
	if (input.frameOwnerBase && input.url.startsWith(input.frameOwnerBase)) return { cancel: false };
	return { cancel: true, why: "a plugin frame may only show its own files" };
}

/**
 * Whether the process a hung plugin frame lives in may be ended. Only when
 * every frame in it is a plugin's (ending it must never take the editor, or
 * anything else, with it) and the process is one of this app's page
 * renderers. `plugins` is who must be given a new frame afterwards.
 *
 * A hung process whose frame the editor already removed has no frames left,
 * yet the plugin's next frame is put into it and hangs too. It may be ended
 * when it is the process that plugin's frame was last seen in (`lastSeen`).
 */
export function endProcessVerdict(input: {
	/** For each frame living in the process: the plugin it belongs to, or null. */
	owners: readonly (string | null)[];
	/** The process's type in the app's own list of its processes ("Tab" for a page renderer), or null when it is not in it. */
	processType: string | null;
	/** The process is the one the editor's own page lives in. */
	isEditorProcess: boolean;
	/** The plugin whose frame was last seen asking for its files from this process, when the caller kept note. */
	lastSeen?: string | null;
}): { end: true; plugins: string[] } | { end: false; why: string } {
	if (input.owners.length === 0 && !input.lastSeen) return { end: false, why: "that plugin has no frame open" };
	if (input.isEditorProcess) return { end: false, why: "the editor itself lives in that process" };
	if (input.owners.some((owner) => !owner)) return { end: false, why: "a frame that is not a plugin's lives in that process" };
	if (input.processType !== "Tab") return { end: false, why: "that is not one of this app's page processes" };
	const plugins = new Set(input.owners as string[]);
	if (input.lastSeen) plugins.add(input.lastSeen);
	return { end: true, plugins: [...plugins].sort() };
}

/**
 * An address as it may be written to the app's log, which the diagnostics
 * export ships: no query and nothing after `#` (a library address carries its
 * per-launch key there), no plugin token, no contents of a `data:` address,
 * and no name or password.
 */
export function urlForLog(url: string | null | undefined, max = 200): string {
	if (typeof url !== "string" || url === "") return "(no address)";
	const colon = url.indexOf(":");
	const scheme = colon > 0 ? url.slice(0, colon).toLowerCase() : "";
	if (scheme === "data") return "data:…";
	let text = url;
	let cut = false;
	for (const mark of ["#", "?"]) {
		const at = text.indexOf(mark);
		if (at >= 0) {
			text = text.slice(0, at);
			cut = true;
		}
	}
	text = text.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
	if (scheme === PLUGIN_SCHEME) text = text.replace(/^([^/]*\/\/[^/]*\/)[0-9a-f]{32}(\/|$)/i, "$1…$2");
	if (text.length > max) text = `${text.slice(0, max)}…`;
	return cut ? `${text}?…` : text;
}
