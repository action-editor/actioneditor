/**
 * Calling one peer: signed requests, jobs, and blobs moved in pieces that
 * resume after a cut.
 */

import { utf8 } from "./bytes";
import type { NodeIdentity } from "./identity";
import {
	BLOB_CHUNK_BYTES,
	type BlobStatus,
	type HelloView,
	isFinished,
	type JobSubmit,
	type JobView,
	MAX_WAIT_S,
	NODE_PATH,
	type NodeAddress,
	type NodeError,
	SIG_HEADER,
} from "./protocol";
import { signRequest } from "./sign";
import type { BlobStore } from "./stores";

export class NodeLinkError extends Error {
	constructor(
		public status: number,
		message: string,
		public received?: number,
	) {
		super(message);
	}
}

export interface TransferOptions {
	chunkBytes?: number;
	/** Network failures in a row before giving up. */
	retries?: number;
	backoffMs?: number;
	onProgress?: (done: number, total: number) => void;
	signal?: AbortSignal;
}

type Fetch = typeof fetch;

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(signal.reason);
		});
	});

/** A cut connection, a timeout, a proxy hiccup: worth trying again. */
function isRetryable(err: unknown): boolean {
	if (err instanceof NodeLinkError) return err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504 || err.status === 0;
	return err instanceof TypeError || (err instanceof Error && /fetch failed|socket|ECONN|terminated|network/i.test(err.message));
}

export class NodeClient {
	readonly base: string;

	constructor(
		private self: NodeIdentity,
		readonly peer: NodeAddress,
		private fetchImpl: Fetch = (...a) => fetch(...a),
	) {
		this.base = peer.url.replace(/\/+$/, "");
	}

	/** One signed request. JSON in and out unless `raw` bytes are sent or `binary` asked for. */
	async request<T = unknown>(
		method: string,
		path: string,
		opts: { json?: unknown; raw?: Uint8Array; headers?: Record<string, string>; binary?: boolean; signal?: AbortSignal } = {},
	): Promise<{ status: number; data: T; headers: Headers }> {
		const body = opts.raw ?? (opts.json !== undefined ? utf8(JSON.stringify(opts.json)) : null);
		const sig = await signRequest(this.self, this.peer.nodeId, method, NODE_PATH + path, body);
		const headers: Record<string, string> = { [SIG_HEADER]: sig, ...opts.headers };
		if (opts.json !== undefined) headers["content-type"] = "application/json";
		if (opts.raw) headers["content-type"] = "application/octet-stream";
		const res = await this.fetchImpl(this.base + NODE_PATH + path, { method, headers, body: body ? (body as BodyInit) : undefined, signal: opts.signal });
		if (!res.ok) {
			let err: NodeError = { error: `${res.status} ${res.statusText}` };
			try {
				err = (await res.json()) as NodeError;
			} catch {}
			throw new NodeLinkError(res.status, err.error, err.received);
		}
		const data = (opts.binary ? new Uint8Array(await res.arrayBuffer()) : res.status === 204 ? null : await res.json()) as T;
		return { status: res.status, data, headers: res.headers };
	}

	async hello(): Promise<HelloView> {
		return (await this.request<HelloView>("GET", "/hello")).data;
	}

	async submit(job: JobSubmit, signal?: AbortSignal): Promise<JobView> {
		return (await this.request<JobView>("POST", "/jobs", { json: job, signal })).data;
	}

	/** The job, once its version passes `after` or `waitS` seconds go by. */
	async job(jobId: string, after = 0, waitS = MAX_WAIT_S, signal?: AbortSignal): Promise<JobView> {
		return (await this.request<JobView>("GET", `/jobs/${jobId}?after=${after}&wait=${waitS}`, { signal })).data;
	}

	/** Long-polls until the job finishes. Network cuts are retried; the job keeps running on the peer meanwhile. */
	async waitDone(jobId: string, opts: { onChange?: (v: JobView) => void; signal?: AbortSignal; retries?: number; backoffMs?: number } = {}): Promise<JobView> {
		let after = 0;
		let fails = 0;
		for (;;) {
			try {
				const v = await this.job(jobId, after, MAX_WAIT_S, opts.signal);
				fails = 0;
				if (v.version > after) {
					after = v.version;
					opts.onChange?.(v);
				}
				if (isFinished(v.state)) return v;
			} catch (err) {
				if (!isRetryable(err) || ++fails > (opts.retries ?? 20)) throw err;
				await sleep(Math.min(30_000, (opts.backoffMs ?? 500) * 2 ** (fails - 1)), opts.signal);
			}
		}
	}

	async cancel(jobId: string): Promise<JobView> {
		return (await this.request<JobView>("POST", `/jobs/${jobId}/cancel`, { json: {} })).data;
	}

	async answer(jobId: string, askId: number, yes: boolean): Promise<JobView> {
		return (await this.request<JobView>("POST", `/jobs/${jobId}/answer`, { json: { askId, yes } })).data;
	}

	async blobStatus(sha: string): Promise<BlobStatus | null> {
		try {
			return (await this.request<BlobStatus>("GET", `/blobs/${sha}/status`)).data;
		} catch (err) {
			if (err instanceof NodeLinkError && err.status === 404) return null;
			throw err;
		}
	}

	/**
	 * Sends a blob in pieces. After a cut it asks the peer how much arrived and
	 * carries on from there, so nothing already received is sent again.
	 */
	async pushBlob(sha: string, size: number, read: (start: number, end: number) => Promise<Uint8Array>, opts: TransferOptions = {}): Promise<void> {
		const chunk = opts.chunkBytes ?? BLOB_CHUNK_BYTES;
		let fails = 0;
		let offset: number | null = null;
		for (;;) {
			try {
				if (offset === null) {
					const st = await this.blobStatus(sha);
					if (st?.complete) {
						opts.onProgress?.(size, size);
						return;
					}
					offset = st?.received ?? 0;
				}
				const end = Math.min(size, offset + chunk);
				const piece = await read(offset, end);
				// The size and offset go in the signed query as well as the headers a node of the first
				// version reads (lib/node-link/node.ts, signedNumber): the signature covers no header.
				const { data }: { data: BlobStatus } = await this.request<BlobStatus>("PUT", `/blobs/${sha}?size=${size}&offset=${offset}`, {
					raw: piece,
					headers: { "x-blob-size": String(size), "x-blob-offset": String(offset) },
					signal: opts.signal,
				});
				fails = 0;
				offset = data.received;
				opts.onProgress?.(offset, size);
				if (data.complete) return;
			} catch (err) {
				if (err instanceof NodeLinkError && err.status === 409 && err.received !== undefined) {
					offset = err.received;
					continue;
				}
				if (!isRetryable(err) || ++fails > (opts.retries ?? 8)) throw err;
				offset = null;
				await sleep(Math.min(30_000, (opts.backoffMs ?? 500) * 2 ** (fails - 1)), opts.signal);
			}
		}
	}

	/** Fetches a blob into `store` in ranged pieces, resuming from what the store already holds. */
	async pullBlob(sha: string, size: number, store: BlobStore, opts: TransferOptions = {}): Promise<void> {
		const chunk = opts.chunkBytes ?? BLOB_CHUNK_BYTES;
		let fails = 0;
		let st = await store.begin(sha, size);
		while (!st.complete) {
			try {
				const end = Math.min(size, st.received + chunk);
				// The piece in the signed query too: the Range header alone is not signed (node.ts, serveBlob).
				const { data } = await this.request<Uint8Array>("GET", `/blobs/${sha}?start=${st.received}&end=${end}`, {
					headers: { range: `bytes=${st.received}-${end - 1}` },
					binary: true,
					signal: opts.signal,
				});
				if (data.length !== end - st.received) throw new NodeLinkError(0, `Short piece: ${data.length} of ${end - st.received} bytes.`);
				st = await store.write(sha, st.received, data);
				fails = 0;
				opts.onProgress?.(st.received, size);
			} catch (err) {
				if (!isRetryable(err) || ++fails > (opts.retries ?? 8)) throw err;
				await sleep(Math.min(30_000, (opts.backoffMs ?? 500) * 2 ** (fails - 1)), opts.signal);
				st = (await store.stat(sha)) ?? (await store.begin(sha, size));
			}
		}
	}
}
