/**
 * The one thing the app adds to a page: `window.actionEditorDesktop`. It is
 * put on the bundled copy and on the live site, in the top frame only, and on
 * nothing else the window might ever show. The main process checks the
 * sender of every call again (desktop/src/main.ts).
 *
 * Runs sandboxed: no Node here, only what Electron gives a preload script.
 *
 * It also runs in the frames inside the page (`nodeIntegrationInSubFrames`),
 * for one job: a plugin's frame loses WebRTC before its first script runs
 * (the end of this file). Every other frame is left as it was, and no frame
 * but the top one is given the bridge.
 */
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

// Inlined by the bundler: a sandboxed preload cannot load another file at run time.
import { LOCAL_ORIGIN } from "./origins";

const here = (() => {
	try {
		return window.location.origin;
	} catch {
		return "";
	}
})();

/** The bundled copy's address: the only page that is given `plugins` (desktop/src/origins.ts, LOCAL_ORIGIN). */
const BUNDLED = LOCAL_ORIGIN;

// The live site is the person's choice (site.ts), so the main process says
// which it is; it answers null to any page on neither of the app's origins.
const info = (window.top === window.self && (here === BUNDLED || here.startsWith("https://"))
	? ipcRenderer.sendSync("desktop:info")
	: null) as {
		version: string;
		platform: string;
		arch: string;
		offlineTest: boolean;
		/** The live site asked for this app or an older one: its online window gets `plugins` too (stage P5). */
		pluginsLive?: boolean;
		/** The live site the app signs in to, and Action Editor's own. */
		site: { current: string; default: string };
	} | null;

if (info) {
	contextBridge.exposeInMainWorld("actionEditorDesktop", {
		/** The app's version, for the About line and the update notice. */
		version: info.version,
		platform: info.platform,
		arch: info.arch,
		/** Which copy of the editor this page is: the one in the app, or the live site. */
		mode: here === BUNDLED ? "bundled" : "live",
		/** Switch the window between the bundled copy and the live site. */
		open: (where: "bundled" | "live") => ipcRenderer.invoke("desktop:open", where),
		/**
		 * The site the app signs in to. `choose` takes a typed address, checks it
		 * is an Action Editor install, asks the person, and restarts the app on
		 * that site's sign-in page; it answers only when it does not switch.
		 * `useDefault` goes back to Action Editor's own.
		 */
		site: {
			current: info.site.current,
			default: info.site.default,
			choose: (address: string) => ipcRenderer.invoke("desktop:site-choose", address),
			useDefault: () => ipcRenderer.invoke("desktop:site-choose", info.site.default),
		},
		/** This computer's memory, cores and graphics, and the model sizes that suit it. */
		hardware: () => ipcRenderer.invoke("desktop:hardware"),
		/**
		 * The language model that runs as a program on this computer. `start`
		 * takes a model's network address and answers with where to send
		 * OpenAI-style requests and the key for them, or with why it could not.
		 */
		llm: {
			start: (modelUrl: string) => ipcRenderer.invoke("desktop:llm-start", modelUrl),
			stop: () => ipcRenderer.invoke("desktop:llm-stop"),
		},
		/**
		 * Captions by a program on this computer. `endpoint` answers with where
		 * to POST a media file and the key for it, or with why it cannot.
		 */
		stt: {
			endpoint: () => ipcRenderer.invoke("desktop:stt-endpoint"),
		},
		/**
		 * Conversions by FFmpeg on this computer. `endpoint` answers with where
		 * to POST a file (`<url>/<operation>`), the key, and the operations on offer.
		 */
		media: {
			endpoint: () => ipcRenderer.invoke("desktop:media-endpoint"),
		},
		/**
		 * Local AI: AI images on the person's own ComfyUI (desktop/src/comfy.ts).
		 * `machine` answers with the address and key of this computer's job API
		 * and the kinds it runs now, or with why it does not.
		 */
		localAi: {
			find: () => ipcRenderer.invoke("desktop:local-ai-find"),
			status: (fresh?: boolean) => ipcRenderer.invoke("desktop:local-ai-status", fresh === true),
			connect: (origin: string) => ipcRenderer.invoke("desktop:local-ai-connect", origin),
			setOn: (on: boolean) => ipcRenderer.invoke("desktop:local-ai-set-on", on),
			setFolder: (folder: string) => ipcRenderer.invoke("desktop:local-ai-set-folder", folder),
			setSmallMac: (choice: "5b" | "cloud") => ipcRenderer.invoke("desktop:local-ai-small-mac", choice),
			disconnect: () => ipcRenderer.invoke("desktop:local-ai-disconnect"),
			download: (featureId: string) => ipcRenderer.invoke("desktop:local-ai-download", featureId),
			machine: () => ipcRenderer.invoke("desktop:local-ai-machine"),
			setup: (folder?: string | null) => ipcRenderer.invoke("desktop:local-ai-setup", folder ?? null),
			chooseFolder: () => ipcRenderer.invoke("desktop:local-ai-choose-folder"),
			remove: () => ipcRenderer.invoke("desktop:local-ai-remove"),
			copyWorkflows: () => ipcRenderer.invoke("desktop:local-ai-copy-workflows"),
			nodesState: () => ipcRenderer.invoke("desktop:local-ai-nodes-state"),
			installNodes: () => ipcRenderer.invoke("desktop:local-ai-nodes-install"),
			accountState: () => ipcRenderer.invoke("desktop:local-ai-account-state"),
			accountLink: (link: unknown) => ipcRenderer.invoke("desktop:local-ai-account-link", link),
			accountBusy: () => ipcRenderer.invoke("desktop:local-ai-account-busy"),
			accountForget: () => ipcRenderer.invoke("desktop:local-ai-account-forget"),
		},
		/**
		 * Streaming a playlist saved on this computer: the app opens the player
		 * page in its own window, records it and sends it to an RTMP address
		 * (desktop/src/live.ts). `chunk` and `captureState` are for the player
		 * window; the main process ignores them from anywhere else.
		 */
		live: {
			capabilities: () => ipcRenderer.invoke("desktop:live-capabilities"),
			openPlayer: (playlistId: string, size?: { width: number; height: number }) =>
				ipcRenderer.invoke("desktop:live-open-player", playlistId, size),
			start: (opts: {
				playlistId: string;
				url: string;
				key: string;
				targets?: { url: string; key: string }[];
				width: number;
				height: number;
			}) =>
				ipcRenderer.invoke("desktop:live-start", opts),
			stop: (playlistId?: string) => ipcRenderer.invoke("desktop:live-stop", playlistId),
			status: (playlistId?: string) => ipcRenderer.invoke("desktop:live-status", playlistId),
			chunk: (data: ArrayBuffer) => ipcRenderer.send("desktop:live-chunk", data),
			captureState: (state: string, detail?: string) => ipcRenderer.send("desktop:live-capture-state", state, detail),
		},
		/**
		 * A public feed or page, requested by the app instead of the page, so a
		 * site that sends no CORS headers can still be read. The main process
		 * refuses private and local addresses.
		 */
		web: {
			fetch: (url: string, opts?: { etag?: string | null; lastModified?: string | null; maxBytes?: number }) =>
				ipcRenderer.invoke("desktop:fetch-public", url, opts),
			saveMedia: (url: string, opts?: { name?: string | null; folder?: string | null }) =>
				ipcRenderer.invoke("desktop:save-web-media", url, opts),
			fetchFile: (url: string, opts: { maxBytes: number }) => ipcRenderer.invoke("desktop:fetch-public-file", url, opts),
		},
		/**
		 * AI apps driving this editor (desktop/src/agent.ts): the app serves MCP
		 * on this computer and hands each call to the page. `attach` says this
		 * page takes the calls; `send` and `onMessage` carry them.
		 */
		agent: {
			status: () => ipcRenderer.invoke("desktop:agent-status"),
			enable: (on: boolean) => ipcRenderer.invoke("desktop:agent-enable", on),
			tunnel: (on: boolean) => ipcRenderer.invoke("desktop:agent-tunnel", on),
			newAddress: () => ipcRenderer.invoke("desktop:agent-new-address"),
			attach: () => ipcRenderer.send("desktop:agent-attach"),
			send: (message: unknown) => ipcRenderer.send("desktop:agent-from-page", message),
			onMessage: (listener: (message: unknown) => void) => {
				const fn = (_event: unknown, message: unknown) => listener(message);
				ipcRenderer.on("desktop:agent-to-page", fn);
				return () => ipcRenderer.removeListener("desktop:agent-to-page", fn);
			},
			onStatus: (listener: (status: unknown) => void) => {
				const fn = (_event: unknown, status: unknown) => listener(status);
				ipcRenderer.on("desktop:agent-status", fn);
				return () => ipcRenderer.removeListener("desktop:agent-status", fn);
			},
		},
		/**
		 * This app taking jobs from the person's linked browsers
		 * (desktop/src/node-host.ts): the switch, the tunnel for other devices,
		 * one-time links, the linked browsers, and the tunnel's address for a
		 * signed-in editor to save to the account.
		 */
		node: {
			status: () => ipcRenderer.invoke("desktop:node-status"),
			enable: (on: boolean) => ipcRenderer.invoke("desktop:node-enable", on),
			tunnel: (on: boolean) => ipcRenderer.invoke("desktop:node-tunnel", on),
			invites: () => ipcRenderer.invoke("desktop:node-invites"),
			forget: (nodeId: string) => ipcRenderer.invoke("desktop:node-forget", nodeId),
			address: () => ipcRenderer.invoke("desktop:node-address"),
			onStatus: (listener: (status: unknown) => void) => {
				const fn = (_event: unknown, status: unknown) => listener(status);
				ipcRenderer.on("desktop:node-status", fn);
				return () => ipcRenderer.removeListener("desktop:node-status", fn);
			},
			onAddress: (listener: (address: unknown) => void) => {
				const fn = (_event: unknown, address: unknown) => listener(address);
				ipcRenderer.on("desktop:node-address", fn);
				return () => ipcRenderer.removeListener("desktop:node-address", fn);
			},
		},
		/**
		 * Plugins the user added (desktop/src/plugins.ts). On the bundled copy,
		 * and on the live site when it asks for this app or an older one
		 * (`pluginsLive`); the main process answers no one else. `add` and
		 * `addFolder` take no path: the app opens its own file dialog.
		 */
		...(here === BUNDLED || (info.pluginsLive === true && here === info.site.current)
			? {
					plugins: {
						list: () => ipcRenderer.invoke("desktop:plugins-list"),
						add: () => ipcRenderer.invoke("desktop:plugins-add"),
						addFolder: () => ipcRenderer.invoke("desktop:plugins-add-folder"),
						// A plugin file dropped on the window: the path is read here, off the File itself, and the page never names one.
						addDropped: (file: File) => {
							let filePath = "";
							try {
								filePath = webUtils.getPathForFile(file);
							} catch {
								/* not a file from the disk */
							}
							return ipcRenderer.invoke("desktop:plugins-add-file", filePath);
						},
						// What became of plugin files opened from outside the app (a double-click, `open`), once each.
						takeOpened: () => ipcRenderer.invoke("desktop:plugins-opened-take"),
						// Action Editor's plugin directory. The page names an entry; the app takes its address and hash from the directory itself.
						directory: () => ipcRenderer.invoke("desktop:plugins-directory"),
						installFromDirectory: (id: string) => ipcRenderer.invoke("desktop:plugins-install-from-directory", id),
						onOpened: (listener: () => void) => {
							const fn = () => listener();
							ipcRenderer.on("desktop:plugins-opened", fn);
							return () => ipcRenderer.removeListener("desktop:plugins-opened", fn);
						},
						enable: (id: string, on?: boolean) => ipcRenderer.invoke("desktop:plugins-enable", id, on !== false),
						revoke: (id: string, permission: string) => ipcRenderer.invoke("desktop:plugins-revoke", id, permission),
						remove: (id: string) => ipcRenderer.invoke("desktop:plugins-remove", id),
						reload: (id: string) => ipcRenderer.invoke("desktop:plugins-reload", id),
						endProcess: (id: string) => ipcRenderer.invoke("desktop:plugins-end-process", id),
						frameUrl: (id: string) => ipcRenderer.invoke("desktop:plugins-frame-url", id),
						storageGet: (id: string, key: string) => ipcRenderer.invoke("desktop:plugins-storage-get", id, key),
						storageSet: (id: string, key: string, value: unknown) => ipcRenderer.invoke("desktop:plugins-storage-set", id, key, value),
						storageDelete: (id: string, key: string) => ipcRenderer.invoke("desktop:plugins-storage-delete", id, key),
						openFolder: (id?: string) => ipcRenderer.invoke("desktop:plugins-open-folder", id ?? ""),
						icon: (id: string) => ipcRenderer.invoke("desktop:plugins-icon", id),
						// A tool server: an address and no code. The app is the client; the page only names the tool.
						addServer: (input: unknown) => ipcRenderer.invoke("desktop:plugins-add-server", input),
						serverCall: (id: string, tool: string, args: unknown) => ipcRenderer.invoke("desktop:plugins-server-call", id, tool, args),
						// A request the app makes for a plugin. What the plugin may reach is decided by the app, from its own list.
						fetch: (id: string, request: unknown) => ipcRenderer.invoke("desktop:plugins-fetch", id, request),
						download: (id: string, request: unknown) => ipcRenderer.invoke("desktop:plugins-download", id, request),
						fileOpen: (id: string, file: { size: number }) => ipcRenderer.invoke("desktop:plugins-file-open", id, file),
						fileWrite: (id: string, token: string, chunk: ArrayBuffer) => ipcRenderer.invoke("desktop:plugins-file-write", id, token, chunk),
						fileRead: (id: string, token: string, offset: number, length: number) => ipcRenderer.invoke("desktop:plugins-file-read", id, token, offset, length),
						fileClose: (id: string, token: string) => ipcRenderer.invoke("desktop:plugins-file-close", id, token),
						// A plugin's keys. Nothing here reads one back.
						secretHas: (id: string, name: string) => ipcRenderer.invoke("desktop:plugins-secret-has", id, name),
						secretAsk: (id: string, name: string) => ipcRenderer.invoke("desktop:plugins-secret-ask", id, name),
						secretDelete: (id: string, name: string) => ipcRenderer.invoke("desktop:plugins-secret-delete", id, name),
						// The list changed (added, switched, reloaded, removed, checked at start): look again.
						onChanged: (listener: () => void) => {
							const fn = () => listener();
							ipcRenderer.on("desktop:plugins-changed", fn);
							return () => ipcRenderer.removeListener("desktop:plugins-changed", fn);
						},
					},
				}
			: {}),
		/**
		 * Projects as files on this computer (Documents/Action Editor), shared by
		 * the bundled editor and the live site. Media bytes go over the URLs
		 * these calls hand out, not through here.
		 */
		library: {
			info: () => ipcRenderer.invoke("desktop:library-info"),
			list: () => ipcRenderer.invoke("desktop:library-list"),
			read: (id: string) => ipcRenderer.invoke("desktop:library-read", id),
			write: (row: unknown) => ipcRenderer.invoke("desktop:library-write", row),
			rename: (id: string, name: string) => ipcRenderer.invoke("desktop:library-rename", id, name),
			remove: (id: string) => ipcRenderer.invoke("desktop:library-remove", id),
			clone: (id: string, newId: string, name?: string) => ipcRenderer.invoke("desktop:library-clone", id, newId, name),
			versions: (id: string) => ipcRenderer.invoke("desktop:library-versions", id),
			restoreVersion: (id: string, name: string) => ipcRenderer.invoke("desktop:library-restore-version", id, name),
			media: (projectId: string, mediaId: string) => ipcRenderer.invoke("desktop:library-media", projectId, mediaId),
			mediaUploadUrl: (projectId: string, mediaId: string) => ipcRenderer.invoke("desktop:library-media-upload-url", projectId, mediaId),
			removeMedia: (projectId: string, mediaId: string) => ipcRenderer.invoke("desktop:library-remove-media", projectId, mediaId),
			/**
			 * Use a file where it is. The path is read here from the File the
			 * user dropped or picked; a page cannot name a path of its own.
			 */
			linkFile: (file: File) => {
				let filePath = "";
				try {
					filePath = webUtils.getPathForFile(file);
				} catch {
					/* not a file from this computer */
				}
				return filePath ? ipcRenderer.invoke("desktop:library-link", filePath) : Promise.resolve(null);
			},
			linked: (id: string) => ipcRenderer.invoke("desktop:library-linked", id),
			relink: (id: string) => ipcRenderer.invoke("desktop:library-relink", id),
			// To review: videos made on this computer, as files in "To review/".
			listPosts: () => ipcRenderer.invoke("desktop:library-posts-list"),
			writePost: (post: unknown) => ipcRenderer.invoke("desktop:library-post-write", post),
			postVideoUploadUrl: (id: string) => ipcRenderer.invoke("desktop:library-post-video-upload-url", id),
			removePost: (id: string) => ipcRenderer.invoke("desktop:library-post-remove", id),
		},
	});
}

/**
 * WebRTC is a way out of a plugin's frame that neither its content policy nor
 * the main process's request lock sees, so a plugin's frame does not have it: the constructors
 * are removed from the page's own world here, before any of its scripts run.
 *
 * Only a plugin's frame: one served from `ae-plugin:`, and a document such a
 * frame makes for itself (`about:blank`, which would otherwise hand it a
 * fresh, whole `window`). An embed on the live site keeps WebRTC.
 */
const PLUGIN_PROTOCOL = "ae-plugin:";
const WEBRTC_NAMES = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"];

function insidePluginFrame(): boolean {
	let protocol = "";
	try {
		protocol = window.location.protocol;
	} catch {
		return false;
	}
	if (protocol === PLUGIN_PROTOCOL) return true;
	// A web page in a frame is never a plugin's: the main process lets a plugin frame load its own files only.
	if (protocol !== "about:" && protocol !== "blob:" && protocol !== "data:") return false;
	try {
		for (let w: Window = window; w !== w.parent; ) {
			w = w.parent;
			if (w.location.protocol === PLUGIN_PROTOCOL) return true;
		}
		// Every frame above could be read, and none is a plugin's.
		return false;
	} catch {
		// A frame above belongs to another origin. The main process knows whose frame this is.
		try {
			return ipcRenderer.sendSync("desktop:plugins-in-frame") !== false;
		} catch {
			return true;
		}
	}
}

if (window.top !== window.self && insidePluginFrame()) {
	const strip = (names: string[]) => {
		for (const name of names) {
			try {
				Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
			} catch {
				/* not there */
			}
		}
	};
	try {
		contextBridge.executeInMainWorld({ func: strip, args: [WEBRTC_NAMES] });
	} catch {
		void webFrame.executeJavaScript(`(${strip.toString()})(${JSON.stringify(WEBRTC_NAMES)})`);
	}
}
