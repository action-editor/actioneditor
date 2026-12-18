/**
 * The bridge's calls (`window.actionEditorDesktop`, desktop/src/preload.ts),
 * answered in the main process. Shared by the Electron app (main.ts) and the
 * artifact helper (artifact/sidecar.ts), which runs the same handlers under
 * Node with a stand-in for Electron: each passes in what differs between them.
 */
import { app, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, type Session } from "electron";
import { urlForLog } from "../../lib/desktop/plugin-frames";
import { fetchPublicFeed, RssFetchError } from "../../lib/rss/public-url";
import { readUrlBytes } from "../../lib/util/url-bytes";
import { registerAgentIpc } from "./agent";
import { siteInfo } from "./site";
import { llmBaseUrl, mediaUrl, modelFileFor, sttUrl } from "./assets";
import { registerLibraryIpc, saveWebMedia } from "./library";
import { registerLiveIpc } from "./live";
import { log } from "./log";
import { livePluginsOn } from "./plugins";
import { hardwareReport } from "./native/hardware";
import { llmKey, startLlmForUrl, stopLlm } from "./native/helpers";
import { mediaOperations } from "./native/media";
import { sttKey, sttSetup } from "./native/stt";

export interface BridgeDeps {
	/** The app's own check that the page asking may use the bridge. */
	trustedSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
	/** `AE_DESKTOP_OFFLINE=1`: refuse every request that leaves this computer. */
	offline: boolean;
	/** The editor's window, for the agent's questions to the person. */
	window: () => BrowserWindow | null;
	/** Streaming playlists in windows of their own; left out where something else answers `desktop:live-*`. */
	live?: { session: Session; partition: string; preloadDir: string };
	/** `desktop:open`: show the bundled copy or the live site. Answers whether it will. */
	open: (where: "bundled" | "live") => boolean;
}

export function registerBridge(d: BridgeDeps): void {
	const trustedSender = d.trustedSender;
	const OFFLINE_TEST = d.offline;
	ipcMain.on("desktop:info", (event) => {
		if (!trustedSender(event)) {
			event.returnValue = null;
			return;
		}
		event.returnValue = {
			version: app.getVersion(),
			platform: process.platform,
			arch: process.arch,
			offlineTest: OFFLINE_TEST,
			// Plugins in the live site's online window too (stage P5): read once, when the page loads.
			pluginsLive: livePluginsOn(),
			site: siteInfo(),
		};
	});
	ipcMain.handle("desktop:hardware", async (event) => {
		if (!trustedSender(event)) return null;
		return hardwareReport();
	});
	// The local language model. A page names a model by its network address; only a
	// file the app already holds for that address is ever opened.
	ipcMain.handle("desktop:llm-start", async (event, modelUrl: unknown) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		if (typeof modelUrl !== "string" || !/\.gguf(\?|$)/i.test(modelUrl)) return { ok: false, error: "that model is not on this computer" };
		try {
			if (!(await startLlmForUrl(modelUrl, modelFileFor))) return { ok: false, error: "that model is not on this computer" };
			return { ok: true, baseUrl: llmBaseUrl(), key: llmKey };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	ipcMain.handle("desktop:llm-stop", (event) => {
		if (!trustedSender(event)) return false;
		stopLlm();
		return true;
	});
	registerLibraryIpc(trustedSender);
	// A playlist saved on this computer, played in its own window and sent out by the app.
	if (d.live) registerLiveIpc({ trustedSender, ...d.live });
	// AI apps on this computer (and, when shared, on the web) driving the editor in this window.
	registerAgentIpc({ trustedSender, window: d.window, offline: OFFLINE_TEST });
	// Captions with the native programs: where to send a media file, and the key for it.
	ipcMain.handle("desktop:stt-endpoint", async (event) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		const setup = await sttSetup(modelFileFor);
		if ("error" in setup) return { ok: false, error: setup.error };
		return { ok: true, url: sttUrl(), key: sttKey, model: setup.modelName };
	});
	// Conversions FFmpeg does on this computer: where to send a file, the key, and which are on offer.
	ipcMain.handle("desktop:media-endpoint", async (event) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		const operations = await mediaOperations();
		if (!operations.length) return { ok: false, error: "FFmpeg is not in this build of the app" };
		return { ok: true, url: mediaUrl(), key: sttKey, operations };
	});
	// A public feed or page for the editor's RSS and website sources. The page
	// could not read most of them itself (CORS); this request is the app's own.
	// fetchPublicFeed sends it only to public addresses, each redirect checked
	// again, with no cookies. 5 MB at most unless the caller names a feed's own
	// size setting; this computer reads for itself, so that has no upper limit.
	ipcMain.handle("desktop:fetch-public", async (event, url: unknown, opts: unknown) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		if (typeof url !== "string" || !url) return { ok: false, error: "Not a valid URL" };
		if (OFFLINE_TEST) {
			log("offline-test", `refused fetch-public ${urlForLog(url, 300)}`);
			return { ok: false, error: "This computer is offline" };
		}
		const held = (opts && typeof opts === "object" ? opts : {}) as { etag?: unknown; lastModified?: unknown; maxBytes?: unknown };
		const asked = typeof held.maxBytes === "number" && Number.isFinite(held.maxBytes) && held.maxBytes > 0 ? held.maxBytes : null;
		try {
			const res = await fetchPublicFeed({
				url,
				etag: typeof held.etag === "string" ? held.etag : null,
				lastModified: typeof held.lastModified === "string" ? held.lastModified : null,
				...(asked ? { maxBytes: asked } : {}),
			});
			return {
				ok: true,
				status: res.status,
				body: res.body,
				etag: res.etag,
				lastModified: res.lastModified,
				contentType: res.contentType,
				notModified: res.status === 304,
			};
		} catch (err) {
			return {
				ok: false,
				status: err instanceof RssFetchError ? err.status : undefined,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	});
	// A public file's bytes for the page (a document added by its address): the
	// same guard, at most what the page asks for and never over 100 MB, as
	// base64 so every way to the page carries it.
	ipcMain.handle("desktop:fetch-public-file", async (event, url: unknown, opts: unknown) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		if (typeof url !== "string" || !url) return { ok: false, error: "Not a valid URL" };
		if (OFFLINE_TEST) {
			log("offline-test", `refused fetch-public-file ${urlForLog(url, 300)}`);
			return { ok: false, error: "This computer is offline" };
		}
		const asked = Number((opts as { maxBytes?: unknown } | null)?.maxBytes);
		const cap = Math.min(asked > 0 ? asked : 25 * 1024 * 1024, 100 * 1024 * 1024);
		try {
			const got = await readUrlBytes(url, { cap, timeoutMs: 120_000 });
			return { ok: true, base64: Buffer.from(got.bytes).toString("base64"), contentType: got.contentType };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	// A feed item's or a web page's media file, saved into the library folder
	// ("Web media") so the editor can transcribe and cut it like any file on
	// this computer. The same guard as fetch-public: public addresses only, each
	// redirect checked again, no cookies; audio, video and images only, as large as the disk has room for.
	ipcMain.handle("desktop:save-web-media", async (event, url: unknown, opts: unknown) => {
		if (!trustedSender(event)) return { ok: false, error: "not allowed" };
		if (typeof url !== "string" || !url) return { ok: false, error: "Not a valid URL" };
		if (OFFLINE_TEST) {
			log("offline-test", `refused save-web-media ${urlForLog(url, 300)}`);
			return { ok: false, error: "This computer is offline" };
		}
		const named = (opts && typeof opts === "object" ? opts : {}) as { name?: unknown; folder?: unknown };
		try {
			const link = await saveWebMedia(url, {
				name: typeof named.name === "string" ? named.name : null,
				folder: typeof named.folder === "string" ? named.folder : null,
			});
			return link ? { ok: true, link } : { ok: false, error: "The file could not be saved" };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	ipcMain.handle("desktop:open", (event, where: unknown) => {
		if (!trustedSender(event)) return false;
		if (where !== "live" && where !== "bundled") return false;
		return d.open(where);
	});
}
