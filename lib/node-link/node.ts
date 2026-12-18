/**
 * One node: answers its peers' signed requests (a fetch-style handler, so the
 * same code serves from Node, a Worker or the desktop app), runs the jobs it was
 * sent, and calls its peers through NodeClient.
 */

import { BLOB_ARG } from "./blob-args";
import { fromUtf8 } from "./bytes";
import { NodeClient } from "./client";
import { importPublicKey, type NodeIdentity, nodeIdOf } from "./identity";
import { PairingOffers } from "./pairing";
import {
	ALL_TOOLS,
	type BlobRef,
	type HelloView,
	JOB_ID,
	type JobResult,
	type JobSubmit,
	MAX_CHUNK_BYTES,
	MAX_JSON_BYTES,
	MAX_WAIT_S,
	NODE_LINK_VERSION,
	NODE_PATH,
	type NodeKind,
	type PairingInvite,
	type PairRequest,
	type PairResponse,
	SHA256_HEX,
	SIG_HEADER,
	toolAllowed,
} from "./protocol";
import { NonceCache, parseSigHeader, verifyRequest } from "./sign";
import { BlobGrants, BlobHashError, BlobOffsetError, type BlobStore, JobConflict, type JobQueue, type Peer, type StoredJob, type TrustStore } from "./stores";

export interface ToolContext {
	jobId: string;
	from: string;
	args: Record<string, unknown>;
	inputs: BlobRef[];
	/** Bytes [start, end) of an input; the whole input when no range is given. */
	readInput(ref: BlobRef, start?: number, end?: number): Promise<Uint8Array>;
	progress(progress: number | undefined, message?: string): void;
	/** Puts a question to the sender's person and waits for the answer. */
	ask(text: string, data?: unknown): Promise<boolean>;
	/** Stores a result file; the sender fetches it from this node. */
	putOutput(bytes: Uint8Array, mime?: string): Promise<BlobRef>;
	signal: AbortSignal;
}

export type ToolFn = (ctx: ToolContext) => Promise<unknown>;

export interface LinkNodeOptions {
	identity: NodeIdentity;
	name: string;
	kind: NodeKind;
	trust: TrustStore;
	jobs: JobQueue;
	blobs: BlobStore;
	grants?: BlobGrants;
	tools?: Record<string, ToolFn>;
	/** Jobs run at once. */
	concurrency?: number;
	fetch?: typeof fetch;
	log?: (line: string) => void;
	/** Sent in /hello's `status` to a trusted caller (readiness, counts). */
	status?: () => Record<string, unknown>;
	/** How long a job's question waits for the sender's answer before it counts as a no. */
	askTimeoutMs?: number;
}

/**
 * A question nobody answers (the sender's tab closed) would hold the job, and
 * every job queued behind it, forever: after this long it counts as a no.
 */
export const ASK_TIMEOUT_MS = 10 * 60_000;

const CORS_BASE: Record<string, string> = {
	"access-control-allow-methods": "GET, POST, PUT, OPTIONS",
	"access-control-allow-headers": `content-type, range, ${SIG_HEADER}, x-blob-size, x-blob-offset`,
	"access-control-expose-headers": "content-range",
	"access-control-max-age": "600",
	vary: "origin",
};

/**
 * Any page may call a node: what keeps others out is the signature, not the
 * origin (stage 0 found the Hugging Face proxy answers every origin anyway).
 * No credentials, so a browser never attaches cookies.
 */
function cors(req: Request): Record<string, string> {
	return { ...CORS_BASE, "access-control-allow-origin": req.headers.get("origin") ?? "*" };
}

class HttpError extends Error {
	constructor(
		public status: number,
		message: string,
		public extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}

async function readBody(req: Request, limit: number): Promise<Uint8Array> {
	const declared = Number(req.headers.get("content-length") ?? "0");
	if (declared > limit) throw new HttpError(413, "Too large.");
	if (!req.body) return new Uint8Array();
	const bytes = new Uint8Array(await req.arrayBuffer());
	if (bytes.length > limit) throw new HttpError(413, "Too large.");
	return bytes;
}

function parseJson<T>(bytes: Uint8Array): T {
	try {
		return JSON.parse(fromUtf8(bytes)) as T;
	} catch {
		throw new HttpError(400, "The body is not JSON.");
	}
}

function validRef(r: unknown): r is BlobRef {
	const b = r as BlobRef;
	return !!b && typeof b.sha256 === "string" && SHA256_HEX.test(b.sha256) && Number.isSafeInteger(b.size) && b.size >= 0;
}

function provingKey(sha: string, nodeId: string): string {
	return `${sha}.${nodeId}`;
}

/**
 * A number a blob piece is sent with: from the signed query (`?size=…&offset=…`,
 * sent by this version's client), else from its header (`x-blob-size`, sent by
 * the first version's, and not covered by the signature). When both are there
 * they must agree. The header-only form can go once every client sends the query.
 */
function signedNumber(url: URL, name: string, header: string | null): number {
	const query = url.searchParams.get(name);
	if (query === null) return header === null ? Number.NaN : Number(header);
	if (!/^\d{1,15}$/.test(query)) return Number.NaN;
	if (header !== null && Number(header) !== Number(query)) throw new HttpError(400, `x-blob-${name} is not the signed ${name}.`);
	return Number(query);
}

/** Every nl-blob:<sha> in a job's arguments (lib/node-link/blob-args.ts). */
function blobShasIn(value: unknown, out = new Set<string>(), depth = 0): Set<string> {
	if (depth > 64) return out;
	if (typeof value === "string") {
		const m = BLOB_ARG.exec(value);
		if (m) out.add(m[1]);
	} else if (Array.isArray(value)) for (const v of value) blobShasIn(v, out, depth + 1);
	else if (value && typeof value === "object") for (const v of Object.values(value)) blobShasIn(v, out, depth + 1);
	return out;
}

/** An address a node may be reached at: https, or plain http on this computer. */
export function isNodeUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 2048) return false;
	try {
		const u = new URL(value);
		if (u.username || u.password) return false;
		if (u.protocol === "https:") return true;
		return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
	} catch {
		return false;
	}
}

/** Where to reach a paired peer: the addresses it was paired with, the one a job named first when it is one of them. */
function peerUrlsFor(peer: Peer, named: string | undefined): string[] {
	const norm = (u: string) => u.replace(/\/+$/, "");
	const known = peer.urls.map(norm);
	const first = named !== undefined && known.includes(norm(named)) ? [norm(named)] : [];
	return [...new Set([...first, ...known])];
}

export class LinkNode {
	readonly identity: NodeIdentity;
	readonly offers = new PairingOffers();
	readonly grants: BlobGrants;
	private nonces = new NonceCache();
	/** How far each peer got in sending again a blob that is already here (`provePut`): `<sha>.<nodeId>` → bytes. */
	private proving = new Map<string, number>();
	private running = new Map<string, AbortController>();
	private loops: Promise<void>[] = [];
	private stopper: AbortController | null = null;
	private sweeper: ReturnType<typeof setInterval> | null = null;
	private askCounter = 0;

	constructor(readonly opts: LinkNodeOptions) {
		this.identity = opts.identity;
		this.grants = opts.grants ?? new BlobGrants();
	}

	get nodeId(): string {
		return this.identity.nodeId;
	}

	private log(line: string): void {
		this.opts.log?.(`[node ${this.opts.name}] ${line}`);
	}

	// ------------------------------------------------------------ pairing

	/** An invite for a person to open on another machine. `allow`: tools that machine may run here. */
	invite(url: string, allow: string[]): PairingInvite {
		return { v: 1, u: url, n: this.nodeId, c: this.offers.create(allow) };
	}

	/** Joins the node that made `invite`. `allowYou`: tools it may run here. */
	async join(invite: PairingInvite, opts: { allowYou: string[]; urls?: string[] }): Promise<Peer> {
		const client = new NodeClient(this.identity, { nodeId: invite.n, url: invite.u }, this.opts.fetch);
		const body: PairRequest = { code: invite.c, pubkey: this.identity.pubkey, name: this.opts.name, kind: this.opts.kind, allowYou: opts.allowYou, urls: opts.urls };
		const { data } = await client.request<PairResponse>("POST", "/pair", { json: body });
		// The answer must come from the key the link named, or someone else is at that address.
		if (data.nodeId !== invite.n || (await nodeIdOf(data.pubkey)) !== invite.n) throw new Error("The machine at that address is not the one that made the link.");
		const peer: Peer = { nodeId: data.nodeId, pubkey: data.pubkey, name: data.name, kind: data.kind, allow: opts.allowYou, urls: [invite.u], addedAt: Date.now() };
		this.opts.trust.put(peer);
		return peer;
	}

	/** A client for a paired peer, at its first known address unless one is given. */
	client(nodeId: string, url?: string): NodeClient {
		const peer = this.opts.trust.get(nodeId);
		const at = url ?? peer?.urls[0];
		if (!peer || !at) throw new Error("That machine is not paired, or has no address.");
		return new NodeClient(this.identity, { nodeId, url: at }, this.opts.fetch);
	}

	/** Lets `nodeId` fetch a blob of ours, e.g. an input of a job we are about to send it. */
	offer(sha: string, nodeId: string): void {
		this.grants.grant(sha, nodeId);
	}

	// ------------------------------------------------------------ serving

	async handle(req: Request): Promise<Response> {
		const headers = cors(req);
		if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
		try {
			return await this.route(req, headers);
		} catch (err) {
			const status = err instanceof HttpError ? err.status : 500;
			const extra = err instanceof HttpError ? err.extra : {};
			if (status === 500) this.log(`error: ${err instanceof Error ? err.stack : String(err)}`);
			return Response.json({ error: err instanceof Error ? err.message : String(err), ...extra }, { status, headers });
		}
	}

	private async route(req: Request, headers: Record<string, string>): Promise<Response> {
		const url = new URL(req.url);
		const at = url.pathname.indexOf(`${NODE_PATH}/`);
		if (at < 0) throw new HttpError(404, "Not a node address.");
		const path = url.pathname.slice(at + NODE_PATH.length);
		const signedPath = url.pathname.slice(at) + url.search;
		const parts = parseSigHeader(req.headers.get(SIG_HEADER));
		if (!parts) throw new HttpError(401, "Unsigned request.");
		const isBlobPut = req.method === "PUT" && /^\/blobs\/[0-9a-f]{64}$/.test(path);
		const body = await readBody(req, isBlobPut ? MAX_CHUNK_BYTES : MAX_JSON_BYTES);

		if (req.method === "POST" && path === "/pair") return this.pair(req, parts, signedPath, body, headers);

		const peer = this.opts.trust.get(parts.from);
		if (!peer) throw new HttpError(401, "This machine is not paired with the caller.");
		const failure = await verifyRequest({ parts, self: this.nodeId, publicKey: await importPublicKey(peer.pubkey), method: req.method, pathAndQuery: signedPath, body, nonces: this.nonces });
		if (failure) throw new HttpError(401, `Signature refused (${failure}).`);

		const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
		const jobs = this.opts.jobs;

		if (req.method === "GET" && path === "/hello") return json(this.hello(peer));

		if (req.method === "POST" && path === "/jobs") {
			const sub = parseJson<JobSubmit>(body);
			if (!sub || typeof sub.jobId !== "string" || !JOB_ID.test(sub.jobId)) throw new HttpError(400, "jobId must be a ULID.");
			if (typeof sub.tool !== "string" || !sub.args || typeof sub.args !== "object" || Array.isArray(sub.args)) throw new HttpError(400, "A job needs a tool and an args object.");
			if (sub.inputs !== undefined && (!Array.isArray(sub.inputs) || !sub.inputs.every(validRef))) throw new HttpError(400, "inputs must be blob references.");
			if (!toolAllowed(peer.allow, sub.tool)) throw new HttpError(403, `This machine does not run ${sub.tool} for the caller.`);
			if (!this.opts.tools?.[sub.tool]) throw new HttpError(404, `This machine has no ${sub.tool}.`);
			try {
				// Naming a blob in a job gives no right to it: the inputs are checked against the
				// sender's own grants when the job runs (`checkInputs`), never granted here.
				const { job, created } = await jobs.submit(peer.nodeId, { jobId: sub.jobId, tool: sub.tool, args: sub.args, inputs: sub.inputs });
				if (created) this.log(`queued ${job.tool} ${job.jobId} from ${peer.name}`);
				return json(jobs.view(job), created ? 202 : 200);
			} catch (err) {
				if (err instanceof JobConflict) throw new HttpError(409, err.message);
				throw err;
			}
		}

		const jobRoute = /^\/jobs\/([0-9A-Z]{26})(\/cancel|\/answer)?$/.exec(path);
		if (jobRoute) {
			const m = jobRoute;
			const job = jobs.get(m[1]);
			if (!job || job.from !== peer.nodeId) throw new HttpError(404, "No such job.");
			if (req.method === "GET" && !m[2]) {
				const after = Number(url.searchParams.get("after") ?? "0");
				const wait = Math.min(MAX_WAIT_S, Math.max(0, Number(url.searchParams.get("wait") ?? "0")));
				await jobs.waitForChange(job.jobId, Number.isFinite(after) ? after : 0, wait * 1000, req.signal);
				return json(jobs.view(job));
			}
			if (req.method === "POST" && m[2] === "/cancel") {
				jobs.cancel(job.jobId);
				this.running.get(job.jobId)?.abort(new Error("Cancelled."));
				return json(jobs.view(job));
			}
			if (req.method === "POST" && m[2] === "/answer") {
				const a = parseJson<{ askId: number; yes: boolean }>(body);
				if (!jobs.answer(job.jobId, Number(a.askId), a.yes === true)) throw new HttpError(409, "That question is not open.");
				return json(jobs.view(job));
			}
		}

		const blobRoute = /^\/blobs\/([0-9a-f]{64})(\/status)?$/.exec(path);
		if (blobRoute) {
			const m = blobRoute;
			const sha = m[1];
			const blobs = this.opts.blobs;
			if (req.method === "GET" && m[2]) {
				const st = await blobs.stat(sha);
				if (!st) throw new HttpError(404, "No such blob.");
				// A finished blob is only this caller's business once it may read it. Anyone else
				// is told how far it got in sending the same bytes again (`provePut`), or nothing.
				if (st.complete && !this.grants.allows(sha, peer.nodeId)) {
					const proved = this.proving.get(provingKey(sha, peer.nodeId));
					if (proved === undefined) throw new HttpError(404, "No such blob.");
					return json({ size: st.size, received: proved, complete: false });
				}
				return json(st);
			}
			if (req.method === "PUT" && !m[2]) {
				const size = signedNumber(url, "size", req.headers.get("x-blob-size"));
				const offset = signedNumber(url, "offset", req.headers.get("x-blob-offset"));
				if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "x-blob-size and x-blob-offset are needed.");
				try {
					const before = await blobs.stat(sha);
					if (before?.complete && !this.grants.allows(sha, peer.nodeId)) return json(await this.provePut(sha, peer, size, offset, body));
					await blobs.begin(sha, size);
					const st = await blobs.write(sha, offset, body);
					// Only a caller that sent bytes of it is let read it; a piece sent to a blob
					// that was already whole wrote nothing, and the branch above handles that.
					if (body.length > 0 || size === 0) this.grants.grant(sha, peer.nodeId);
					return json(st);
				} catch (err) {
					if (err instanceof BlobOffsetError) throw new HttpError(409, err.message, { received: err.received });
					if (err instanceof BlobHashError) throw new HttpError(422, err.message);
					throw err;
				}
			}
			if (req.method === "GET" && !m[2]) return this.serveBlob(req, sha, peer, headers);
		}

		throw new HttpError(404, "No such route.");
	}

	private async pair(req: Request, parts: NonNullable<ReturnType<typeof parseSigHeader>>, signedPath: string, body: Uint8Array, headers: Record<string, string>): Promise<Response> {
		const p = parseJson<PairRequest>(body);
		if (typeof p.pubkey !== "string" || typeof p.code !== "string" || typeof p.name !== "string") throw new HttpError(400, "Not a pairing request.");
		let key: CryptoKey;
		try {
			if ((await nodeIdOf(p.pubkey)) !== parts.from) throw new Error("mismatch");
			key = await importPublicKey(p.pubkey);
		} catch {
			throw new HttpError(400, "The key does not match the sender.");
		}
		const failure = await verifyRequest({ parts, self: this.nodeId, publicKey: key, method: req.method, pathAndQuery: signedPath, body, nonces: this.nonces });
		if (failure) throw new HttpError(401, `Signature refused (${failure}).`);
		const allow = this.offers.take(p.code);
		if (!allow) throw new HttpError(403, "That pairing link was used already or has run out. Make a new one.");
		// This machine calls these later (to fetch an input): https, or http on this computer only.
		const urls = Array.isArray(p.urls) ? p.urls.filter(isNodeUrl).slice(0, 4) : [];
		this.opts.trust.put({ nodeId: parts.from, pubkey: p.pubkey, name: p.name.slice(0, 80), kind: p.kind, allow, urls, addedAt: Date.now() });
		this.log(`paired with ${p.name}`);
		const res: PairResponse = { nodeId: this.nodeId, pubkey: this.identity.pubkey, name: this.opts.name, kind: this.opts.kind, allow };
		return Response.json(res, { headers });
	}

	private hello(peer: Peer): HelloView {
		const mine = Object.keys(this.opts.tools ?? {});
		return {
			nodeId: this.nodeId,
			pubkey: this.identity.pubkey,
			name: this.opts.name,
			kind: this.opts.kind,
			version: NODE_LINK_VERSION,
			tools: peer.allow.includes(ALL_TOOLS) ? mine : mine.filter((t) => peer.allow.includes(t)),
			...(this.opts.status ? { status: this.opts.status() } : {}),
		};
	}

	/**
	 * Which blobs a peer may read: one it sent us (or proved it holds), one we
	 * offered it, and what its own jobs made. Naming a blob's hash in a job is
	 * not enough: a hash is not a secret, and blobs from every peer share one store.
	 */
	private mayRead(sha: string, peer: Peer): boolean {
		if (this.grants.allows(sha, peer.nodeId)) return true;
		for (const j of this.opts.jobs.list()) {
			if (j.from !== peer.nodeId) continue;
			if (j.result?.outputs?.some((r) => r.sha256 === sha)) return true;
		}
		return false;
	}

	/**
	 * A peer sends a blob that is already here whole, from someone else. It is
	 * not told so: its pieces are compared with the bytes we hold, and once it
	 * has sent every one it may use the blob as its own. Kept in memory: after a
	 * restart it starts again from 0.
	 */
	private async provePut(sha: string, peer: Peer, size: number, offset: number, body: Uint8Array): Promise<{ size: number; received: number; complete: boolean }> {
		const blobs = this.opts.blobs;
		const st = await blobs.stat(sha);
		if (!st) throw new BlobOffsetError(0);
		if (st.size !== size) throw new BlobHashError("This blob was started with another size.");
		const key = provingKey(sha, peer.nodeId);
		const received = this.proving.get(key) ?? 0;
		if (offset !== received) throw new BlobOffsetError(received);
		if (received + body.length > size) throw new BlobHashError("More bytes than the blob's size.");
		const held = body.length ? await blobs.read(sha, received, received + body.length) : new Uint8Array();
		if (held.length !== body.length || held.some((b, i) => b !== body[i])) {
			this.proving.delete(key);
			throw new BlobHashError("The bytes do not match the blob's hash.");
		}
		const now = received + body.length;
		if (now >= size) {
			this.proving.delete(key);
			this.grants.grant(sha, peer.nodeId);
			return { size, received: size, complete: true };
		}
		if (this.proving.size > 1000) this.proving.clear();
		this.proving.set(key, now);
		return { size, received: now, complete: false };
	}

	/** The inputs a job names, and the blobs its arguments name (nl-blob:<sha>), all the sender's own. */
	private async checkInputs(job: StoredJob, signal: AbortSignal): Promise<void> {
		const inputs = job.inputs ?? [];
		for (const ref of inputs) await this.fetchInput(job, ref, signal);
		const listed = new Set(inputs.map((r) => r.sha256));
		for (const sha of blobShasIn(job.args)) {
			if (listed.has(sha)) continue;
			if (!(await this.opts.blobs.stat(sha))?.complete) continue; // not here: the tool finds nothing at that address
			if (!this.mayRead(sha, this.senderOf(job))) throw new Error("An argument names a file this machine did not get from the sender.");
		}
	}

	private senderOf(job: StoredJob): Peer {
		return this.opts.trust.get(job.from) ?? { nodeId: job.from, pubkey: "", name: "", kind: "tab", allow: [], urls: [], addedAt: 0 };
	}

	private async serveBlob(req: Request, sha: string, peer: Peer, headers: Record<string, string>): Promise<Response> {
		const st = await this.opts.blobs.stat(sha);
		if (!st?.complete || !this.mayRead(sha, peer)) throw new HttpError(404, "No such blob.");
		const url = new URL(req.url);
		const range = req.headers.get("range");
		let start = 0;
		let end = st.size;
		// The piece asked for in the signed query (start, end), as this version's client sends it;
		// a client of the first version names it only in the Range header, which the signature does
		// not cover. Both: they must agree. The header-only form can go once every client sends the query.
		const qs = url.searchParams.get("start");
		const qe = url.searchParams.get("end");
		const fromHeader = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
		if (range && !fromHeader) throw new HttpError(416, "Bad range.");
		const headerStart = fromHeader ? Number(fromHeader[1]) : null;
		const headerEnd = fromHeader ? (fromHeader[2] ? Number(fromHeader[2]) + 1 : st.size) : null;
		const ranged = qs !== null || qe !== null || fromHeader !== null;
		if (qs !== null || qe !== null) {
			if (!/^\d{1,15}$/.test(qs ?? "") || !/^\d{1,15}$/.test(qe ?? "")) throw new HttpError(416, "Bad range.");
			start = Number(qs);
			end = Number(qe);
			if (fromHeader && (headerStart !== start || headerEnd !== end)) throw new HttpError(416, "The Range header is not the signed range.");
		} else if (fromHeader) {
			start = headerStart as number;
			end = headerEnd as number;
		}
		if (ranged && (start > end || end > st.size || (start === st.size && st.size > 0))) throw new HttpError(416, "Range outside the blob.");
		if (end - start > MAX_CHUNK_BYTES) throw new HttpError(416, `Ask for at most ${MAX_CHUNK_BYTES} bytes at a time.`);
		const bytes = await this.opts.blobs.read(sha, start, end);
		const h: Record<string, string> = { ...headers, "content-type": "application/octet-stream", "accept-ranges": "bytes" };
		if (ranged) h["content-range"] = `bytes ${start}-${end - 1}/${st.size}`;
		return new Response(bytes as BodyInit, { status: ranged ? 206 : 200, headers: h });
	}

	// ------------------------------------------------------------ running jobs

	/** Starts taking jobs from the queue. */
	start(): void {
		if (this.stopper) return;
		this.stopper = new AbortController();
		const signal = this.stopper.signal;
		this.opts.jobs.sweep();
		this.sweeper = setInterval(() => this.opts.jobs.sweep(), 10_000);
		(this.sweeper as { unref?: () => void }).unref?.();
		for (let i = 0; i < (this.opts.concurrency ?? 1); i++) this.loops.push(this.loop(signal));
	}

	async stop(): Promise<void> {
		this.stopper?.abort();
		for (const c of this.running.values()) c.abort(new Error("The machine is stopping."));
		if (this.sweeper) clearInterval(this.sweeper);
		await Promise.allSettled(this.loops);
		this.loops = [];
		this.stopper = null;
	}

	private async loop(signal: AbortSignal): Promise<void> {
		const tools = this.opts.tools ?? {};
		while (!signal.aborted) {
			const job = this.opts.jobs.claim((t) => !!tools[t]);
			if (!job) {
				await this.opts.jobs.waitForWork(5000, signal);
				continue;
			}
			await this.run(job, tools[job.tool]);
		}
	}

	private async run(job: StoredJob, tool: ToolFn): Promise<void> {
		const jobs = this.opts.jobs;
		const ctl = new AbortController();
		this.running.set(job.jobId, ctl);
		const beat = setInterval(() => jobs.heartbeat(job.jobId), 20_000);
		(beat as { unref?: () => void }).unref?.();
		this.log(`running ${job.tool} ${job.jobId} (attempt ${job.attempts})`);
		let result: JobResult;
		try {
			const inputs = job.inputs ?? [];
			await this.checkInputs(job, ctl.signal);
			const outputs: BlobRef[] = [];
			const ctx: ToolContext = {
				jobId: job.jobId,
				from: job.from,
				args: job.args,
				inputs,
				readInput: (ref, start = 0, end = ref.size) => this.opts.blobs.read(ref.sha256, start, end),
				progress: (progress, message) => jobs.update(job.jobId, { progress, message }),
				ask: (text, data) => this.ask(job, text, data, ctl.signal),
				putOutput: async (bytes, mime) => {
					const sha = await this.opts.blobs.putWhole(bytes);
					this.grants.grant(sha, job.from);
					const ref: BlobRef = { sha256: sha, size: bytes.length, mime };
					outputs.push(ref);
					return ref;
				},
				signal: ctl.signal,
			};
			const value = await tool(ctx);
			result = { ok: true, value, outputs };
		} catch (err) {
			result = { ok: false, error: err instanceof Error ? err.message : String(err) };
		} finally {
			clearInterval(beat);
			this.running.delete(job.jobId);
		}
		jobs.finish(job.jobId, result);
		this.log(`${result.ok ? "done" : `failed (${result.error})`} ${job.tool} ${job.jobId}`);
	}

	/**
	 * Makes sure an input is here and the sender's to use: pushed to us by the
	 * sender, made by one of its jobs, or fetched from a node that has it. A blob
	 * that is here from someone else is used only when a node in `at` vouches for
	 * it by serving it to us.
	 *
	 * A node in `at` is called at the addresses it was paired with, never at an
	 * address the job names: otherwise a job could make this machine send
	 * requests anywhere its network reaches.
	 */
	private async fetchInput(job: StoredJob, ref: BlobRef, signal: AbortSignal): Promise<void> {
		const here = (await this.opts.blobs.stat(ref.sha256))?.complete === true;
		if (here && this.mayRead(ref.sha256, this.senderOf(job))) return;
		const tried: string[] = [];
		for (const addr of ref.at ?? []) {
			const peer = this.opts.trust.get(addr.nodeId);
			if (!peer) continue;
			const urls = peerUrlsFor(peer, addr.url);
			if (!urls.length) tried.push(`${peer.name || addr.nodeId} has no address this machine was paired with`);
			for (const url of urls) {
				try {
					const client = new NodeClient(this.identity, { nodeId: peer.nodeId, url }, this.opts.fetch);
					if (here) {
						// Here already: the node only has to show it would give it to us.
						if (!(await client.blobStatus(ref.sha256))?.complete) throw new Error("that machine does not offer it");
					} else {
						this.opts.jobs.update(job.jobId, { message: `Fetching an input (${Math.round(ref.size / 1e6)} MB).` });
						await client.pullBlob(ref.sha256, ref.size, this.opts.blobs, {
							signal,
							onProgress: (done, total) => this.opts.jobs.update(job.jobId, { message: `Fetching an input: ${Math.round((100 * done) / total)}%.` }),
						});
					}
					this.grants.grant(ref.sha256, job.from);
					return;
				} catch (err) {
					tried.push(err instanceof Error ? err.message : String(err));
				}
			}
		}
		throw new Error(`An input is not here and could not be fetched${tried.length ? `: ${tried.join("; ")}` : "."}`);
	}

	private async ask(job: StoredJob, text: string, data: unknown, signal: AbortSignal): Promise<boolean> {
		const askId = ++this.askCounter;
		const jobs = this.opts.jobs;
		jobs.update(job.jobId, { ask: { askId, text, data } });
		const until = Date.now() + (this.opts.askTimeoutMs ?? ASK_TIMEOUT_MS);
		for (;;) {
			if (signal.aborted) throw signal.reason ?? new Error("Cancelled.");
			const j = jobs.get(job.jobId);
			if (j?.answer?.askId === askId) return j.answer.yes;
			const left = until - Date.now();
			if (left <= 0) {
				if (j?.ask?.askId === askId) jobs.update(job.jobId, { ask: undefined });
				this.opts.log?.(`job ${job.jobId}: no answer to "${text.slice(0, 80)}" in time; taken as no`);
				return false;
			}
			await jobs.waitForChange(job.jobId, j?.version ?? 0, Math.min(30_000, left), signal);
		}
	}
}
