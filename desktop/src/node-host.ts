/**
 * The desktop app as a place where the person's browsers send work:
 * exports, GIFs,
 * captions, narration and translation, in the person's order next to this
 * device, their Spaces and the cloud (lib/node-link/router.ts).
 *
 * - Off until the person switches it on in the editor (Settings → My GPU →
 *   This app takes jobs). Nothing listens before that.
 * - A node-link node (lib/node-link/node.ts) at a fixed address on this
 *   computer, http://127.0.0.1:47633: a browser on the same computer links
 *   once and keeps reaching it. Every request is signed by a key this app
 *   paired with; a pairing needs a one-time code shown here.
 * - Other devices: a Cloudflare quick tunnel to the same port, when switched
 *   on. Its address changes each time it starts. A signed-in editor in this
 *   app saves the new address to the account (`onAddress`), and the person's
 *   browsers look it up when the old one stops answering, at most once an
 *   hour; a guest links again.
 * - Jobs run in a hidden editor window of their own (the bundled guest
 *   editor, its own storage), never in the person's open editor: the same
 *   EditorTab the person's Space runs, given an Electron window instead of
 *   Playwright's Chromium (workers/browser-editor-space/node-direct/editor-tab.ts).
 *   A download question there goes to the person who sent the job.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, session as electronSession } from "electron";
import { ensureCloudflared, type QuickTunnel, startQuickTunnel } from "../../lib/desktop/node/quick-tunnel";
import { pairingLink } from "../../lib/node-link/pairing";
import { LinkNode } from "../../lib/node-link/node";
import { FileBlobStore, fileGrants, fileJobQueue, fileTrustStore, loadOrCreateIdentity } from "../../lib/node-link/node/files";
import { serveRequest } from "../../lib/node-link/node/http";
import type { Peer } from "../../lib/node-link/stores";
import { type Download, EditorTab, type EditorBrowserLauncher, type PwContext2, type PwPage } from "../../workers/browser-editor-space/node-direct/editor-tab";
import { localUrlFor } from "./assets";
import { log } from "./log";

/** Next to the editor's own port (47615), the browser bridge's (47631) and the agent's (47632). */
export const NODE_PORT = 47633;

/** The tools a linked browser may run here: what the editor's router sends (services/space-render.ts, peer-work.ts, peer-captions.ts). */
export const DESKTOP_NODE_TOOLS = [
	"editor_begin",
	"editor_open",
	"project_put_local",
	"editor_add_media",
	"editor_export_video",
	"editor_render_gif",
	"editor_captions_from_audio",
	"editor_captions_io",
	"editor_add_voiceover",
	"editor_export_audio",
	"translate",
];

const PARTITION = "persist:node-jobs";

type TunnelState = { state: "off" } | { state: "starting" } | { state: "on"; url: string } | { state: "error"; error: string };

export interface NodeHostStatus {
	enabled: boolean;
	nodeId: string | null;
	/** The address on this computer, when on. */
	localUrl: string | null;
	tunnel: TunnelState;
	/** Browsers linked to this app. */
	linked: Array<{ nodeId: string; name: string; addedAt: number }>;
	/** A job is running in the hidden window. */
	busy: boolean;
}

export interface NodeInvites {
	/** For a browser on this computer. */
	local: string | null;
	/** For another device, while the tunnel is on. */
	remote: string | null;
}

interface Saved {
	enabled: boolean;
	tunnel: boolean;
}

interface Deps {
	/** The editor this app bundles (http://127.0.0.1:47615): the hidden window opens it. */
	editorOrigin: string;
	/** The site a pairing link opens on the joining device. */
	siteOrigin: () => string;
	offline: boolean;
	/** Told of each change (the settings section listens). */
	onStatus: (status: NodeHostStatus) => void;
	/** The tunnel's new address, for a signed-in editor to save to the account; null when it ends. */
	onAddress: (address: { nodeId: string; url: string | null }) => void;
}

let deps: Deps | null = null;
let saved: Saved = { enabled: false, tunnel: false };
let node: LinkNode | null = null;
let tab: EditorTab | null = null;
let server: http.Server | null = null;
let tunnel: QuickTunnel | null = null;
let tunnelState: TunnelState = { state: "off" };
let busy = 0;

function dir(): string {
	return path.join(app.getPath("userData"), "node-link");
}

function file(): string {
	return path.join(dir(), "settings.json");
}

function load(): void {
	try {
		const raw = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<Saved>;
		saved = { enabled: raw.enabled === true, tunnel: raw.tunnel === true };
	} catch {
		saved = { enabled: false, tunnel: false };
	}
}

function save(): void {
	fs.mkdirSync(dir(), { recursive: true });
	fs.writeFileSync(file(), JSON.stringify(saved, null, 2));
}

export function nodeHostStatus(): NodeHostStatus {
	const linked = node
		? node.opts.trust
				.list()
				.map((p: Peer) => ({ nodeId: p.nodeId, name: p.name, addedAt: p.addedAt }))
				.sort((a, b) => a.addedAt - b.addedAt)
		: [];
	return {
		enabled: saved.enabled,
		nodeId: node?.nodeId ?? null,
		localUrl: server ? `http://127.0.0.1:${NODE_PORT}` : null,
		tunnel: tunnelState,
		linked,
		busy: busy > 0,
	};
}

function tell(): void {
	deps?.onStatus(nodeHostStatus());
}

// ---- the hidden window, in the shape EditorTab drives (a small part of Playwright's API)

class ElectronPage implements PwPage {
	readonly win: BrowserWindow;
	constructor(
		private readonly ctx: ElectronContext,
		preload: string,
	) {
		this.win = new BrowserWindow({
			show: false,
			width: 1280,
			height: 720,
			webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required", preload },
		});
		// Nothing in this window opens other windows or leaves the editor.
		this.win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		// A confirm box would wait for a click nobody can make: the page never asks one (window.__askRemotePerson).
		this.win.webContents.on("will-prevent-unload", (e) => e.preventDefault());
	}

	async goto(url: string, opts?: unknown): Promise<unknown> {
		const timeout = (opts as { timeout?: number } | undefined)?.timeout ?? 120_000;
		await Promise.race([
			this.win.loadURL(url),
			new Promise((_, reject) => setTimeout(() => reject(new Error("The editor did not load in time.")), timeout).unref()),
		]);
		return null;
	}

	evaluate<T>(code: string): Promise<T> {
		return this.win.webContents.executeJavaScript(code, true) as Promise<T>;
	}

	getByRole(role: string, opts: { name: RegExp }): { click(o?: unknown): Promise<void> } {
		const find = `(() => {
			const re = new RegExp(${JSON.stringify(opts.name.source)}, ${JSON.stringify(opts.name.flags)});
			const sel = ${JSON.stringify(role === "button" ? 'button, [role="button"]' : `[role="${role}"]`)};
			const el = [...document.querySelectorAll(sel)].find((b) => re.test((b.textContent || "").trim()) || re.test(b.getAttribute("aria-label") || ""));
			if (!el) return false;
			el.click();
			return true;
		})()`;
		return {
			click: async (o?: unknown) => {
				const until = Date.now() + ((o as { timeout?: number } | undefined)?.timeout ?? 30_000);
				while (Date.now() < until) {
					if (this.win.isDestroyed()) throw new Error("The editor window closed.");
					if (await this.evaluate<boolean>(find).catch(() => false)) return;
					await new Promise((r) => setTimeout(r, 250));
				}
				throw new Error(`No ${role} named ${opts.name} in the editor.`);
			},
		};
	}

	// biome-ignore lint/suspicious/noExplicitAny: the events EditorTab listens to, each with its own payload.
	on(event: string, fn: (arg: any) => void): void {
		const contents = this.win.webContents;
		if (event === "download") {
			// One folder for this window's downloads, removed with the window (EditorTab takes each file
			// out once the job has it); a folder of its own for each download inside, so names never meet.
			let windowFolder: string | null = null;
			const listener = (_e: Electron.Event, item: Electron.DownloadItem, from: Electron.WebContents) => {
				if (from !== contents) return;
				windowFolder ??= fs.mkdtempSync(path.join(os.tmpdir(), "ae-node-dl-"));
				const folder = fs.mkdtempSync(path.join(windowFolder, "d-"));
				const target = path.join(folder, item.getFilename() || "download");
				item.setSavePath(target);
				const done = new Promise<string | null>((resolve) => item.once("done", (_ev, state) => resolve(state === "completed" ? target : null)));
				const d: Download = { suggestedFilename: () => item.getFilename(), path: () => done };
				fn(d);
			};
			this.ctx.session.on("will-download", listener);
			this.win.once("closed", () => {
				this.ctx.session.removeListener("will-download", listener);
				if (windowFolder) fs.rmSync(windowFolder, { recursive: true, force: true });
			});
		} else if (event === "console") {
			// biome-ignore lint/suspicious/noExplicitAny: Electron changed this event's arguments between versions.
			contents.on("console-message", (e: any, _level?: unknown, message?: unknown) => {
				const text = typeof message === "string" ? message : typeof e?.message === "string" ? e.message : "";
				fn({ text: () => text });
			});
		}
		// "dialog": the page shows none here (see above); nothing to listen to.
	}

	isClosed(): boolean {
		return this.win.isDestroyed();
	}

	async bringToFront(): Promise<void> {}

	context(): ReturnType<PwPage["context"]> {
		return {
			newCDPSession: async () => {
				throw new Error("The desktop app has no live view of its job window.");
			},
			close: () => this.ctx.close(),
		};
	}
}

class ElectronContext implements PwContext2 {
	readonly session = electronSession.fromPartition(PARTITION);
	private scripts: string[] = [];
	private open: ElectronPage[] = [];
	private routes: Array<{ match: (u: URL) => boolean; handler: (route: unknown) => Promise<void> }> = [];
	/** Requests seen once: a redirect comes back with the same id. */
	private seen = new Set<number>();

	constructor(private readonly offline: boolean) {
		// The page's routes first (EditorTab refuses our server's /api/), then, as in the person's own
		// window (main.ts configureSession), a model or font the app holds is answered from this computer.
		// As in Playwright, a route sees a request's first address only, not where it is redirected:
		// Hugging Face sends a model file on to huggingface.co/api/resolve-cache/…, which /api/ would refuse.
		const done = (details: { id: number }) => this.seen.delete(details.id);
		this.session.webRequest.onCompleted(done);
		this.session.webRequest.onErrorOccurred(done);
		this.session.webRequest.onBeforeRequest((details, cb) => {
			let u: URL | null = null;
			try {
				u = new URL(details.url);
			} catch {
				/* not a web address: let it be */
			}
			const redirected = this.seen.has(details.id);
			this.seen.add(details.id);
			const route = u && !redirected ? this.routes.find((r) => r.match(u as URL)) : undefined;
			if (route) {
				let answered = false;
				const answer = (cancel: boolean) => {
					if (answered) return;
					answered = true;
					cb({ cancel });
				};
				void route
					.handler({ request: () => ({ url: () => details.url }), abort: async () => answer(true), continue: async () => answer(false) })
					.catch(() => undefined)
					.finally(() => answer(true));
				return;
			}
			if (details.method === "GET" || details.method === "HEAD") {
				const local = localUrlFor(details.url);
				if (local) {
					cb({ redirectURL: local });
					return;
				}
			}
			const here = u && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
			cb(this.offline && u && !here && /^(https?|wss?):$/.test(u.protocol) ? { cancel: true } : {});
		});
		// The page's own requests that leave this computer for our server are refused (route() below),
		// and it may not ask for anything a person would have to allow.
		this.session.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "local-network-access" || permission === "local-network"));
		this.session.setPermissionCheckHandler((_wc, permission) => permission === "local-network-access" || permission === "local-network");
	}

	private preloadFile(): string {
		// Sandboxed preloads may use webFrame: it puts the init scripts into the page before its own code runs.
		const p = path.join(dir(), "job-window-preload.cjs");
		fs.mkdirSync(dir(), { recursive: true });
		fs.writeFileSync(p, `require("electron").webFrame.executeJavaScript(${JSON.stringify(this.scripts.join(";\n"))});\n`);
		return p;
	}

	async newPage(): Promise<PwPage> {
		const page = new ElectronPage(this, this.preloadFile());
		this.open.push(page);
		page.win.on("closed", () => {
			this.open = this.open.filter((p) => p !== page);
		});
		return page;
	}

	pages(): PwPage[] {
		return this.open.filter((p) => !p.isClosed());
	}

	async grantPermissions(): Promise<void> {}

	async route(match: (u: URL) => boolean, handler: (route: unknown) => Promise<void>): Promise<void> {
		this.routes.push({ match, handler });
	}

	async addInitScript(script: string): Promise<void> {
		this.scripts.push(script);
	}

	async close(): Promise<void> {
		for (const p of this.open) if (!p.win.isDestroyed()) p.win.destroy();
		this.open = [];
	}
}

/** EditorTab's browser in this app: a hidden window. */
export const electronLauncher = async (): Promise<EditorBrowserLauncher> => ({
	launchPersistentContext: async () => new ElectronContext(deps?.offline === true),
});

// ---- the node

async function start(): Promise<void> {
	if (node || !deps) return;
	const d = deps;
	const here = dir();
	fs.mkdirSync(here, { recursive: true });
	const identity = await loadOrCreateIdentity(here);
	const blobs = new FileBlobStore(path.join(here, "blobs"));
	const jobs = fileJobQueue(here);
	const nodeLog = (line: string) => log("node", line);
	const jobTab = new EditorTab({ origin: d.editorOrigin, blobs, log: nodeLog, lazy: true, launcher: electronLauncher });
	jobTab.declareTools(DESKTOP_NODE_TOOLS);
	// Each job counts while it runs, for the settings section.
	const tools = new Proxy(jobTab.tools, {
		get(target, name: string) {
			const fn = target[name];
			if (typeof fn !== "function") return fn;
			return async (ctx: Parameters<typeof fn>[0]) => {
				busy++;
				tell();
				try {
					return await fn(ctx);
				} finally {
					busy--;
					tell();
				}
			};
		},
	});
	const trust = fileTrustStore(here);
	const linkNode: LinkNode = new LinkNode({
		identity,
		name: os.hostname().replace(/\.local$/, "") || "this computer",
		kind: "desktop",
		trust,
		jobs,
		blobs,
		grants: fileGrants(here),
		tools,
		concurrency: 1,
		log: nodeLog,
		status: () => ({ mode: "desktop", ready: Object.keys(jobTab.tools).length > 0, editorPaired: jobTab.isPaired(), trusted: trust.list().length }),
	});
	const base = `http://127.0.0.1:${NODE_PORT}`;
	const srv = http.createServer((req, res) => {
		// "The app is up", for a browser's wake check (lib/node-link/browser-spaces.ts wakeSpace); nothing else.
		if (req.url === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "access-control-allow-private-network": "true" });
			res.end("ok");
			return;
		}
		// A page on the web reaching this computer asks first (Private Network Access).
		if (req.method === "OPTIONS") res.setHeader("access-control-allow-private-network", "true");
		void serveRequest((r) => linkNode.handle(r), req, res, base);
	});
	await new Promise<void>((resolve, reject) => {
		srv.once("error", reject);
		srv.listen(NODE_PORT, "127.0.0.1", () => resolve());
	});
	await jobTab.start();
	linkNode.start();
	node = linkNode;
	tab = jobTab;
	server = srv;
	log("node", `taking jobs at ${base} as ${linkNode.nodeId}`);
	if (saved.tunnel) void setTunnel(true);
	tell();
}

async function stop(): Promise<void> {
	stopTunnel();
	const n = node;
	const t = tab;
	const s = server;
	node = null;
	tab = null;
	server = null;
	await n?.stop().catch(() => undefined);
	await t?.shutdown().catch(() => undefined);
	await new Promise<void>((r) => (s ? s.close(() => r()) : r()));
	tell();
}

function stopTunnel(next: TunnelState = { state: "off" }): void {
	const was = tunnel;
	tunnel?.stop();
	tunnel = null;
	tunnelState = next;
	if (was && node) deps?.onAddress({ nodeId: node.nodeId, url: null });
}

export async function setNodeHostEnabled(on: boolean): Promise<NodeHostStatus> {
	saved.enabled = on;
	save();
	if (on) {
		try {
			await start();
		} catch (err) {
			log("node", `could not start: ${err instanceof Error ? err.message : String(err)}`);
			saved.enabled = false;
			save();
			await stop();
			throw err;
		}
	} else await stop();
	return nodeHostStatus();
}

export async function setTunnel(on: boolean): Promise<NodeHostStatus> {
	saved.tunnel = on;
	save();
	if (!on) {
		stopTunnel();
		tell();
		return nodeHostStatus();
	}
	if (!node || !deps) return nodeHostStatus();
	if (tunnelState.state === "on" || tunnelState.state === "starting") return nodeHostStatus();
	if (deps.offline) {
		tunnelState = { state: "error", error: "This computer is offline." };
		tell();
		return nodeHostStatus();
	}
	tunnelState = { state: "starting" };
	tell();
	try {
		const program = await ensureCloudflared({ dir: path.join(app.getPath("userData"), "bin", "cloudflared"), log: (line) => log("tunnel", line) });
		const started = await startQuickTunnel({
			program,
			port: NODE_PORT,
			home: path.join(app.getPath("userData"), "bin", "cloudflared", "home-node"),
			log: (line) => log("tunnel", line),
			onExit: (reason) => {
				tunnel = null;
				tunnelState = { state: "error", error: `${reason} Switch it on again for a new address.` };
				if (node) deps?.onAddress({ nodeId: node.nodeId, url: null });
				tell();
			},
		});
		if (tunnelState.state !== "starting" || !node) {
			started.stop();
			return nodeHostStatus();
		}
		tunnel = started;
		tunnelState = { state: "on", url: started.url };
		deps.onAddress({ nodeId: node.nodeId, url: started.url });
	} catch (err) {
		tunnelState = { state: "error", error: err instanceof Error ? err.message : String(err) };
	}
	tell();
	return nodeHostStatus();
}

/** One-time links (ten minutes each) a browser opens to link to this app. */
export function nodeInvites(): NodeInvites {
	if (!node || !deps) return { local: null, remote: null };
	const site = deps.siteOrigin();
	const local = pairingLink(site, node.invite(`http://127.0.0.1:${NODE_PORT}`, DESKTOP_NODE_TOOLS));
	const remote = tunnelState.state === "on" ? pairingLink(site, node.invite(tunnelState.url, DESKTOP_NODE_TOOLS)) : null;
	return { local, remote };
}

/** Unlinks a browser: its jobs are refused from now on. */
export function forgetLinkedBrowser(nodeId: string): NodeHostStatus {
	node?.opts.trust.remove(nodeId);
	tell();
	return nodeHostStatus();
}

/** The tunnel's address now, for a page that asks after it started (a signed-in editor saves it). */
export function nodeAddress(): { nodeId: string; url: string | null } | null {
	return node ? { nodeId: node.nodeId, url: tunnelState.state === "on" ? tunnelState.url : null } : null;
}

export async function startNodeHostIfEnabled(d: Deps): Promise<void> {
	deps = d;
	load();
	// The switch's saved state, read before the page asks for it.
	tell();
	if (!saved.enabled) return;
	try {
		await start();
	} catch (err) {
		log("node", `could not start: ${err instanceof Error ? err.message : String(err)}`);
	}
}

export async function stopNodeHost(): Promise<void> {
	await stop();
}

/**
 * The settings section's calls (preload `desktop.node`), from the app's own
 * pages only, and the main window told of each change and of the tunnel's
 * address (a signed-in editor saves it to the account).
 */
export function registerNodeHostIpc(d: {
	trustedSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
	window: () => BrowserWindow | null;
	editorOrigin: string;
	siteOrigin: () => string;
	offline: boolean;
}): Deps {
	const send = (channel: string, value: unknown) => {
		const win = d.window();
		if (win && !win.isDestroyed()) win.webContents.send(channel, value);
	};
	const hostDeps: Deps = {
		editorOrigin: d.editorOrigin,
		siteOrigin: d.siteOrigin,
		offline: d.offline,
		onStatus: (status) => send("desktop:node-status", status),
		onAddress: (address) => send("desktop:node-address", address),
	};
	deps = hostDeps;
	ipcMain.handle("desktop:node-status", (event) => (d.trustedSender(event) ? nodeHostStatus() : null));
	ipcMain.handle("desktop:node-enable", async (event, on: unknown) => {
		if (!d.trustedSender(event)) return null;
		try {
			return await setNodeHostEnabled(on === true);
		} catch (err) {
			return { ...nodeHostStatus(), error: err instanceof Error ? err.message : String(err) };
		}
	});
	ipcMain.handle("desktop:node-tunnel", (event, on: unknown) => (d.trustedSender(event) ? setTunnel(on === true) : null));
	ipcMain.handle("desktop:node-invites", (event) => (d.trustedSender(event) ? nodeInvites() : null));
	ipcMain.handle("desktop:node-forget", (event, nodeId: unknown) => (d.trustedSender(event) && typeof nodeId === "string" ? forgetLinkedBrowser(nodeId) : null));
	ipcMain.handle("desktop:node-address", (event) => (d.trustedSender(event) ? nodeAddress() : null));
	return hostDeps;
}
