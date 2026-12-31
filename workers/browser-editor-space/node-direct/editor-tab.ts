/**
 * The Space's own editor: Chromium opens the guest editor (the page anyone can
 * open, no account), pairs it with a bridge on 127.0.0.1, and runs editor tools
 * in it. Used by direct mode (node-link jobs) and by the control page (panel/).
 *
 * The tab never reaches our backend: any /api request it makes is refused here
 * and counted. Media reaches it from a loopback address with a token; files it
 * makes (a guest's export is a download) are read back out and kept as outputs.
 *
 * `lazy` (the front in front of a linked worker) starts Chromium only for the
 * first job and closes it after `idleCloseMs` with nothing to do, so a Space
 * that only takes account jobs pays nothing for it.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentBridgeCore } from "../../../lib/agent-bridge/bridge-core";
import { startHttpLink } from "../../../lib/agent-bridge/node/http-link";
import { agentPageOrigins, pairingUrl } from "../../../lib/agent-bridge/protocol";
import { blobArg, blobUrlsIn, mapBlobArgs } from "../../../lib/node-link/blob-args";
import type { ToolContext, ToolFn } from "../../../lib/node-link/node";
import type { BlobRef } from "../../../lib/node-link/protocol";
import type { BlobStore } from "../../../lib/node-link/stores";
import { PROJECT_HOME } from "../../../lib/site/project-home";
import { ensureAacAudio } from "./aac-audio";

/** Constant-time comparison over SHA-256 digests (equal length whatever the inputs). */
function sameSecret(presented: string, expected: string): boolean {
	if (!presented || !expected) return false;
	const digest = (v: string) => createHash("sha256").update(v, "utf8").digest();
	return timingSafeEqual(digest(presented), digest(expected));
}

/** Whose editor a Space opens: AE_EDITOR_ORIGIN when it is set, else the site the Space is linked to (AE_APP_URL, entry.sh). */
export function editorOrigin(env: Record<string, string | undefined>): string {
	const linked = env.AE_APP_URL?.startsWith("https://") ? env.AE_APP_URL : PROJECT_HOME;
	const origins = agentPageOrigins((env.AE_EDITOR_ORIGIN || linked).replace(/\/+$/, ""));
	if (!origins) throw new Error("AE_EDITOR_ORIGIN must be the https address of an Action Editor site, such as https://video.example.com, or http://localhost:3000.");
	return origins[0];
}

export const MIME_BY_EXT: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", gif: "image/gif", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg", srt: "text/plain", vtt: "text/vtt", txt: "text/plain", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };

export type CdpSession = {
	send(method: string, params?: unknown): Promise<unknown>;
	// biome-ignore lint/suspicious/noExplicitAny: CDP event payloads differ per event.
	on(event: string, fn: (arg: any) => void): void;
	detach(): Promise<void>;
};

export type PwPage = {
	goto(url: string, opts?: unknown): Promise<unknown>;
	evaluate<T>(fn: string): Promise<T>;
	getByRole(role: string, opts: { name: RegExp }): { click(opts?: unknown): Promise<void> };
	// biome-ignore lint/suspicious/noExplicitAny: playwright's event payloads differ per event.
	on(event: string, fn: (arg: any) => void): void;
	isClosed(): boolean;
	bringToFront(): Promise<void>;
	context(): { newCDPSession(page: PwPage): Promise<CdpSession>; close(): Promise<void> };
};

export type PwContext = {
	newPage(): Promise<PwPage>;
	grantPermissions(p: string[], o?: unknown): Promise<void>;
	// biome-ignore lint/suspicious/noExplicitAny: playwright's route handler type.
	route(match: (u: URL) => boolean, handler: (route: any) => Promise<void>): Promise<void>;
	addInitScript(script: string): Promise<void>;
	close(): Promise<void>;
};
export type PwContext2 = PwContext & { pages(): PwPage[] };
export type Download = { suggestedFilename(): string; path(): Promise<string | null> };

/** What opens the editor's browser: Playwright's Chromium on a Space, a hidden window in the desktop app. */
export type EditorBrowserLauncher = { launchPersistentContext(dir: string, opts: unknown): Promise<PwContext2> };

async function loadChromium(): Promise<EditorBrowserLauncher> {
	for (const name of ["playwright", "@playwright/test"]) {
		try {
			return (await import(name)).chromium;
		} catch {}
	}
	throw new Error("playwright is not installed.");
}

export interface EditorTabOptions {
	origin: string;
	blobs: BlobStore;
	log: (line: string) => void;
	lazy?: boolean;
	idleCloseMs?: number;
	/** Opens the browser; Playwright's Chromium when not given (the desktop app passes its own window). */
	launcher?: () => Promise<EditorBrowserLauncher>;
}

/** A JPEG frame of the tab, for the control page's live view. */
export type FrameListener = (jpeg: Buffer) => void;

export class EditorTab {
	readonly stats = { apiBlocked: 0, tabOpens: 0, jobs: 0 };
	readonly tools: Record<string, ToolFn> = {};
	readonly core: AgentBridgeCore;
	private bridge: Awaited<ReturnType<typeof startHttpLink>> | null = null;
	private tabLink = "";
	private inputBase = "";
	private inputToken = randomBytes(18).toString("base64url");
	private inputServer: http.Server | null = null;
	/** Chromium with a profile on disk (launchPersistentContext). */
	private context: PwContext2 | null = null;
	private page: PwPage | null = null;
	private opening: Promise<void> | null = null;
	private downloads: Download[] = [];
	private running = 0;
	private idleTimer: NodeJS.Timeout | null = null;
	private frameListeners = new Set<FrameListener>();
	private cdp: CdpSession | null = null;
	private lastFrame: Buffer | null = null;

	constructor(private readonly opts: EditorTabOptions) {
		this.core = new AgentBridgeCore({ all: true, pairingLink: () => this.tabLink });
		this.core.onToolsChanged(() => this.refreshTools());
	}

	/** The bridge and the input server; Chromium too unless lazy. */
	async start(): Promise<void> {
		this.bridge = await startHttpLink(this.core, { origins: [this.opts.origin], log: (l) => this.opts.log(`bridge: ${l}`) });
		this.tabLink = pairingUrl(this.opts.origin, this.bridge.code);
		await this.startInputServer();
		if (!this.opts.lazy) await this.ensureOpen();
		// The tab can crash or be reloaded: open it again and carry on (not when lazy and idle).
		setInterval(() => {
			if (this.opts.lazy && !this.context) return;
			if (!this.core.isPaired() && (!this.page || this.page.isClosed())) void this.ensureOpen().catch((e) => this.opts.log(`could not reopen the editor: ${e instanceof Error ? e.message : String(e)}`));
		}, 30_000).unref();
	}

	isOpen(): boolean {
		return this.context !== null;
	}

	isPaired(): boolean {
		return this.core.isPaired();
	}

	private readonly ownTools = new Set<string>();

	/** A tool this program runs itself, not in the tab (bucket_save): kept whatever the tab lists. */
	addOwnTool(name: string, fn: ToolFn): void {
		this.ownTools.add(name);
		this.tools[name] = fn;
	}

	/** Registers tools by name before the tab is open (the tab's own list replaces them once it is). */
	declareTools(names: string[]): void {
		for (const n of names) this.tools[n] ??= this.runTool(n);
	}

	private refreshTools(): void {
		const names = this.core
			.listTools()
			.map((t) => t.name)
			.filter((n) => n !== "editor_connect" && n !== "editor_call");
		if (names.length === 0) return;
		for (const k of Object.keys(this.tools)) if (!names.includes(k) && !this.ownTools.has(k)) delete this.tools[k];
		for (const n of names) this.tools[n] ??= this.runTool(n);
	}

	private async startInputServer(): Promise<void> {
		const origin = this.opts.origin;
		this.inputServer = http.createServer(async (req, res) => {
			const m = /^\/input\/([0-9a-f]{64})\?k=([A-Za-z0-9_-]+)$/.exec(req.url ?? "");
			const cors = { "access-control-allow-origin": origin, "access-control-allow-private-network": "true" };
			if (req.method === "OPTIONS") {
				res.writeHead(204, { ...cors, "access-control-allow-headers": "range" });
				return res.end();
			}
			const st = m && sameSecret(m[2], this.inputToken) ? await this.opts.blobs.stat(m[1]) : null;
			if (!m || !st?.complete) {
				res.writeHead(404, cors);
				return res.end();
			}
			const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
			const start = range ? Number(range[1]) : 0;
			const end = range?.[2] ? Number(range[2]) + 1 : st.size;
			res.writeHead(range ? 206 : 200, {
				...cors,
				"content-length": String(end - start),
				"accept-ranges": "bytes",
				...(range ? { "content-range": `bytes ${start}-${end - 1}/${st.size}` } : {}),
			});
			res.end(Buffer.from(await this.opts.blobs.read(m[1], start, end)));
		});
		await new Promise<void>((r) => this.inputServer?.listen(0, "127.0.0.1", r));
		this.inputBase = `http://127.0.0.1:${(this.inputServer.address() as { port: number }).port}/input`;
	}

	/** Opens Chromium and the paired tab when they are not up. */
	ensureOpen(): Promise<void> {
		if (this.core.isPaired() && this.page && !this.page.isClosed()) return Promise.resolve();
		this.opening ??= this.open().finally(() => {
			this.opening = null;
		});
		return this.opening;
	}

	private async open(): Promise<void> {
		this.stats.tabOpens++;
		// A profile on disk, not an incognito context: an incognito context keeps its storage and its
		// blobs in memory under a quota tied to RAM, which a 2.7 GB model (the Director's) outgrew on a
		// Space: wllama's copy vanished ("Model file not found") and loading it from memory failed to
		// read its own blobs. On disk the quota follows the disk, and the model stays cached when the
		// tab is opened again.
		if (!this.context) {
			const chromium = await (this.opts.launcher ?? loadChromium)();
			const dir = process.env.AE_EDITOR_PROFILE_DIR || path.join(os.tmpdir(), "ae-editor-profile");
			fs.mkdirSync(dir, { recursive: true });
			const context = await chromium.launchPersistentContext(dir, {
				headless: true,
				viewport: { width: 1280, height: 720 },
				acceptDownloads: true,
				args: ["--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required", "--disable-features=LocalNetworkAccessChecks"],
			});
			this.context = context;
			await context.grantPermissions(["local-network-access"]).catch(() => undefined);
			// Nobody reads this tab but the live view: mark the site's landing page (lib/guest/landing-state.ts),
			// the guest sign-up panel (lib/editor/session.ts) and the tours that start on their own (welcome-steps.ts,
			// editor/tour/*) as already seen, so it shows the editor alone. A renamed key only brings a box back into the view.
			// Nobody sits at this tab either: a download question waits for the job's answer, from the person who
			// sent it, and never gets one here (window.__askRemotePerson, lib/browser-ai/download-consent.ts).
			await context.addInitScript(
				`try{window.__askRemotePerson=true;for(const k of ["ec.guest.landing","ec.guest.panel"])localStorage.getItem(k)||localStorage.setItem(k,String(Date.now()));for(const k of ["welcome-app-tour-complete-v5","openreel-onboarding-complete-v3","openreel-mograph-tour-complete-v2","openreel-motion-graphics-tour-complete-v1"])localStorage.setItem(k,"true")}catch(e){}`,
			);
			await context.route(
				(u: URL) => u.pathname.startsWith("/api/"),
				(route: { request(): { url(): string }; abort(): Promise<void> }) => {
					this.stats.apiBlocked++;
					this.opts.log(`blocked ${route.request().url()}`);
					return route.abort();
				},
			);
		}
		const context = this.context;
		// A tab that crashed or was paired before is replaced; the profile (and its cached models) stays.
		await this.stopScreencast();
		const stale = context.pages();
		const page = await context.newPage();
		for (const old of stale) await (old as unknown as { close(): Promise<void> }).close().catch(() => undefined);
		this.page = page;
		page.on("download", (d: Download) => this.downloads.push(d));
		// A browser dialog (confirm, alert) has nobody to answer it here: name it in the log, then dismiss it.
		page.on("dialog", (d: { type(): string; message(): string; dismiss(): Promise<void> }) => {
			this.opts.log(`tab: ${d.type()} dismissed, nobody to answer it: ${d.message().slice(0, 200)}`);
			void d.dismiss().catch(() => undefined);
		});
		page.on("console", (m) => {
			const t = m.text?.() ?? "";
			if (/agent|bridge|error/i.test(t)) this.opts.log(`tab: ${t.slice(0, 300)}`);
		});
		this.opts.log(`opening the editor at ${this.opts.origin}`);
		await page.goto(this.tabLink, { waitUntil: "domcontentloaded", timeout: 120_000 });
		await page.getByRole("button", { name: /^Allow$/ }).click({ timeout: 120_000 });
		const t = Date.now();
		while (!this.core.isPaired()) {
			if (Date.now() - t > 120_000) throw new Error("The editor tab did not pair.");
			await new Promise((r) => setTimeout(r, 250));
		}
		this.opts.log("editor tab paired");
		this.refreshTools();
		if (this.frameListeners.size) await this.startScreencast();
		this.armIdleClose();
	}

	/** Closes Chromium (lazy mode, idle). The bridge stays, so the next job opens it again. */
	async closeBrowser(): Promise<void> {
		await this.stopScreencast();
		const c = this.context;
		this.context = null;
		this.page = null;
		await c?.close().catch(() => undefined);
		this.opts.log("editor closed (idle)");
	}

	private armIdleClose(): void {
		if (!this.opts.lazy) return;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			if (this.running === 0 && this.frameListeners.size === 0) void this.closeBrowser();
			else this.armIdleClose();
		}, this.opts.idleCloseMs ?? 10 * 60_000);
		this.idleTimer.unref();
	}

	/** Reads a blob: address out of the tab in pieces. */
	private async readTabBlob(url: string): Promise<{ bytes: Uint8Array; mime: string }> {
		const page = this.page;
		if (!page) throw new Error("No editor tab.");
		const key = `__nl_${randomBytes(6).toString("hex")}`;
		const head = await page.evaluate<{ size: number; type: string }>(
			`(async () => { const b = await (await fetch(${JSON.stringify(url)})).blob(); window[${JSON.stringify(key)}] = b; return { size: b.size, type: b.type }; })()`,
		);
		const out = new Uint8Array(head.size);
		const PIECE = 4 * 1024 * 1024;
		for (let at = 0; at < head.size; at += PIECE) {
			const b64 = await page.evaluate<string>(
				`(async () => { const b = window[${JSON.stringify(key)}].slice(${at}, ${Math.min(head.size, at + PIECE)}); const u = new Uint8Array(await b.arrayBuffer()); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); })()`,
			);
			out.set(Buffer.from(b64, "base64"), at);
		}
		await page.evaluate(`delete window[${JSON.stringify(key)}]`);
		return { bytes: out, mime: head.type || "application/octet-stream" };
	}

	/** A video the tool handed back as a tab blob, with its sound made AAC (see aac-audio.ts). */
	private async aacVideo(bytes: Uint8Array, mime: string, ctx: ToolContext): Promise<Uint8Array> {
		const ext = mime === "video/mp4" ? ".mp4" : mime === "video/quicktime" ? ".mov" : "";
		if (!ext) return bytes;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-aac-"));
		try {
			const file = path.join(dir, `out${ext}`);
			fs.writeFileSync(file, bytes);
			ctx.progress(undefined, "Converting the sound to AAC.");
			const r = await ensureAacAudio(file, { log: this.opts.log });
			return r.converted ? new Uint8Array(fs.readFileSync(file)) : bytes;
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	/** One editor tool, run in the tab for a node-link job. */
	runTool(name: string): ToolFn {
		return async (ctx: ToolContext) => {
			this.stats.jobs++;
			this.running++;
			try {
				await this.ensureOpen();
				const args = mapBlobArgs(ctx.args, (sha) => `${this.inputBase}/${sha}?k=${this.inputToken}`) as Record<string, unknown>;
				this.downloads = [];
				const r = await this.core.callTool(name, args, {
					signal: ctx.signal,
					onProgress: (p) => ctx.progress(p.progress, p.message),
					elicit: async (q) => ctx.ask(q.text, q),
				});
				const structured = (r.structuredContent ?? {}) as Record<string, unknown>;
				if (r.isError) throw new Error(r.content.map((c) => (c.type === "text" ? c.text : "")).join(" ").slice(0, 2000) || `${name} failed.`);
				// Files the tool made live in the tab; keep them here and name them by hash instead.
				const made = new Map<string, BlobRef>();
				for (const url of blobUrlsIn(structured)) {
					ctx.progress(undefined, "Collecting the result file.");
					const { bytes, mime } = await this.readTabBlob(url);
					made.set(url, await ctx.putOutput(await this.aacVideo(bytes, mime, ctx), mime));
				}
				// A guest's export is saved as a download; the event can land just after the result.
				if (structured.savedTo === "this computer" && this.downloads.length === 0) {
					for (let i = 0; i < 20 && this.downloads.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
				}
				const files: { filename: string; output: string; size: number; mime: string }[] = [];
				for (const d of this.downloads.splice(0)) {
					const file = await d.path();
					if (!file) continue;
					const filename = d.suggestedFilename();
					const mime = MIME_BY_EXT[path.extname(filename).slice(1).toLowerCase()] ?? "application/octet-stream";
					if (mime === "video/mp4" || mime === "video/quicktime") {
						// Chromium's export sound is Opus; QuickTime and phones want AAC. The download has no extension of its own.
						const named = `${file}${path.extname(filename).toLowerCase()}`;
						fs.renameSync(file, named);
						ctx.progress(undefined, "Converting the sound to AAC.");
						await ensureAacAudio(named, { log: this.opts.log });
						fs.renameSync(named, file);
					}
					const ref = await ctx.putOutput(new Uint8Array(fs.readFileSync(file)), mime);
					files.push({ filename, output: blobArg(ref.sha256), size: ref.size, mime });
					fs.rmSync(file, { force: true });
				}
				if (files.length) structured.files = files;
				const value = made.size ? (JSON.parse(JSON.stringify(structured), (_k, v) => (typeof v === "string" && made.has(v) ? blobArg(made.get(v)?.sha256 ?? "") : v)) as unknown) : structured;
				const images = r.content.filter((c) => c.type === "image");
				return images.length ? { result: value, images } : { result: value };
			} finally {
				this.running--;
				this.armIdleClose();
			}
		};
	}

	// ---- live view: the tab's own frames over CDP (only while someone watches)

	/** The latest frame, if the tab has drawn since the view opened. */
	frame(): Buffer | null {
		return this.lastFrame;
	}

	async watch(fn: FrameListener): Promise<() => void> {
		this.frameListeners.add(fn);
		if (this.lastFrame) fn(this.lastFrame);
		if (this.page && !this.page.isClosed() && !this.cdp) await this.startScreencast().catch((e) => this.opts.log(`live view: ${e instanceof Error ? e.message : String(e)}`));
		return () => {
			this.frameListeners.delete(fn);
			if (this.frameListeners.size === 0) void this.stopScreencast();
		};
	}

	private async startScreencast(): Promise<void> {
		const page = this.page;
		if (!page || this.cdp) return;
		// A profile on disk opens with a tab of its own; frames come only from the tab in front.
		await page.bringToFront().catch(() => undefined);
		const cdp = await page.context().newCDPSession(page);
		this.cdp = cdp;
		cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number }) => {
			void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
			const jpeg = Buffer.from(f.data, "base64");
			this.lastFrame = jpeg;
			for (const l of this.frameListeners) l(jpeg);
		});
		await cdp.send("Page.startScreencast", { format: "jpeg", quality: 55, maxWidth: 960, maxHeight: 540, everyNthFrame: 2 });
	}

	private async stopScreencast(): Promise<void> {
		const cdp = this.cdp;
		this.cdp = null;
		if (!cdp) return;
		await cdp.send("Page.stopScreencast").catch(() => undefined);
		await cdp.detach().catch(() => undefined);
	}

	async shutdown(): Promise<void> {
		this.core.shutdown("The Space is stopping.");
		await this.bridge?.close().catch(() => undefined);
		await this.context?.close().catch(() => undefined);
		this.inputServer?.close();
	}
}
