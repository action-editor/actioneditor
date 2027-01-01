/**
 * The object the desktop app puts on a page (`window.actionEditorDesktop`,
 * desktop/src/preload.ts), typed for the editor's own code. It exists on the
 * app's bundled copy and on the live site when that is shown inside the app;
 * in a browser it is absent and `desktopBridge()` answers null.
 */
import type { Checklist } from "./comfy/checklist";
import type { HardwareFacts, HardwarePlan } from "./hardware-tier";
import type { PluginContributes } from "./plugin-manifest";

export type DesktopSiteChoice =
	| { ok: true }
	| { ok: false; error: "address" | "unreachable" | "not-action-editor" | "cancelled" | "same" };

export type DesktopLlmStart = { ok: true; baseUrl: string; key: string } | { ok: false; error: string };

export interface DesktopWebFetch {
	ok: boolean;
	status?: number;
	body?: string;
	etag?: string | null;
	lastModified?: string | null;
	contentType?: string | null;
	notModified?: boolean;
	error?: string;
}

export type DesktopSttEndpoint = { ok: true; url: string; key: string; model: string } | { ok: false; error: string };

/**
 * A conversion FFmpeg does on this computer; the names are the last part of
 * the address (lib/desktop/node/media-operations.ts). "join" takes several
 * requests: `join/<id>/add` per piece, then `join/<id>/finish`.
 */
export type DesktopMediaOperation =
	| "mp4"
	| "m4a"
	| "audio-m4a"
	| "compatible-mp4"
	| "proxy-low"
	| "proxy-medium"
	| "proxy-high"
	| "frame-jpg"
	| "frame-png"
	| "join"
	/** An export's frames encoded by this computer's H.264 encoder: a session, `encode/<id>/…`. */
	| "encode";
export type DesktopMediaEndpoint =
	| { ok: true; url: string; key: string; operations: DesktopMediaOperation[] }
	| { ok: false; error: string };

export interface DesktopProjectRow {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
	savedToAccountId?: string | null;
}
export interface DesktopProjectSummary {
	id: string;
	name: string;
	updatedAt: number;
	savedToAccountId?: string | null;
}
/** A file used where it is. Where it is on the disk stays with the app; a page gets its name and a URL. */
export interface DesktopLinkedFile {
	id: string;
	name: string;
	size: number;
	modifiedAt: number;
	missing: boolean;
	/** Where the file's bytes are read from (Range supported), good for this launch of the app. */
	url: string;
}
export interface DesktopMediaFile {
	url: string;
	size: number;
	name: string;
	type: string;
	metadata: Record<string, unknown> | null;
}

/** Projects as files on this computer. Every call answers null, false or [] when it could not be done. */
export interface DesktopLibrary {
	info(): Promise<{ root: string } | null>;
	list(): Promise<DesktopProjectSummary[]>;
	read(id: string): Promise<DesktopProjectRow | null>;
	write(row: { id: string; name: string; edit: Record<string, unknown>; savedToAccountId?: string | null }): Promise<DesktopProjectRow | null>;
	rename(id: string, name: string): Promise<DesktopProjectRow | null>;
	remove(id: string): Promise<boolean>;
	clone(id: string, newId: string, name?: string): Promise<DesktopProjectRow | null>;
	versions(id: string): Promise<Array<{ name: string; savedAt: number }>>;
	restoreVersion(id: string, name: string): Promise<DesktopProjectRow | null>;
	media(projectId: string, mediaId: string): Promise<DesktopMediaFile | null>;
	/** Where to PUT a media file's bytes (`?name=` and `?metadata=` may be added). */
	mediaUploadUrl(projectId: string, mediaId: string): Promise<string | null>;
	removeMedia(projectId: string, mediaId: string): Promise<boolean>;
	/** Use a file the user dropped or picked where it is, without copying it. */
	linkFile(file: File): Promise<DesktopLinkedFile | null>;
	linked(id: string): Promise<DesktopLinkedFile | null>;
	/** Ask the user where a moved file is now. */
	relink(id: string): Promise<DesktopLinkedFile | null>;
	/** To review on this computer (`To review/` in the library). Absent on an app from before it. */
	listPosts?(): Promise<DesktopPost[]>;
	writePost?(post: Omit<DesktopPost, "videoUrl" | "file" | "updatedAt">): Promise<DesktopPost | null>;
	/** Where to PUT the post's MP4. */
	postVideoUploadUrl?(id: string): Promise<string | null>;
	removePost?(id: string): Promise<boolean>;
}

/** A video in the library's `To review/` folder (lib/desktop/node/library.ts DiskPost), with where to read it. */
export interface DesktopPost {
	id: string;
	pipelineId: string;
	title: string;
	description: string;
	hashtags: string[];
	groupId?: string;
	templateId?: string;
	ratioId?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	/** Where the video has no footage (`FootageGap`, lib/clip/timing.ts). An older app does not keep it. */
	footageGaps?: { fromSec: number; toSec: number }[];
	status: "review" | "approved" | "rejected";
	createdAt: number;
	updatedAt: number;
	file?: string;
	sentToQueueId?: string | null;
	videoUrl: string | null;
}

/** Whether this build of the app can send a stream out, and what it lacks if not. */
export type DesktopLiveCapabilities =
	| {
			ok: true;
			encoder: string;
			rtmps: boolean;
			/** How many playlists this computer is let send at once. Absent on an app that sends one. */
			maxStreams?: number;
			/** How many addresses one playlist can go to. Absent on an app that sends to one. */
			maxTargets?: number;
	  }
	| { ok: false; error: string };

export interface DesktopLiveStatus {
	state: "idle" | "starting" | "live" | "failed";
	playlistId: string | null;
	startedAt: number | null;
	/** Why it stopped, in words for the person. */
	error: string | null;
	/** The servers it is sent to, without the stream keys. */
	target: string | null;
	/** Each address by itself: one can stop while the rest carry on. Absent on an app that sends to one. */
	targets?: { target: string; state: "starting" | "live" | "failed"; error: string | null }[];
	/** The computer or the connection is not keeping up with this stream. */
	behind?: boolean;
	/** Other playlists streaming from this app right now. */
	others?: number;
}

/**
 * Streaming a playlist saved on this computer (desktop/src/live.ts). The app
 * opens the player page in a window of its own, records that window and
 * sends the recording to RTMP addresses with FFmpeg. Several playlists can be
 * sent at once, each from its own window.
 *
 * An app from before that sends one playlist to one address: it ignores
 * `targets` and the playlist named to `stop` and `status`, and its
 * capabilities have no `maxStreams` or `maxTargets`.
 */
export interface DesktopLive {
	capabilities(): Promise<DesktopLiveCapabilities>;
	/** Open (or bring forward) the player window for a playlist. */
	openPlayer(playlistId: string, size?: { width: number; height: number }): Promise<boolean>;
	/**
	 * Start sending. `width` and `height` are the picture sent, the playlist's
	 * canvas. `targets` is every address; `url` and `key` repeat the first.
	 */
	start(opts: {
		playlistId: string;
		url: string;
		key: string;
		targets?: { url: string; key: string }[];
		width: number;
		height: number;
	}): Promise<{ ok: true } | { ok: false; error: string }>;
	/** End one playlist's stream; with no playlist named, every stream. */
	stop(playlistId?: string): Promise<boolean>;
	/** One playlist's stream. */
	status(playlistId?: string): Promise<DesktopLiveStatus>;
	/** The player window only: a piece of the recording, in order. */
	chunk?(data: ArrayBuffer): void;
	/** The player window only: the recording started, ended or could not be made. */
	captureState?(state: "recording" | "stopped" | "failed", detail?: string): void;
}

/** What the app says of AI apps driving this editor (desktop/src/agent.ts). */
export interface DesktopAgentStatus {
	enabled: boolean;
	/** The address for an AI app on this computer. */
	url: string | null;
	attached: boolean;
	tunnel: { state: "off" } | { state: "starting" } | { state: "on"; url: string } | { state: "error"; error: string };
	/** The address for an AI on the web, while sharing is on. */
	publicUrl: string | null;
}

export interface DesktopAgent {
	status(): Promise<DesktopAgentStatus | null>;
	enable(on: boolean): Promise<DesktopAgentStatus | null>;
	/** Start or stop the public address (a Cloudflare quick tunnel). */
	tunnel(on: boolean): Promise<DesktopAgentStatus | null>;
	/** A new secret: addresses given out before stop working. */
	newAddress(): Promise<DesktopAgentStatus | null>;
	/** This page takes the calls. */
	attach(): void;
	send(message: unknown): void;
	onMessage(listener: (message: unknown) => void): () => void;
	onStatus(listener: (status: unknown) => void): () => void;
}

/** A place the AWS editor machine saves to (its own connections: HighLevel, S3, an Action Editor account). */
export interface MachineDestination {
	provider: string;
	label: string;
}

/** The AWS editor machine only (workers/aws/editor/bridge.ts): save a file to a service the machine's owner connected. */
export interface MachineSaveTo {
	destinations(): Promise<MachineDestination[]>;
	upload(provider: string, blob: Blob, name: string): Promise<{ ok: true; url: string } | { ok: false; error: string }>;
	/**
	 * Put a video into the review queue of the Action Editor account this
	 * machine is signed in to, with its copy. Absent on a machine from before it.
	 */
	sendToReview?(
		blob: Blob,
		name: string,
		copy: { title: string; description: string; hashtags: string[]; durationSec?: number; ratioId?: string; pipelineId?: string; footageGaps?: { fromSec: number; toSec: number }[] },
	): Promise<{ ok: true; queueItemId: string; pipelineId: string; pipelineName: string; reviewUrl: string } | { ok: false; error: string }>;
	/** The machine's settings page, where connections are made. */
	settingsUrl: string;
}

/** One plugin as the app's list has it (desktop/src/plugins.ts). */
export interface DesktopPluginInfo {
	id: string;
	/** The stand-in for the id inside the names of its AI tools (`plugin_<shortId>_<tool>`). */
	shortId: string;
	name: string;
	version: string;
	author: string;
	description?: string;
	/** Added from an `.aeplugin` file, a developer's folder used where it is, or a tool server added by its address. */
	source: "package" | "folder" | "tool-server";
	enabled: boolean;
	/** What its manifest asks for. */
	permissions: string[];
	/** What the user approved. One taken back is in `permissions` and not here. */
	grants: string[];
	/** Why the app switched it off or cannot use it; null when there is nothing to say. */
	lastError: string | null;
	/** It has a page to run in a frame. A tool server has none. */
	hasPage: boolean;
	contributes: PluginContributes;
	/** The keys it declares, and whether each has a value saved. Never the value. */
	secrets: Array<{ name: string; label: string; sendTo: string[]; set: boolean }>;
	/** For a tool server (its manifest names an MCP address): what the app's connection to it is doing, and the tools it listed. */
	server?: DesktopToolServerState;
	/**
	 * Downloaded from a link or a plugin directory (D38), not picked as a file:
	 * the address, and the site whose directory listed it (null for a plain link).
	 */
	origin?: { url: string; site: string | null };
	/**
	 * It is on Action Editor's block list (lib/desktop/plugin-blocklist.ts), or
	 * on the own list of the site whose directory it came from (`site`, that
	 * site's host): the app switched it off and will not switch it on.
	 * `reason` is the list's sentence; empty when the list gives none.
	 * `notAllowed`: no list names it, but the open site's plugin policy (D34,
	 * lib/desktop/plugin-allow.ts) does not allow it; `site` is that site.
	 */
	blocked?: { reason: string; site?: string; notAllowed?: boolean };
	/**
	 * A plugin kept by a browser page (lib/desktop/browser-plugins.ts): what
	 * its page can still reach. Browsers do not yet block WebRTC for a page;
	 * "webrtc-removed" when the site's owner chose to take it out of plugin
	 * pages (`pluginBrowserWebRtc`), "webrtc-open" otherwise. Absent in the
	 * desktop app, which keeps a plugin off the network itself.
	 */
	browserNetwork?: "webrtc-open" | "webrtc-removed";
}

/**
 * What became of an `.aeplugin` file opened from outside the app (a
 * double-click, `open`): added switched off, or why not. `file` is the
 * file's name, never its path.
 */
export type DesktopPluginOpened = { ok: true; id: string; name: string; file: string } | { ok: false; error: string; file: string };

/** One tool as a tool server listed it, cut to size by the app. Its text is the server's word. */
export interface DesktopToolServerTool {
	name: string;
	description: string;
	/** Null when the schema was too large to pass on. */
	inputSchema: unknown;
}

/**
 * The app's connection to a tool server (desktop/src/tool-servers.ts).
 * `off`: the entry is switched off. `needs-key`: it declares a key and none
 * is entered. `connecting`: its tools are being listed. `ready`: they are
 * listed. `failed`: it could not be asked; `error` says why in a sentence.
 */
export interface DesktopToolServerState {
	state: "off" | "needs-key" | "connecting" | "ready" | "failed";
	/** Why it failed, or what the last call ran into; null when there is nothing to say. */
	error: string | null;
	tools: DesktopToolServerTool[];
	/** How many tools the server listed in all; `tools` holds the first of them. */
	total: number;
	/** What the server calls itself. Its word, not checked. */
	serverName: string | null;
	/** Goes up each time the tools are listed again. */
	rev: number;
}

/** A tool server's answer to one call (lib/desktop/tool-server-tools.ts, `ToolServerCallResult`), or why it could not be asked. */
export type DesktopToolServerCall =
	| { ok: true; result: { isError: boolean; text: string; structured?: unknown; links: { uri: string; name?: string }[]; truncated: boolean; omitted: string[] } }
	| { ok: false; error: string };

/** `canceled`: the person closed the file dialog or said no to the prompt; not a fault to report. */
export type DesktopPluginResult = { ok: true; plugin: DesktopPluginInfo } | { ok: false; error: string; canceled?: boolean };

/**
 * Action Editor's plugin directory as the Plugins tab shows it (stage P1):
 * what each plugin is and asks for, and the version installed here. The page
 * names an entry by its id to install it; the app reads the directory again
 * and takes the address and the hash from there. `error` "directory" means the
 * directory could not be read; any other is a sentence.
 */
export type DesktopPluginDirectory =
	| {
			ok: true;
			site: { name: string; origin: string };
			plugins: Array<{
				id: string;
				name: string;
				author: string;
				description: string;
				version: string;
				permissions: string[];
				sizeBytes: number;
				installedVersion: string | null;
			}>;
	  }
	| { ok: false; error: string };

/**
 * Where a plugin's frame is loaded from: `<base><main>`. The base
 * (`ae-plugin://<id>/<token>/`) is good until the app closes or the plugin is
 * reloaded or switched off.
 */
export type DesktopPluginFrameUrl = { ok: true; base: string; main: string } | { ok: false; error: string };

export type DesktopPluginStorageGet = { ok: true; value: unknown } | { ok: false; error: string };
export type DesktopPluginDone = { ok: true } | { ok: false; error: string };

export type DesktopPluginSecretHas = { ok: true; set: boolean } | { ok: false; error: string };
/** `canceled`: the person closed the window without saving. */
export type DesktopPluginSecretAsk = { ok: true } | { ok: false; error: string; canceled?: boolean };

/** Why a request the app made for a plugin has no answer. `refused`: the user has not approved it. */
export interface DesktopPluginFetchFailure {
	ok: false;
	code: "refused" | "failed" | "timeout" | "too_large";
	error: string;
}

/** What a plugin's request is, as the editor hands it to the app (lib/desktop/plugin-fetch.ts, `pluginFetchRequest`). */
export interface DesktopPluginFetchRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	/** Text, bytes, or a file handed over first with `fileOpen` and `fileWrite`. */
	body?: null | { kind: "text"; text: string } | { kind: "bytes"; bytes: ArrayBuffer | Uint8Array } | { kind: "file"; file: string };
}

export type DesktopPluginFetchAnswer =
	| { ok: true; status: number; statusText: string; url: string; redirected: boolean; headers: Record<string, string>; body: Uint8Array }
	| DesktopPluginFetchFailure;

/** `plugins`: who needs a new frame after their process was ended. */
export interface DesktopPluginEnded {
	ended: boolean;
	plugins: string[];
	why?: string;
}

/**
 * Plugins the user added to the app (desktop/src/plugins.ts).
 * Only on the editor bundled into the app:
 * absent on the live site shown in the app's window, and there the app
 * answers none of these.
 */
export interface DesktopPlugins {
	list(): Promise<DesktopPluginInfo[]>;
	/** The app opens its own file dialog for an `.aeplugin`. The plugin is added switched off. */
	add(): Promise<DesktopPluginResult>;
	/** A developer's folder, used where it is. The app opens its own folder dialog. */
	addFolder(): Promise<DesktopPluginResult>;
	/** Action Editor's plugin directory, read by the app. Absent on an app from before directories. */
	directory?(): Promise<DesktopPluginDirectory>;
	/** Download one directory entry, check its hash and add it switched off. */
	installFromDirectory?(id: string): Promise<DesktopPluginResult>;
	/** Switching on shows the app's own permission prompt; switching off (`on: false`) asks nothing. */
	enable(id: string, on?: boolean): Promise<DesktopPluginResult>;
	/** Take one approved permission back. The plugin stays on. */
	revoke(id: string, permission: string): Promise<DesktopPluginResult>;
	/** Deletes its files (not a developer's folder), its saved data and its keys. */
	remove(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
	/** Read its files again and change its address: make its frame again from `frameUrl`. */
	reload(id: string): Promise<DesktopPluginResult>;
	/** End the process of a frame that stopped answering, then make the frames of `plugins` again. */
	endProcess(id: string): Promise<DesktopPluginEnded>;
	frameUrl(id: string): Promise<DesktopPluginFrameUrl>;
	/**
	 * A plugin's own saved data (5 MB in all, kept by the app in its data
	 * folder). The broker asks on the plugin's behalf; the app answers only for
	 * a plugin that is installed and switched on. A name never saved reads null.
	 */
	storageGet(id: string, key: string): Promise<DesktopPluginStorageGet>;
	/** `value` is anything JSON can hold. */
	storageSet(id: string, key: string, value: unknown): Promise<DesktopPluginDone>;
	storageDelete(id: string, key: string): Promise<DesktopPluginDone>;
	/** Show the plugins folder, or one plugin's folder, in Finder or Explorer. */
	openFolder(id?: string): Promise<DesktopPluginDone>;
	/**
	 * Add a tool server by its address (lib/desktop/tool-server-entry.ts): no
	 * file, no code. It is added switched off, like a plugin. `needsKey`
	 * declares a bearer key, which is typed into the app's own window once the
	 * entry is on (`secretAsk`), never into this page. Absent on an app from
	 * before tool servers.
	 */
	addServer?(input: { address: string; name?: string; needsKey?: boolean }): Promise<DesktopPluginResult>;
	/**
	 * Call one tool of a tool server that is on and connected. The app makes
	 * the request under its own network rules; it never hangs past a minute.
	 */
	serverCall?(id: string, tool: string, args: Record<string, unknown>): Promise<DesktopToolServerCall>;
	/**
	 * A request the app makes for a plugin (`fetch`), with no cookies, to an
	 * address its manifest names and the user approved; the app checks that
	 * from its own list, for the first address and every redirect. Absent,
	 * like the calls below, on an app from before them.
	 */
	fetch?(id: string, request: DesktopPluginFetchRequest): Promise<DesktopPluginFetchAnswer>;
	/** `media.add({ url })`: the app fetches the file and holds it; read it with `fileRead`, then `fileClose`. */
	download?(id: string, request: { url: string; headers?: Record<string, string> }): Promise<{ ok: true; file: string; size: number; type: string } | DesktopPluginFetchFailure>;
	/** Hand a large body over before `fetch`: say its size, write it in order in pieces, then name it as the body. It is sent once and deleted. */
	fileOpen?(id: string, file: { size: number }): Promise<{ ok: true; file: string } | DesktopPluginFetchFailure>;
	fileWrite?(id: string, file: string, chunk: ArrayBuffer): Promise<{ ok: true } | DesktopPluginFetchFailure>;
	fileRead?(id: string, file: string, offset: number, length: number): Promise<{ ok: true; bytes: Uint8Array } | DesktopPluginFetchFailure>;
	fileClose?(id: string, file: string): Promise<{ ok: true } | DesktopPluginFetchFailure>;
	/** Whether a key the plugin declared is saved. There is no call that reads one. */
	secretHas?(id: string, name: string): Promise<DesktopPluginSecretHas>;
	/** The app opens its own window for the key and stores what is typed. Answers when the window closes. */
	secretAsk?(id: string, name: string): Promise<DesktopPluginSecretAsk>;
	secretDelete?(id: string, name: string): Promise<DesktopPluginDone>;
	/** The manifest's icon as a `data:` address (256 KB at most), or null. The page cannot load a plugin's address itself. */
	icon(id: string): Promise<string | null>;
	/**
	 * The list changed: a plugin was added, switched on or off, reloaded or
	 * removed, a permission was taken back, or the start check finished. Read
	 * `list()` again. Returns the function that stops listening.
	 */
	onChanged(listener: () => void): () => void;
	/**
	 * A plugin file dropped on the window. The page hands over the dropped
	 * `File` itself; the app reads its path, checks it and adds the plugin
	 * switched off, as `add` does. Absent, like the two below, on an app from
	 * before them.
	 */
	addDropped?(file: File): Promise<DesktopPluginResult>;
	/** Plugin files opened from outside the app since the last call, each reported once. */
	takeOpened?(): Promise<DesktopPluginOpened[]>;
	/** A plugin file was opened from outside the app: call `takeOpened`. Returns the function that stops listening. */
	onOpened?(listener: () => void): () => void;
}

export type DesktopLocalAiFail = { ok: false; error: string };

/** The connected ComfyUI and its checklist (lib/desktop/comfy/checklist.ts). */
export interface DesktopLocalAiStatus {
	origin: string | null;
	on: boolean;
	up: boolean;
	error: string | null;
	version: string | null;
	checklist: Checklist | null;
	onNetwork: boolean;
	modelPathsFile: string | null;
	downloads: Record<string, { feature: string; file: string; done: number; total: number; error: string | null; finished: boolean }>;
	/** A ComfyUI the app set up and runs ("Set up ComfyUI for me"); null for one the person connected. Absent on an older app. */
	managed?: DesktopLocalAiManaged | null;
	/** Where Set up installs unless the person picks a folder. Absent on an older app. */
	defaultFolder?: string;
	/** The small-Mac choice (wan-5b.ts); the checklist's wanModel says what it led to. Absent on an older app. */
	smallMac?: "5b" | "cloud";
}

export interface DesktopLocalAiManaged {
	folder: string;
	installing: boolean;
	step: "uv" | "python" | "comfyui" | "torch" | "packages" | "start" | null;
	/** 0–1 within a download step. */
	fraction: number | null;
	error: string | null;
	torch: "cuda" | "rocm" | "mps" | "cpu" | null;
	origin: string | null;
	starting: boolean;
}

export interface DesktopLocalAiNodes {
	installing: boolean;
	step: "ours" | "wan-wrapper" | "video-helper" | "packages" | "restart" | null;
	error: string | null;
	done: boolean;
	/** A connected ComfyUI: run this with its Python, then restart it. */
	pipCommand: string | null;
	/** Third-party pack folders already there, not ours: kept. */
	kept: string[];
	/** ComfyUI's folder, or null when the app does not know it. */
	folder: string | null;
	/** Our pack is in its custom_nodes at this app's version. */
	installed: boolean;
}

export interface DesktopLocalAi {
	/** ComfyUIs answering on this computer's usual ports, and ComfyUI Desktop's folder when it is still there. */
	find(): Promise<{ found: { origin: string; version: string | null }[]; desktopFolder: string | null } | DesktopLocalAiFail>;
	status(fresh?: boolean): Promise<DesktopLocalAiStatus | DesktopLocalAiFail>;
	/** Connect and switch on (an address on this computer). */
	connect(origin: string): Promise<{ ok: true; status: DesktopLocalAiStatus } | DesktopLocalAiFail>;
	setOn(on: boolean): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** Their ComfyUI folder, when its command line does not say where its extra model paths file is. */
	setFolder(folder: string): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** A Mac too small for the Wan 14B: Animate image and Text to video on the 5B here, or elsewhere. Absent on an older app. */
	setSmallMac?(choice: "5b" | "cloud"): Promise<{ ok: true } | DesktopLocalAiFail>;
	disconnect(): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** Start downloading what a checklist row is missing; progress is in `status().downloads`. */
	download(featureId: string): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** The job API's address and key (the My GPU client's shape) and the kinds this computer runs now. */
	machine(): Promise<{ ok: true; url: string; key: string; kinds: string[] } | DesktopLocalAiFail>;
	/** "Set up ComfyUI for me" into `folder` (null: the app's data folder); progress is in `status().managed`. Absent on an older app. */
	setup?(folder?: string | null): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** The system's folder picker; null when cancelled. */
	chooseFolder?(): Promise<{ ok: true; folder: string | null } | DesktopLocalAiFail>;
	/** Stop and delete the ComfyUI the app set up. */
	remove?(): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** Our workflows into the connected ComfyUI's workflow list (section 7). */
	copyWorkflows?(): Promise<{ ok: true; copied: string[]; skipped: { name: string; error: string }[] } | DesktopLocalAiFail>;
	/** Install Action Editor nodes (desktop/src/comfy-pack.ts): how it stands, for the connected ComfyUI's folder. */
	nodesState?(): Promise<(DesktopLocalAiNodes & { ok: true }) | DesktopLocalAiFail>;
	/** Starts the install; progress through nodesState(). */
	installNodes?(): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** This computer as the account's own GPU machine (stage 5, desktop/src/comfy-fleet.ts). Absent on an older app. */
	accountState?(): Promise<({ ok: true } & DesktopAccountJobs) | DesktopLocalAiFail>;
	/** Keep the answer of POST /api/worker/desktop-gpu-link and go Available. */
	accountLink?(link: { instanceId: string; controlToken: string; appBaseUrl: string }): Promise<{ ok: true } | DesktopLocalAiFail>;
	/** Stop taking the account's jobs; the page turns the row off with DELETE. */
	accountBusy?(): Promise<{ ok: true; instanceId: string | null } | DesktopLocalAiFail>;
	/** Drop the link and its token. */
	accountForget?(): Promise<{ ok: true; instanceId: string | null } | DesktopLocalAiFail>;
}

export interface DesktopAccountJobs {
	linked: boolean;
	available: boolean;
	instanceId: string | null;
	readyKinds: string[];
	current: { jobId: string; tool: string; percent: number } | null;
	lastDone: { tool: string; at: number } | null;
	lastError: string | null;
}

export interface DesktopBridge {
	/** The AWS editor machine, not the desktop app. */
	server?: boolean;
	/** Absent outside the AWS editor machine. */
	saveTo?: MachineSaveTo;
	version: string;
	platform: string;
	arch: string;
	mode: "bundled" | "live";
	open(where: "bundled" | "live"): Promise<boolean>;
	/**
	 * The site the app signs in to (desktop/src/site.ts): Action Editor's own
	 * unless the person named another install. `choose` restarts the app on
	 * the new site when it switches, so it answers only when it does not.
	 * Absent on an app from before the choice.
	 */
	site?: {
		current: string;
		default: string;
		choose(address: string): Promise<DesktopSiteChoice>;
		useDefault(): Promise<DesktopSiteChoice>;
	};
	/** Absent on an app older than the native helpers. */
	hardware?: () => Promise<{ facts: HardwareFacts; plan: HardwarePlan } | null>;
	llm?: {
		/** Start the language model program on a model named by its network address. */
		start(modelUrl: string): Promise<DesktopLlmStart>;
		stop(): Promise<boolean>;
	};
	library?: DesktopLibrary;
	media?: {
		/** Where to POST a file to be converted (`<url>/<operation>`), the key, and what is on offer. */
		endpoint(): Promise<DesktopMediaEndpoint>;
	};
	stt?: {
		/** Where to POST a media file to be captioned on this computer, and the key for it. */
		endpoint(): Promise<DesktopSttEndpoint>;
	};
	/** Local AI on the person's own ComfyUI (desktop/src/comfy.ts). Absent on an app older than it. */
	localAi?: DesktopLocalAi;
	/** Absent on an app older than stream-out. */
	live?: DesktopLive;
	/** Absent on an app older than the agent endpoint. */
	agent?: DesktopAgent;
	/** Absent on an app older than plugins, and on the live site inside the app. */
	plugins?: DesktopPlugins;
	/** Absent on an app older than this call. */
	web?: {
		/**
		 * A public feed or page, requested by the app itself, so the site's CORS
		 * headers do not matter. Public http(s) addresses only, 5 MB at most, no
		 * cookies (lib/rss/public-url.ts). Used by lib/rss/tab-fetch.ts.
		 */
		fetch(url: string, opts?: { etag?: string | null; lastModified?: string | null; maxBytes?: number }): Promise<DesktopWebFetch>;
		/**
		 * Save a public audio, video or image file into the library folder
		 * ("Web media/<folder>") and answer it as a linked file, read like one
		 * the user brought in. Same guard as `fetch`; no size cap, the disk is the limit. The same
		 * address twice is one file. Absent on an app from before it.
		 */
		saveMedia?(url: string, opts?: { name?: string | null; folder?: string | null }): Promise<{ ok: true; link: DesktopLinkedFile & { type: string } } | { ok: false; error: string }>;
		/**
		 * The bytes of a public file (a document added by its address), not kept
		 * on this computer. Same guard as `fetch`, at most `maxBytes`. Absent on
		 * an app from before it.
		 */
		fetchFile?(url: string, opts: { maxBytes: number }): Promise<{ ok: true; base64: string; contentType: string | null } | { ok: false; error: string }>;
	};
}

export function desktopBridge(): DesktopBridge | null {
	if (typeof window === "undefined") return null;
	const bridge = (window as unknown as { actionEditorDesktop?: DesktopBridge }).actionEditorDesktop;
	return bridge && typeof bridge === "object" ? bridge : null;
}
