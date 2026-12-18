/**
 * The page side of the AWS editor: `window.actionEditorDesktop`, the same
 * object the desktop app's preload gives a page (desktop/src/preload.ts,
 * typed in lib/desktop/bridge.ts), with every call a POST to this machine's
 * /__ae/rpc/<name> instead of an IPC message. server.ts puts the script in
 * every HTML page it passes on, ahead of the editor's own scripts.
 */

/** The calls a page may make; anything else is refused before it reaches a handler. */
export const BRIDGE_CHANNELS: ReadonlySet<string> = new Set([
	"hardware",
	"llm-start",
	"llm-stop",
	"stt-endpoint",
	"media-endpoint",
	"fetch-public",
	"save-web-media",
	"library-info",
	"library-list",
	"library-read",
	"library-write",
	"library-rename",
	"library-remove",
	"library-clone",
	"library-versions",
	"library-restore-version",
	"library-media",
	"library-media-upload-url",
	"library-remove-media",
	"library-linked",
	"library-posts-list",
	"library-post-write",
	"library-post-video-upload-url",
	"library-post-remove",
	"save-destinations",
]);

/** Every loopback address the desktop modules hand out, made reachable through this server. */
export function rewriteLoopback(text: string, loopbackOrigin: string, publicBase: string): string {
	if (!loopbackOrigin) return text;
	return text.split(loopbackOrigin).join(publicBase);
}

/** The script tag, first thing in <head> so it runs before any of the editor's scripts. */
export function injectBridge(html: string): string {
	const tag = '<script src="/__ae/bridge.js"></script>';
	if (html.includes(tag)) return html;
	const head = /<head[^>]*>/i.exec(html);
	if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
	return /<html/i.test(html) ? html.replace(/<html[^>]*>/i, (m) => m + tag) : html;
}

/** Hosts whose files the machine may hold (models, fonts): a fetch to one asks the machine first. */
export const MIRRORED_HOSTS = [
	"huggingface.co",
	"cdn-lfs.huggingface.co",
	"cdn-lfs-us-1.huggingface.co",
	"raw.githubusercontent.com",
	"fonts.googleapis.com",
	"fonts.gstatic.com",
];

export function bridgeScript(info: { version: string; platform: string; arch: string }): string {
	return `(() => {
"use strict";
if (window.top !== window.self || window.actionEditorDesktop) return;
const LIVE = "https://www.actioneditor.com/app";
async function call(name, ...args) {
	const res = await fetch("/__ae/rpc/" + name, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		body: JSON.stringify({ args }),
	});
	if (res.status === 401) { location.href = "/__ae/login"; throw new Error("sign in"); }
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error || res.statusText);
	return body.result;
}
const safe = (fallback, fn) => (...args) => fn(...args).catch(() => fallback);
const noLive = { ok: false, error: "Streaming out is in the desktop app; this machine does not send streams." };
window.actionEditorDesktop = Object.freeze({
	version: ${JSON.stringify(info.version)},
	platform: ${JSON.stringify(info.platform)},
	arch: ${JSON.stringify(info.arch)},
	mode: "bundled",
	server: true,
	open: async (where) => {
		if (where === "live") { window.open(LIVE, "_blank", "noopener"); return true; }
		if (where === "bundled") { location.href = "/guest"; return true; }
		return false;
	},
	hardware: safe(null, () => call("hardware")),
	llm: {
		start: (modelUrl) => call("llm-start", modelUrl).catch((e) => ({ ok: false, error: String(e && e.message || e) })),
		stop: safe(false, () => call("llm-stop")),
	},
	stt: { endpoint: () => call("stt-endpoint").catch((e) => ({ ok: false, error: String(e && e.message || e) })) },
	media: { endpoint: () => call("media-endpoint").catch((e) => ({ ok: false, error: String(e && e.message || e) })) },
	web: {
		fetch: (url, opts) => call("fetch-public", url, opts).catch((e) => ({ ok: false, error: String(e && e.message || e) })),
		saveMedia: (url, opts) => call("save-web-media", url, opts).catch((e) => ({ ok: false, error: String(e && e.message || e) })),
	},
	live: {
		capabilities: async () => noLive,
		openPlayer: async () => false,
		start: async () => noLive,
		stop: async () => true,
		status: async (playlistId) => ({ state: "idle", playlistId: playlistId || null, startedAt: null, error: null, target: null }),
	},
	// This machine's own connections (Settings page): HighLevel, S3, an Action Editor account.
	saveTo: {
		destinations: safe([], () => call("save-destinations")),
		upload: async (provider, blob, name) => {
			const res = await fetch("/__ae/save?provider=" + encodeURIComponent(provider) + "&name=" + encodeURIComponent(name || "file"), {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": blob.type || "application/octet-stream" },
				body: blob,
			});
			const body = await res.json().catch(() => ({}));
			return res.ok ? { ok: true, url: body.url || "" } : { ok: false, error: body.error || res.statusText };
		},
		// A To review video into the signed-in Action Editor account's review queue.
		sendToReview: async (blob, name, copy) => {
			const res = await fetch("/__ae/review?name=" + encodeURIComponent(name || "video.mp4") + "&copy=" + encodeURIComponent(JSON.stringify(copy || {})), {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": blob.type || "video/mp4" },
				body: blob,
			});
			const body = await res.json().catch(() => ({}));
			return res.ok ? body : { ok: false, error: body.error || res.statusText };
		},
		settingsUrl: "/__ae/settings",
	},
	library: {
		info: safe(null, () => call("library-info")),
		list: safe([], () => call("library-list")),
		read: safe(null, (id) => call("library-read", id)),
		write: safe(null, (row) => call("library-write", row)),
		rename: safe(null, (id, name) => call("library-rename", id, name)),
		remove: safe(false, (id) => call("library-remove", id)),
		clone: safe(null, (id, newId, name) => call("library-clone", id, newId, name)),
		versions: safe([], (id) => call("library-versions", id)),
		restoreVersion: safe(null, (id, name) => call("library-restore-version", id, name)),
		media: safe(null, (projectId, mediaId) => call("library-media", projectId, mediaId)),
		mediaUploadUrl: safe(null, (projectId, mediaId) => call("library-media-upload-url", projectId, mediaId)),
		removeMedia: safe(false, (projectId, mediaId) => call("library-remove-media", projectId, mediaId)),
		// A browser cannot name a file's place on the user's computer: the editor keeps a copy in the project instead.
		linkFile: async () => null,
		linked: safe(null, (id) => call("library-linked", id)),
		relink: async () => null,
		listPosts: safe([], () => call("library-posts-list")),
		writePost: safe(null, (post) => call("library-post-write", post)),
		postVideoUploadUrl: safe(null, (id) => call("library-post-video-upload-url", id)),
		removePost: safe(false, (id) => call("library-post-remove", id)),
	},
});
// Models and fonts this machine holds are read from it, not from the network.
const MIRRORED = new Set(${JSON.stringify(MIRRORED_HOSTS)});
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
	try {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
		const method = (init && init.method) || (input && typeof input === "object" && "method" in input ? input.method : "GET");
		if (url && /^https:/.test(url) && (method || "GET").toUpperCase() === "GET" && MIRRORED.has(new URL(url).hostname)) {
			const local = await nativeFetch("/__ae/mirror?u=" + encodeURIComponent(url), { credentials: "same-origin", headers: init && init.headers });
			if (local.ok) return local;
		}
	} catch (_) { /* the network then */ }
	return nativeFetch(input, init);
};
})();
`;
}
