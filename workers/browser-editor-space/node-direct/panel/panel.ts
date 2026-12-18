/**
 * The Space's control page: status, the forms in recipes.ts, recent runs with
 * downloads, and a live picture of the Space's own editor tab. Owner only
 * (auth.ts); anyone else sees that this is an Action Editor worker and nothing
 * about its owner.
 *
 * A form's run is a few editor tool calls, each a job in this Space's own
 * node-link queue under the sender "panel" (so it waits its turn with jobs from
 * the owner's machines in direct mode). Uploads go straight into the Space's
 * blob store; results are read from it.
 *
 * With the owner's Hugging Face bucket set up (bucket.ts), each result is also
 * saved there and the job list is kept there, so both outlive a restart; a
 * file the Space no longer holds is then downloaded from the bucket.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { BLOB_ARG } from "../../../../lib/node-link/blob-args";
import { ulid } from "../../../../lib/node-link/bytes";
import { BLOB_CHUNK_BYTES, isFinished, type BlobRef } from "../../../../lib/node-link/protocol";
import type { BlobStore, JobQueue } from "../../../../lib/node-link/stores";
import type { EditorTab } from "../editor-tab";
import { MIME_BY_EXT } from "../editor-tab";
import type { HfGrant, PanelAuth, PanelUser } from "./auth";
import { type SpaceBucket, bucketSafe } from "./bucket";
import { HubBucket, NEW_BUCKET_URL, bucketId, listBuckets } from "./hub-bucket";
import { SpaceMcp } from "./mcp";
import { McpKeys } from "./mcp-keys";
import { pageHtml } from "./page";
import { RECIPES, type RecipeContext, type UploadedFile } from "./recipes";

const PANEL_SENDER = "panel";
const MAX_UPLOAD = 1024 * 1024 * 1024;
const KEEP_RUNS = 40;

export interface PanelFile {
	name: string;
	sha: string;
	size: number;
	mime: string;
	/** Its key in the owner's Hugging Face bucket, once saved there. */
	bucketKey?: string;
	/** Which bucket (sign-in buckets can change; S3-key saves leave it out). */
	bucketId?: string;
	/** Why saving it to the bucket failed (the page offers to try again). */
	bucketError?: string;
}

export interface PanelRun {
	id: string;
	recipe: string;
	title: string;
	state: "queued" | "running" | "done" | "failed" | "cancelled";
	step: number;
	steps: number;
	label: string;
	/** 0–1 over the whole run. */
	progress: number;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	error?: string;
	files: PanelFile[];
	text?: string;
	/** Who started it: this page, or an AI assistant over MCP. */
	from?: "page" | "mcp";
}

export interface PanelOptions {
	auth: PanelAuth;
	tab: EditorTab;
	jobs: JobQueue;
	blobs: BlobStore;
	dir: string;
	/** The owner's Hugging Face bucket; results stay on the Space only without one.
	 *  Set from S3-key secrets at start, or picked on the page through sign-in (HubBucket). */
	bucket?: SpaceBucket;
	/** The bucket came from secrets: the page shows no picker. */
	bucketFromSecrets?: boolean;
	publicUrl: string;
	mode: "direct" | "linked";
	log: (line: string) => void;
	/** Extra status lines for the owner (worker link, trusted machines). */
	status: () => Promise<Record<string, unknown>>;
}

type Req = http.IncomingMessage;
type Res = http.ServerResponse;

export class Panel {
	private runs: PanelRun[] = [];
	private uploads = new Map<string, UploadedFile>();
	private queue: { run: PanelRun; values: Record<string, string | number | boolean>; files: Record<string, UploadedFile | undefined> }[] = [];
	private busy = false;
	private cancelled = new Set<string>();
	private currentJob: string | null = null;
	private watchUntil = 0;
	private unwatch: (() => void) | null = null;
	private readonly file: string;
	private saving = new Set<string>();
	private historyTimer: NodeJS.Timeout | null = null;
	readonly mcpKeys: McpKeys;
	private readonly mcp: SpaceMcp;

	constructor(private readonly opts: PanelOptions) {
		this.file = path.join(opts.dir, "panel-runs.json");
		this.mcpKeys = new McpKeys(opts.dir, process.env, opts.log);
		this.mcp = new SpaceMcp(
			{
				publicUrl: opts.publicUrl,
				startRun: (r, v, f, from) => this.startRun(r, v, f, from),
				findRun: (id) => this.findRun(id),
				recentRuns: () => this.recentRuns(),
				cancelRun: (id) => this.cancelRun(id),
				addFile: (n, m, b) => this.addFile(n, m, b),
				sendFile: (res, sha, name) => this.sendFile(res, sha, name),
				log: opts.log,
			},
			this.mcpKeys,
		);
		try {
			this.runs = JSON.parse(fs.readFileSync(this.file, "utf8")) as PanelRun[];
			// A restart ends whatever was going on.
			for (const r of this.runs) if (r.state === "queued" || r.state === "running") Object.assign(r, { state: "failed", error: "The Space restarted.", finishedAt: Date.now() });
		} catch {}
		for (const r of this.runs) for (const f of r.files) this.uploads.set(f.sha, f);
		void this.startBucket();
	}

	/** Proves the bucket can be written, and brings back the job list a restart wiped. */
	private async startBucket(): Promise<void> {
		const bucket = this.opts.bucket;
		if (!bucket || (await bucket.check()).state !== "ready") return;
		await this.mcpKeys.keepIn(bucket);
		if (this.runs.length > 0) return;
		try {
			const saved = await bucket.loadHistory<PanelRun[]>();
			if (!Array.isArray(saved) || this.runs.length > 0) return;
			// Unfinished runs died with the old Space.
			this.runs = saved
				.filter((r) => r && typeof r.id === "string" && Array.isArray(r.files))
				.map((r) => (isRunFinished(r.state) ? r : { ...r, state: "failed" as const, label: "Failed", error: "The Space restarted before this finished." }));
			for (const r of this.runs) for (const f of r.files) this.uploads.set(f.sha, f);
			this.save(false);
			this.opts.log(`panel: ${this.runs.length} earlier jobs back from the bucket`);
		} catch (e) {
			this.opts.log(`panel: could not read the job list from the bucket: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private save(toBucket = true): void {
		this.runs = this.runs.slice(0, KEEP_RUNS);
		const tmp = `${this.file}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(this.runs));
		fs.renameSync(tmp, this.file);
		if (toBucket) this.saveHistorySoon();
	}

	/** The job list to the bucket, a few seconds after the last change (progress changes often). */
	private saveHistorySoon(): void {
		if (!this.opts.bucket?.ready() || this.historyTimer) return;
		this.historyTimer = setTimeout(() => {
			this.historyTimer = null;
			const finished = this.runs.filter((r) => isRunFinished(r.state));
			this.opts.bucket?.saveHistory(finished).catch((e) => this.opts.log(`panel: could not save the job list to the bucket: ${e instanceof Error ? e.message : String(e)}`));
		}, 4000);
		this.historyTimer.unref();
	}

	/** Answers the page's own routes; false for anything else. */
	async handle(req: Req, res: Res): Promise<boolean> {
		const url = new URL(req.url ?? "/", this.opts.publicUrl);
		const p = url.pathname;
		const auth = this.opts.auth;
		if (req.method === "GET" && p === "/") return send(res, 200, "text/html; charset=utf-8", pageHtml(), { "cache-control": "no-store" });
		if (req.method === "GET" && p === "/login") {
			if (!auth.enabled()) return send(res, 404, "text/plain", "Sign-in is not set up on this Space.");
			const { location, setCookie } = auth.start();
			res.writeHead(302, { location, "set-cookie": setCookie, "cache-control": "no-store" });
			res.end();
			return true;
		}
		if (req.method === "GET" && p === "/login/callback") {
			const done = await auth.finish(url, req.headers.cookie).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
			if ("error" in done) return send(res, 400, "text/html; charset=utf-8", messagePage(done.error));
			res.writeHead(302, { location: "/", "set-cookie": done.setCookie, "cache-control": "no-store" });
			res.end();
			return true;
		}
		if (await this.mcp.handle(req, res, url)) return true;
		if (!p.startsWith("/ui/") && p !== "/logout") return false;

		const user = auth.user(req.headers.cookie);
		if (req.method === "GET" && p === "/ui/me") return json(res, { signInReady: auth.enabled(), signedIn: Boolean(user), allowed: Boolean(user && auth.allowed(user)), name: user?.name ?? null });
		if (req.method === "POST" && p === "/logout") {
			// (the sign-in's token cookie goes too; a job already saving keeps the token it has in memory)
			if (!sameOrigin(req, this.opts.publicUrl)) return json(res, { error: "Wrong origin." }, 403);
			res.writeHead(303, { location: "/", "set-cookie": auth.signOut() });
			res.end();
			return true;
		}
		// Everything below is the owner's.
		if (!user || !auth.allowed(user)) return json(res, { error: "Only this Space's owner can use this page." }, 403);
		if (req.method !== "GET" && !sameOrigin(req, this.opts.publicUrl)) return json(res, { error: "Wrong origin." }, 403);

		const grant = auth.grant(req.headers.cookie);
		if (grant?.bucket && grant.user === user.name) void this.switchToHubBucket(grant.bucket);

		if (req.method === "GET" && p === "/ui/state") return json(res, await this.state(user));
		if (req.method === "GET" && p === "/ui/buckets") return json(res, await this.bucketChoices(user, grant));
		if (p === "/ui/mcp/keys" || p.startsWith("/ui/mcp/keys/")) return this.keyRoutes(req, res, p);
		if (req.method === "POST" && p === "/ui/bucket/use") return this.pickBucket(req, res, user, grant);
		if (req.method === "POST" && p === "/ui/upload") return this.upload(req, res);
		if (req.method === "POST" && p === "/ui/run") return this.start(req, res);
		const cancel = /^\/ui\/cancel\/([0-9A-Z]{26})$/.exec(p);
		if (req.method === "POST" && cancel) return json(res, { ok: this.cancel(cancel[1]) });
		const again = /^\/ui\/save\/([0-9A-Z]{26})$/.exec(p);
		if (req.method === "POST" && again) return json(res, await this.saveAgain(again[1]));
		if (req.method === "POST" && p === "/ui/bucket/check") return json(res, { bucket: this.opts.bucket ? await this.opts.bucket.check() : { state: "off" } });
		const file = /^\/ui\/file\/([0-9a-f]{64})$/.exec(p);
		if (req.method === "GET" && file) return this.download(res, file[1], url.searchParams.get("name"));
		if (req.method === "POST" && p === "/ui/editor/open") {
			void this.opts.tab.ensureOpen().catch((e) => this.opts.log(`panel: could not open the editor: ${e instanceof Error ? e.message : String(e)}`));
			return json(res, { ok: true });
		}
		if (req.method === "GET" && p === "/ui/frame.jpg") return this.frame(res);
		return json(res, { error: "Not found." }, 404);
	}

	/** Switches to the sign-in bucket `id` (no-op when secrets set one, or it is already in use). */
	private switchToHubBucket(id: string): Promise<void> {
		if (this.opts.bucketFromSecrets) return Promise.resolve();
		const now = this.opts.bucket;
		if (now instanceof HubBucket && now.id === id && now.status().state !== "error") return Promise.resolve();
		this.opts.bucket = new HubBucket(id, () => this.opts.auth.latestGrant()?.token ?? null, this.opts.log);
		return this.startBucket();
	}

	/** The page's MCP card: list, make (the key is shown once), revoke. */
	private async keyRoutes(req: Req, res: Res, p: string): Promise<boolean> {
		const keys = this.mcpKeys;
		if (!this.opts.bucket?.ready()) keys.settleWithoutStore();
		const listing = () => ({ keys: keys.list(), known: keys.known(), kept: keys.kept(), endpoint: `${this.opts.publicUrl}/mcp` });
		if (req.method === "GET" && p === "/ui/mcp/keys") return json(res, listing());
		if (req.method === "POST" && p === "/ui/mcp/keys") {
			const body = (await readJson(req).catch(() => null)) as { label?: string } | null;
			try {
				const made = await keys.create(String(body?.label ?? ""));
				return json(res, { ...listing(), key: made.key, url: `${this.opts.publicUrl}/mcp/${made.key}` });
			} catch (e) {
				return json(res, { error: e instanceof Error ? e.message : String(e) }, 400);
			}
		}
		const revoke = /^\/ui\/mcp\/keys\/([0-9a-f]{16})\/revoke$/.exec(p);
		if (req.method === "POST" && revoke) {
			const ok = await keys.revoke(revoke[1]).catch(() => false);
			return json(res, { ok, ...listing() });
		}
		return json(res, { error: "Not found." }, 404);
	}

	/** The picker: the signed-in owner's buckets, or why there is none. */
	private async bucketChoices(user: PanelUser, grant: HfGrant | null): Promise<Record<string, unknown>> {
		const current = this.opts.bucket instanceof HubBucket ? this.opts.bucket.id : null;
		if (this.opts.bucketFromSecrets) return { mode: "secrets", buckets: [], current: null, newUrl: NEW_BUCKET_URL };
		if (!grant) return { mode: "signin", needSignIn: true, buckets: [], current, newUrl: NEW_BUCKET_URL };
		try {
			const buckets = await listBuckets(grant.token, user.name);
			return { mode: "signin", buckets, current, newUrl: NEW_BUCKET_URL };
		} catch (e) {
			return { mode: "signin", buckets: [], current, newUrl: NEW_BUCKET_URL, error: e instanceof Error ? e.message : String(e) };
		}
	}

	private async pickBucket(req: Req, res: Res, user: PanelUser, grant: HfGrant | null): Promise<boolean> {
		if (this.opts.bucketFromSecrets) return json(res, { error: "This Space's secrets choose its bucket." }, 409);
		if (!grant) return json(res, { error: "Sign in again so the Space may write to your buckets." }, 401);
		const body = (await readJson(req).catch(() => null)) as { bucket?: string } | null;
		const id = bucketId(String(body?.bucket ?? ""));
		if (!id) return json(res, { error: "Pick one of your buckets." }, 400);
		if (!(await listBuckets(grant.token, user.name).catch(() => [] as string[])).includes(id)) return json(res, { error: `${id} is not one of your buckets.` }, 400);
		const cookie = this.opts.auth.pickBucket(grant, id);
		await this.switchToHubBucket(id);
		const status = (this.opts.bucket as SpaceBucket).status();
		return send(res, 200, "application/json", JSON.stringify({ bucket: status }), { "cache-control": "no-store", "set-cookie": cookie });
	}

	private async state(user: PanelUser): Promise<Record<string, unknown>> {
		const tab = this.opts.tab;
		return {
			user: user.name,
			mode: this.opts.mode,
			editor: { open: tab.isOpen(), paired: tab.isPaired(), tools: Object.keys(tab.tools).length, ...tab.stats },
			...(await this.opts.status()),
			bucket: this.opts.bucket?.status() ?? { state: "off" },
			bucketMode: this.opts.bucketFromSecrets ? "secrets" : "signin",
			recipes: RECIPES.map((r) => ({ id: r.id, title: r.title, blurb: r.blurb, fields: r.fields })),
			runs: this.runs,
		};
	}

	// ---- uploads and downloads

	private async upload(req: Req, res: Res): Promise<boolean> {
		const name = decodeURIComponent(String(req.headers["x-file-name"] ?? "file")).replace(/[\\/\0]/g, "_").slice(0, 200) || "file";
		const ext = path.extname(name).slice(1).toLowerCase();
		const mime = String(req.headers["content-type"] ?? "") || MIME_BY_EXT[ext] || "application/octet-stream";
		const tmp = path.join(os.tmpdir(), `panel-upload-${randomBytes(8).toString("hex")}`);
		const hash = createHash("sha256");
		let size = 0;
		try {
			await new Promise<void>((resolve, reject) => {
				const out = fs.createWriteStream(tmp);
				req.on("data", (c: Buffer) => {
					size += c.length;
					if (size > MAX_UPLOAD) {
						req.destroy();
						reject(new Error("Files over 1 GB do not fit here."));
						return;
					}
					hash.update(c);
					out.write(c);
				});
				req.on("end", () => out.end(resolve));
				req.on("error", reject);
			});
			const sha = hash.digest("hex");
			const st = await this.opts.blobs.stat(sha);
			if (!st?.complete) {
				const begun = await this.opts.blobs.begin(sha, size);
				const fd = fs.openSync(tmp, "r");
				try {
					for (let at = begun.received; at < size; at += BLOB_CHUNK_BYTES) {
						const len = Math.min(BLOB_CHUNK_BYTES, size - at);
						const buf = Buffer.alloc(len);
						fs.readSync(fd, buf, 0, len, at);
						await this.opts.blobs.write(sha, at, new Uint8Array(buf));
					}
				} finally {
					fs.closeSync(fd);
				}
			}
			const f: UploadedFile = { sha, name, size, mime };
			this.uploads.set(sha, f);
			return json(res, f);
		} catch (e) {
			return json(res, { error: e instanceof Error ? e.message : String(e) }, 400);
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	}

	private async download(res: Res, sha: string, name: string | null): Promise<boolean> {
		const st = await this.opts.blobs.stat(sha);
		const known = this.uploads.get(sha);
		if (!st?.complete) {
			const saved = this.runs.flatMap((r) => r.files).find((f) => f.sha === sha && f.bucketKey);
			const bucket = this.opts.bucket;
			const same = !saved?.bucketId || (bucket instanceof HubBucket && bucket.id === saved.bucketId);
			if (saved?.bucketKey && bucket && same) {
				const got = await bucket.open(saved.bucketKey).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
				if ("error" in got) return json(res, { error: got.error }, 502);
				if ("redirect" in got) {
					res.writeHead(302, { location: got.redirect, "cache-control": "no-store" });
					res.end();
					return true;
				}
				const filename = (name || saved.name).replace(/["\\\r\n]/g, "_");
				res.writeHead(200, {
					"content-type": saved.mime,
					...(got.response.headers.get("content-length") ? { "content-length": String(got.response.headers.get("content-length")) } : {}),
					"content-disposition": `attachment; filename="${filename}"`,
					"cache-control": "private, no-store",
				});
				const reader = (got.response.body as ReadableStream<Uint8Array>).getReader();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!res.write(Buffer.from(value))) await new Promise((r) => res.once("drain", r));
				}
				res.end();
				return true;
			}
			return json(res, { error: "That file is gone (the Space keeps files only until it restarts)." }, 404);
		}
		const filename = (name || known?.name || sha.slice(0, 12)).replace(/["\\\r\n]/g, "_");
		res.writeHead(200, {
			"content-type": known?.mime ?? MIME_BY_EXT[path.extname(filename).slice(1).toLowerCase()] ?? "application/octet-stream",
			"content-length": String(st.size),
			"content-disposition": `attachment; filename="${filename}"`,
			"cache-control": "private, no-store",
		});
		for (let at = 0; at < st.size; at += BLOB_CHUNK_BYTES) {
			const piece = await this.opts.blobs.read(sha, at, Math.min(st.size, at + BLOB_CHUNK_BYTES));
			if (!res.write(Buffer.from(piece))) await new Promise((r) => res.once("drain", r));
		}
		res.end();
		return true;
	}

	// ---- live view: the page asks for a frame a few times a second while it shows the view

	private async frame(res: Res): Promise<boolean> {
		this.watchUntil = Date.now() + 8000;
		if (!this.unwatch && this.opts.tab.isOpen()) {
			this.unwatch = await this.opts.tab.watch(() => undefined);
			const stopWhenIdle = setInterval(() => {
				if (Date.now() < this.watchUntil) return;
				clearInterval(stopWhenIdle);
				this.unwatch?.();
				this.unwatch = null;
			}, 2000);
			stopWhenIdle.unref();
		}
		const jpeg = this.opts.tab.isOpen() ? this.opts.tab.frame() : null;
		if (!jpeg) {
			res.writeHead(204, { "cache-control": "no-store" });
			res.end();
			return true;
		}
		res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(jpeg.length), "cache-control": "no-store" });
		res.end(jpeg);
		return true;
	}

	// ---- runs

	private async start(req: Req, res: Res): Promise<boolean> {
		const body = await readJson(req).catch(() => null);
		const b = (body ?? {}) as { recipe?: string; values?: Record<string, string | number | boolean>; files?: Record<string, string> };
		const started = this.startRun(String(b.recipe ?? ""), b.values ?? {}, b.files ?? {}, "page");
		return "error" in started ? json(res, started, 400) : json(res, started);
	}

	/** Queues a form's job (from the page, or an AI assistant over MCP). `files` maps a file field to an upload's sha. */
	startRun(recipeId: string, given: Record<string, unknown>, fileShas: Record<string, string | undefined>, from: "page" | "mcp"): { id: string } | { error: string } {
		const recipe = RECIPES.find((r) => r.id === recipeId);
		if (!recipe) return { error: "Unknown form." };
		const values: Record<string, string | number | boolean> = {};
		const files: Record<string, UploadedFile | undefined> = {};
		for (const f of recipe.fields) {
			if (f.kind === "file") {
				const sha = fileShas[f.name];
				const up = sha ? this.uploads.get(sha) : undefined;
				if (f.required && !up) return { error: `${f.label}: choose a file.` };
				files[f.name] = up;
				continue;
			}
			const v = given[f.name];
			if (f.required && (v === undefined || v === "")) return { error: `${f.label} is needed.` };
			if (typeof v === "string") values[f.name] = v.slice(0, 20_000);
			else if (typeof v === "number" || typeof v === "boolean") values[f.name] = v;
			if (f.kind === "select" && values[f.name] !== undefined && f.options && !f.options.some((o) => o.value === String(values[f.name]))) {
				return { error: `${f.label}: one of ${f.options.map((o) => o.value || '""').join(", ")}.` };
			}
		}
		const run: PanelRun = { id: ulid(), recipe: recipe.id, title: recipe.title, state: "queued", step: 0, steps: recipe.steps(values, files), label: "Waiting", progress: 0, createdAt: Date.now(), files: [], from };
		this.runs.unshift(run);
		this.save();
		this.queue.push({ run, values, files });
		void this.pump();
		return { id: run.id };
	}

	findRun(id: string): PanelRun | undefined {
		return this.runs.find((r) => r.id === id);
	}

	recentRuns(): PanelRun[] {
		return this.runs;
	}

	/** Stores bytes the Space was given (an assistant's file) as an upload a form can use. */
	async addFile(name: string, mime: string, bytes: Uint8Array): Promise<UploadedFile> {
		const sha = await this.opts.blobs.putWhole(bytes);
		const clean = name.replace(/[\\/\0]/g, "_").slice(0, 200) || "file";
		const f: UploadedFile = { sha, name: clean, size: bytes.length, mime: mime || MIME_BY_EXT[path.extname(clean).slice(1).toLowerCase()] || "application/octet-stream" };
		this.uploads.set(sha, f);
		return f;
	}

	/** Sends a kept file (or its saved copy in the bucket), as the page's downloads do. */
	sendFile(res: Res, sha: string, name: string | null): Promise<boolean> {
		return this.download(res, sha, name);
	}

	/** The page and assistants cancel the same way. */
	cancelRun(id: string): boolean {
		return this.cancel(id);
	}

	private cancel(id: string): boolean {
		const run = this.runs.find((r) => r.id === id);
		if (!run || isRunFinished(run.state)) return false;
		this.cancelled.add(id);
		if (run.state === "queued") {
			this.queue = this.queue.filter((q) => q.run.id !== id);
			Object.assign(run, { state: "cancelled", finishedAt: Date.now(), label: "Cancelled" });
			this.save();
		} else if (this.currentJob) this.opts.jobs.cancel(this.currentJob);
		return true;
	}

	private async pump(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			for (let next = this.queue.shift(); next; next = this.queue.shift()) await this.execute(next.run, next.values, next.files);
		} finally {
			this.busy = false;
		}
	}

	private async execute(run: PanelRun, values: Record<string, string | number | boolean>, files: Record<string, UploadedFile | undefined>): Promise<void> {
		const recipe = RECIPES.find((r) => r.id === run.recipe);
		if (!recipe) return;
		Object.assign(run, { state: "running", startedAt: Date.now(), label: "Starting the editor" });
		this.save();
		let outputs = new Map<string, BlobRef>();
		const ctx: RecipeContext = {
			values,
			files,
			call: async (tool, args, label) => {
				if (this.cancelled.has(run.id)) throw new Error("Cancelled.");
				run.step++;
				run.label = label;
				run.progress = (run.step - 1) / Math.max(1, run.steps);
				this.save();
				const jobId = ulid();
				this.currentJob = jobId;
				await this.opts.jobs.submit(PANEL_SENDER, { jobId, tool, args });
				let after = 0;
				for (;;) {
					const j = this.opts.jobs.get(jobId);
					if (!j) throw new Error("The job disappeared.");
					const v = this.opts.jobs.view(j);
					if (typeof v.progress === "number") run.progress = (run.step - 1 + Math.min(1, Math.max(0, v.progress))) / Math.max(1, run.steps);
					if (v.message) run.label = `${label}: ${v.message}`.slice(0, 200);
					if (v.ask) {
						// The tab asks only before downloading a model (agent-bridge DownloadQuestion). The owner pressed
						// Run and the model lands on their own Space, so yes, up to a size no form here needs.
						const q = (v.ask.data ?? {}) as { label?: string; downloadBytes?: number | null };
						const bytes = Number(q.downloadBytes ?? 0);
						if (bytes > 4e9) {
							this.opts.jobs.cancel(jobId);
							throw new Error(`The editor wants to download ${q.label ?? "a model"} (${Math.round(bytes / 1e9)} GB), more than this page allows.`);
						}
						this.opts.jobs.answer(jobId, v.ask.askId, true);
						run.label = `${label}: downloading ${q.label ?? "a model"}${bytes ? ` (${Math.round(bytes / 1e6)} MB, once)` : ""}`;
					}
					if (isFinished(v.state)) {
						this.currentJob = null;
						if (v.state === "cancelled") throw new Error("Cancelled.");
						if (!v.result?.ok) throw new Error(v.result?.error ?? `${tool} failed.`);
						outputs = new Map((v.result.outputs ?? []).map((o) => [o.sha256, o]));
						// A still comes back attached (the bridge swaps its data: address for "(attached as an image)").
						const value = (v.result.value ?? {}) as { result?: Record<string, unknown>; images?: { data?: string; mimeType?: string }[] };
						const images = (value.images ?? []).filter((i) => typeof i.data === "string" && i.data);
						return { ...(value.result ?? {}), ...(images.length ? { __images: images } : {}) };
					}
					after = v.version;
					await this.opts.jobs.waitForChange(jobId, after, 20_000);
				}
			},
			keepFiles: (result, fallbackName) => {
				const listed = Array.isArray(result.files) ? (result.files as { filename?: string; output?: string; size?: number; mime?: string }[]) : [];
				const seen = new Set<string>();
				for (const f of listed) {
					const sha = BLOB_ARG.exec(String(f.output ?? ""))?.[1];
					if (!sha || seen.has(sha)) continue;
					seen.add(sha);
					this.keep(run, { name: named(fallbackName, f.filename), sha, size: Number(f.size ?? outputs.get(sha)?.size ?? 0), mime: f.mime ?? outputs.get(sha)?.mime ?? "application/octet-stream" });
				}
				// Files named only by address in the result (read out of the tab as blob: URLs).
				for (const [sha, ref] of outputs) {
					if (seen.has(sha)) continue;
					seen.add(sha);
					this.keep(run, { name: fallbackName, sha, size: ref.size, mime: ref.mime ?? "application/octet-stream" });
				}
				if (seen.size === 0) throw new Error("The editor made no file.");
			},
			keepText: async (name, text) => {
				const bytes = new TextEncoder().encode(text);
				const sha = await this.opts.blobs.putWhole(bytes);
				this.keep(run, { name, sha, size: bytes.length, mime: "text/plain; charset=utf-8" });
			},
			keepBytes: async (name, bytes, mime) => {
				const sha = await this.opts.blobs.putWhole(bytes);
				this.keep(run, { name, sha, size: bytes.length, mime });
			},
			showText: (text) => {
				run.text = text;
			},
		};
		try {
			await recipe.run(ctx);
			if (this.opts.bucket?.ready() && run.files.length) {
				run.label = "Saving to your bucket";
				this.save(false);
				await this.saveFiles(run);
			}
			Object.assign(run, { state: "done", progress: 1, label: "Done" });
		} catch (e) {
			const cancelled = this.cancelled.has(run.id);
			Object.assign(run, { state: cancelled ? "cancelled" : "failed", label: cancelled ? "Cancelled" : "Failed", error: cancelled ? undefined : e instanceof Error ? e.message.slice(0, 1500) : String(e) });
		} finally {
			this.currentJob = null;
			this.cancelled.delete(run.id);
			run.finishedAt = Date.now();
			this.save();
		}
	}

	/** The run's files not yet in the bucket, one at a time. A failure is kept on the file, not the run. */
	private async saveFiles(run: PanelRun): Promise<void> {
		const bucket = this.opts.bucket;
		if (!bucket?.ready() || this.saving.has(run.id)) return;
		this.saving.add(run.id);
		try {
			const at = new Date(run.createdAt);
			const folder = `${at.toISOString().slice(0, 10)}/${at.toISOString().slice(11, 19).replace(/:/g, "")}-${bucketSafe(run.recipe)}-${run.id.slice(-6).toLowerCase()}`;
			for (const f of run.files) {
				if (f.bucketKey) continue;
				const st = await this.opts.blobs.stat(f.sha);
				if (!st?.complete) {
					f.bucketError = "The Space no longer has this file.";
					continue;
				}
				const blobs = this.opts.blobs;
				async function* chunks(): AsyncGenerator<Uint8Array> {
					for (let at = 0; at < st!.size; at += BLOB_CHUNK_BYTES) yield await blobs.read(f.sha, at, Math.min(st!.size, at + BLOB_CHUNK_BYTES));
				}
				try {
					const onDisk = (blobs as { pathOf?: (sha: string) => string }).pathOf?.(f.sha);
					f.bucketKey = await bucket.save(`${folder}/${bucketSafe(f.name)}`, st.size, f.mime, chunks(), onDisk);
					f.bucketId = bucket instanceof HubBucket ? bucket.id : undefined;
					f.bucketError = undefined;
				} catch (e) {
					f.bucketError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
					this.opts.log(`panel: saving ${f.name} to the bucket failed: ${f.bucketError}`);
				}
				this.save(false);
			}
		} finally {
			this.saving.delete(run.id);
			this.save();
		}
	}

	private async saveAgain(id: string): Promise<Record<string, unknown>> {
		const run = this.runs.find((r) => r.id === id);
		if (!run) return { error: "No such job." };
		if (!this.opts.bucket?.ready()) return { error: "No Hugging Face bucket is ready. Pick one on this page (or check its secrets)." };
		await this.saveFiles(run);
		const failed = run.files.filter((f) => !f.bucketKey).length;
		return failed ? { error: `${failed} file${failed === 1 ? "" : "s"} could not be saved.` } : { ok: true };
	}

	private keep(run: PanelRun, f: PanelFile): void {
		run.files.push(f);
		this.uploads.set(f.sha, f);
		this.save();
	}
}

/** The name the form chose, with the extension of the file the editor really made. */
function named(wanted: string, made?: string): string {
	const ext = made ? path.extname(made) : "";
	return ext ? `${wanted.replace(/\.[^.]+$/, "")}${ext}` : wanted;
}

const isRunFinished = (s: PanelRun["state"]) => s === "done" || s === "failed" || s === "cancelled";

function send(res: Res, status: number, type: string, body: string, extra: Record<string, string> = {}): true {
	res.writeHead(status, { "content-type": type, ...extra });
	res.end(body);
	return true;
}

function json(res: Res, data: unknown, status = 200): true {
	return send(res, status, "application/json", JSON.stringify(data), { "cache-control": "no-store" });
}

/** A change only from this page itself: browsers send Origin on every POST from script. */
function sameOrigin(req: Req, publicUrl: string): boolean {
	const origin = req.headers.origin;
	if (!origin) return false;
	const host = req.headers["x-forwarded-host"] ?? req.headers.host;
	return origin === new URL(publicUrl).origin || origin === `https://${host}` || origin === `http://${host}`;
}

async function readJson(req: Req): Promise<unknown> {
	let size = 0;
	const parts: Buffer[] = [];
	for await (const c of req as AsyncIterable<Buffer>) {
		size += c.length;
		if (size > 256 * 1024) throw new Error("Too big.");
		parts.push(c);
	}
	return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

function messagePage(text: string): string {
	const esc = text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
	return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Action Editor worker</title><body style="font:16px system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem"><h1 style="font-size:1.3rem">Sign-in did not finish</h1><p>${esc}</p><p><a href="/">Back</a></p>`;
}
