/**
 * The owner's Hugging Face bucket through their sign-in (no secrets to paste):
 * sign-in asks for write-repos (auth.ts), which writes into a bucket of theirs
 * but cannot create one, so the page lists their buckets and they pick one, or
 * make one at huggingface.co/new-bucket first.
 *
 * Writes go through Hugging Face's own JavaScript library (@huggingface/hub,
 * MIT; buckets take Xet uploads only). The image installs it outside the
 * bundle (Dockerfile, AE_HF_HUB_PATH), so it is imported at run time. Reads
 * (downloads, the job list) are plain GETs of /buckets/<id>/resolve/<path>.
 *
 * The token comes from `token()`: the newest grant of the owner's sign-in.
 * After a restart there is none until the owner opens the page again; saving
 * then waits (the file shows why) and "Save again" finishes it.
 */

import fs from "node:fs";
import type { BucketStatus, SpaceBucket } from "./bucket";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

interface HubLib {
	uploadFile(params: { repo: { type: "bucket"; name: string }; accessToken: string; file: { path: string; content: Blob }; hubUrl?: string }): Promise<unknown>;
}

const HUB = "https://huggingface.co";
const HISTORY = ".action-editor/space-jobs.json";
const WRITE_CHECK = ".action-editor/write-check";
export const NEW_BUCKET_URL = "https://huggingface.co/new-bucket";

let hubLib: Promise<HubLib> | null = null;
function loadHub(): Promise<HubLib> {
	hubLib ??= import(/* @vite-ignore */ process.env.AE_HF_HUB_PATH || "@huggingface/hub").then((m) => m as HubLib);
	return hubLib;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;

/** "owner/name" when it is a plain bucket id, else null. */
export function bucketId(raw: string): string | null {
	const [ns, name, ...rest] = raw.trim().split("/");
	if (rest.length || !ns || !name || !NAME.test(ns) || !NAME.test(name) || raw.includes("--") || raw.includes("..")) return null;
	return `${ns}/${name}`;
}

/** The signed-in user's buckets, sorted. */
export async function listBuckets(token: string, user: string, doFetch: FetchLike = (i, init) => fetch(i, init)): Promise<string[]> {
	const r = await doFetch(`${HUB}/api/buckets/${encodeURIComponent(user)}`, { headers: { authorization: `Bearer ${token}` } });
	if (r.status === 401) throw new Error("Your Hugging Face sign-in has ended. Sign in again.");
	if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for your buckets.`);
	const items = (await r.json()) as { id?: string }[];
	return items
		.map((b) => String(b.id ?? ""))
		.filter(Boolean)
		.sort();
}

export class HubBucket implements SpaceBucket {
	private current: BucketStatus;

	constructor(
		readonly id: string,
		private readonly token: () => string | null,
		private readonly log: (line: string) => void,
		private readonly opts: { fetch?: FetchLike; hub?: () => Promise<HubLib> } = {},
	) {
		this.current = { state: "checking", label: id };
	}

	status(): BucketStatus {
		return this.current;
	}

	ready(): boolean {
		return this.current.state === "ready";
	}

	private doFetch(url: string, init: RequestInit = {}): Promise<Response> {
		return (this.opts.fetch ?? ((i, x) => fetch(i, x)))(url, init);
	}

	private needToken(): string {
		const t = this.token();
		if (!t) throw new Error("Open this page and sign in again: the Space needs your sign-in to save to your bucket (a restart forgets it).");
		return t;
	}

	private async upload(path: string, content: Blob): Promise<void> {
		const hub = await (this.opts.hub ?? loadHub)();
		try {
			await hub.uploadFile({ repo: { type: "bucket", name: this.id }, accessToken: this.needToken(), file: { path, content } });
		} catch (e) {
			const m = e instanceof Error ? e.message : String(e);
			if (/\b401\b|unauthori[sz]ed|invalid credentials/i.test(m)) throw new Error("Your Hugging Face sign-in has ended. Sign in again on this page.");
			if (/\b403\b|forbidden|permission/i.test(m)) throw new Error(`Your sign-in may not write to ${this.id}. Pick a bucket of your own.`);
			if (/\b404\b|not found/i.test(m)) throw new Error(`Hugging Face has no bucket ${this.id}. Make it at huggingface.co/new-bucket.`);
			throw e;
		}
	}

	/** The bucket is there and a small write goes through. */
	async check(): Promise<BucketStatus> {
		this.current = { state: "checking", label: this.id };
		try {
			const token = this.needToken();
			const r = await this.doFetch(`${HUB}/api/buckets/${this.id}`, { headers: { authorization: `Bearer ${token}` } });
			if (r.status === 404) throw new Error(`Hugging Face has no bucket ${this.id}. Make it at huggingface.co/new-bucket, then pick it here.`);
			if (r.status === 401) throw new Error("Your Hugging Face sign-in has ended. Sign in again.");
			if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for ${this.id}.`);
			await this.upload(WRITE_CHECK, new Blob([new Date().toISOString()], { type: "text/plain" }));
			this.current = { state: "ready", label: this.id };
			this.log(`panel: saving results to the Hugging Face bucket ${this.id} (sign-in)`);
		} catch (e) {
			this.current = { state: "error", label: this.id, error: e instanceof Error ? e.message : String(e) };
			this.log(`panel: the Hugging Face bucket ${this.id} cannot be written: ${this.current.error}`);
		}
		return this.current;
	}

	async save(name: string, size: number, mime: string, body: AsyncIterable<Uint8Array>, filePath?: string): Promise<string> {
		if (!this.ready()) throw new Error("No bucket is ready.");
		let content: Blob;
		if (filePath && typeof fs.openAsBlob === "function") content = await fs.openAsBlob(filePath, { type: mime });
		else {
			const parts: Uint8Array[] = [];
			for await (const c of body) parts.push(c);
			content = new Blob(parts as BlobPart[], { type: mime });
		}
		if (content.size !== size) throw new Error(`The file is ${content.size} bytes, not ${size}.`);
		await this.upload(name, content);
		return name;
	}

	async open(key: string): Promise<{ response: Response }> {
		const r = await this.doFetch(`${HUB}/buckets/${this.id}/resolve/${encodeURIComponent(key)}`, { headers: { authorization: `Bearer ${this.needToken()}` } });
		if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for that file.`);
		return { response: r };
	}

	loadHistory<T>(): Promise<T | null> {
		return this.loadAt<T>(HISTORY);
	}

	saveHistory(data: unknown): Promise<void> {
		return this.saveAt(HISTORY, data);
	}

	loadJson<T>(name: string): Promise<T | null> {
		return this.loadAt<T>(`.action-editor/${name}`);
	}

	saveJson(name: string, data: unknown): Promise<void> {
		return this.saveAt(`.action-editor/${name}`, data);
	}

	private async loadAt<T>(rel: string): Promise<T | null> {
		const token = this.token();
		if (!token) return null;
		const r = await this.doFetch(`${HUB}/buckets/${this.id}/resolve/${encodeURIComponent(rel)}`, { headers: { authorization: `Bearer ${token}` } });
		if (r.status === 404 || r.status === 403) return null;
		if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for ${rel}.`);
		return (await r.json()) as T;
	}

	private async saveAt(rel: string, data: unknown): Promise<void> {
		if (!this.token()) return;
		await this.upload(rel, new Blob([JSON.stringify(data)], { type: "application/json" }));
	}
}
