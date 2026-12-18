/**
 * The owner's own Hugging Face bucket, for the control page: every file a form
 * makes is saved there, and so is the list of recent jobs, so nothing is lost
 * when the Space restarts (a free Space's disk is wiped on every restart).
 *
 * Hugging Face's sign-in gives no permission for buckets, so the owner adds
 * S3 keys made from one of their write tokens as Space secrets:
 *
 *   AE_HF_BUCKET                 the bucket: my-videos, owner/my-videos or its
 *                                huggingface.co/buckets/... address (a folder in
 *                                the address is used)
 *   AE_HF_BUCKET_FOLDER          optional folder inside it
 *   AE_HF_S3_ACCESS_KEY_ID       HFAK..., from huggingface.co/settings/tokens,
 *   AE_HF_S3_SECRET_ACCESS_KEY   a write token's "Generate S3 credentials"
 *
 * Only Hugging Face's S3-compatible endpoint is asked (s3.hf.co, path form:
 * s3.hf.co/<owner>/<bucket>/<key>), signed with lib/storage/providers/sigv4.ts.
 * Files go up through a presigned PUT streamed from the Space's blob store, so a
 * big export never sits in memory. The bucket must exist (huggingface.co/new-bucket).
 */

import https from "node:https";
import { type AwsKeys, awsKeyPath, presignAwsUrl, signAwsRequest } from "../../../../lib/storage/providers/sigv4";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const HF_S3_HOST = "s3.hf.co";
const HF_S3_REGION = "us-east-1";
const PRESIGN_SECONDS = 3600;
/** The marker written and removed to prove the bucket can be written. */
const WRITE_CHECK = ".action-editor-write-check";

interface Place {
	namespace: string;
	bucket: string;
	/** "" or a folder ending in "/". */
	prefix: string;
}

export type BucketStatus =
	| { state: "off" }
	| { state: "checking"; label: string }
	| { state: "ready"; label: string }
	| { state: "error"; label: string | null; error: string };

/** Sends a presigned PUT with a known length; resolves on 2xx, else rejects with the reply. */
export type PutFn = (url: string, headers: Record<string, string>, size: number, body: AsyncIterable<Uint8Array>) => Promise<void>;

const HISTORY = ".action-editor/space-jobs.json";

/** What the page needs of a bucket: this S3-keys one, or the sign-in one (hub-bucket.ts). */
export interface SpaceBucket {
	status(): BucketStatus;
	ready(): boolean;
	check(): Promise<BucketStatus>;
	/** `filePath`, when given, is the same bytes on disk (read lazily where it helps). */
	save(name: string, size: number, mime: string, body: AsyncIterable<Uint8Array>, filePath?: string): Promise<string>;
	/** A saved file: an address to send the browser to, or the response to pass on. */
	open(key: string): Promise<{ redirect: string } | { response: Response }>;
	loadHistory<T>(): Promise<T | null>;
	saveHistory(data: unknown): Promise<void>;
	/** A small JSON file under .action-editor/ (MCP keys); null when there is none. */
	loadJson<T>(name: string): Promise<T | null>;
	saveJson(name: string, data: unknown): Promise<void>;
}

export class PanelBucket implements SpaceBucket {
	private place: Place | null = null;
	private keys: AwsKeys | null = null;
	private current: BucketStatus = { state: "off" };
	private readonly doFetch: FetchLike;
	private readonly put: PutFn;

	constructor(
		env: Record<string, string | undefined>,
		private readonly log: (line: string) => void,
		opts: { fetch?: FetchLike; put?: PutFn } = {},
	) {
		this.doFetch = opts.fetch ?? ((i, init) => fetch(i, init));
		this.put = opts.put ?? httpsPut;
		const bucket = (env.AE_HF_BUCKET ?? "").trim();
		if (!bucket) return;
		const keyId = (env.AE_HF_S3_ACCESS_KEY_ID ?? "").trim();
		const secret = (env.AE_HF_S3_SECRET_ACCESS_KEY ?? "").trim();
		let label: string | null = null;
		try {
			this.place = parsePlace(bucket, env.AE_HF_BUCKET_FOLDER ?? "", env.HF_SPACE_OWNER ?? env.SPACE_AUTHOR_NAME ?? "");
			label = `${this.place.namespace}/${this.place.bucket}${this.place.prefix ? `/${this.place.prefix.replace(/\/$/, "")}` : ""}`;
		} catch (e) {
			this.current = { state: "error", label, error: message(e) };
			return;
		}
		if (!keyId || !secret) {
			this.current = {
				state: "error",
				label,
				error: "Add the bucket's S3 keys as the Space secrets AE_HF_S3_ACCESS_KEY_ID and AE_HF_S3_SECRET_ACCESS_KEY, then restart the Space.",
			};
			return;
		}
		if (keyId.startsWith("hf_")) {
			this.current = {
				state: "error",
				label,
				error: "AE_HF_S3_ACCESS_KEY_ID holds an access token. At huggingface.co/settings/tokens, open a write token's menu, choose Generate S3 credentials, and use those keys.",
			};
			return;
		}
		this.keys = { accessKeyId: keyId, secretAccessKey: secret };
		this.current = { state: "checking", label };
	}

	status(): BucketStatus {
		return this.current;
	}

	/** Set up with S3-key secrets (then the page offers no bucket picker). */
	configured(): boolean {
		return this.current.state !== "off";
	}

	async open(key: string): Promise<{ redirect: string }> {
		return { redirect: await this.readUrl(key) };
	}

	/** Set up and proved writable. */
	ready(): boolean {
		return this.current.state === "ready";
	}

	/** A test write, once at start (and again when the owner asks). */
	async check(): Promise<BucketStatus> {
		if (!this.keys || !this.place) return this.current;
		const label = this.current.state === "off" ? "" : (this.current.label ?? "");
		this.current = { state: "checking", label };
		try {
			const key = `${this.place.prefix}${WRITE_CHECK}`;
			const put = await this.signed("PUT", key, new Uint8Array(0), "text/plain");
			if (!put.ok) await refuse(put, this.place);
			await put.body?.cancel().catch(() => {});
			await this.signed("DELETE", key)
				.then((d) => d.body?.cancel())
				.catch(() => {});
			this.current = { state: "ready", label };
			this.log(`panel: saving results to the Hugging Face bucket ${label}`);
		} catch (e) {
			this.current = { state: "error", label, error: message(e) };
			this.log(`panel: the Hugging Face bucket ${label} cannot be written: ${message(e)}`);
		}
		return this.current;
	}

	/** Puts one file in the bucket under `name` (a path inside the chosen folder). Returns its key. */
	async save(name: string, size: number, mime: string, body: AsyncIterable<Uint8Array>): Promise<string> {
		if (!this.keys || !this.place || !this.ready()) throw new Error("No bucket is ready.");
		const key = `${this.place.prefix}${name}`;
		const url = await presignAwsUrl(this.keys, { method: "PUT", host: HF_S3_HOST, path: this.path(key), region: HF_S3_REGION, expiresIn: PRESIGN_SECONDS });
		await this.put(url, { "Content-Type": mime }, size, body);
		return key;
	}

	/** An address that downloads a saved file for the next hour. */
	async readUrl(key: string): Promise<string> {
		if (!this.keys || !this.place) throw new Error("No bucket is set up.");
		return presignAwsUrl(this.keys, { method: "GET", host: HF_S3_HOST, path: this.path(key), region: HF_S3_REGION, expiresIn: PRESIGN_SECONDS });
	}

	/** The job list kept in the bucket, or null when there is none yet. */
	async loadHistory<T>(): Promise<T | null> {
		return this.loadAt<T>(HISTORY);
	}

	async saveHistory(data: unknown): Promise<void> {
		await this.saveAt(HISTORY, data);
	}

	loadJson<T>(name: string): Promise<T | null> {
		return this.loadAt<T>(`.action-editor/${name}`);
	}

	saveJson(name: string, data: unknown): Promise<void> {
		return this.saveAt(`.action-editor/${name}`, data);
	}

	private async loadAt<T>(rel: string): Promise<T | null> {
		if (!this.keys || !this.place) return null;
		const url = await this.readUrl(`${this.place.prefix}${rel}`);
		const r = await this.doFetch(url, {});
		if (r.status === 404 || r.status === 403) return null;
		if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for ${rel}.`);
		return (await r.json()) as T;
	}

	private async saveAt(rel: string, data: unknown): Promise<void> {
		if (!this.keys || !this.place) return;
		const put = await this.signed("PUT", `${this.place.prefix}${rel}`, new TextEncoder().encode(JSON.stringify(data)), "application/json");
		if (!put.ok) await refuse(put, this.place);
		await put.body?.cancel().catch(() => {});
	}

	private path(key: string): string {
		const p = this.place as Place;
		return `/${p.namespace}/${p.bucket}/${awsKeyPath(key)}`;
	}

	/** A signed request with the body in hand (small: the write check and the job list). */
	private async signed(method: "PUT" | "DELETE", key: string, body?: Uint8Array, contentType?: string): Promise<Response> {
		const signed = await signAwsRequest(this.keys as AwsKeys, {
			method,
			host: HF_S3_HOST,
			path: this.path(key),
			region: HF_S3_REGION,
			service: "s3",
			body: body !== undefined,
			headers: contentType ? { "content-type": contentType } : undefined,
		});
		return this.doFetch(signed.url, { method, headers: signed.headers, body: body as BodyInit | undefined });
	}
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const validName = (n: string) => NAME.test(n) && !n.includes("--") && !n.includes("..");

/** "" or "a/b/": plain folder names, no "." or ".." parts, no control characters. */
function cleanFolder(raw: string): string {
	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw new Error("That folder path cannot be used. Use plain folder names separated by /.");
	}
	const parts = decoded.replace(/\\/g, "/").split("/").filter(Boolean);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
	if (parts.some((p) => p === "." || p === ".." || p.length > 255 || /[\u0000-\u001f\u007f]/.test(p))) {
		throw new Error("That folder path cannot be used. Use plain folder names separated by /.");
	}
	return parts.length ? `${parts.join("/")}/` : "";
}

/**
 * The bucket from AE_HF_BUCKET: "my-videos" (the Space owner's), "owner/my-videos",
 * or an address: huggingface.co/buckets/<owner>/<name>[/tree/<folder>] or
 * hf://buckets/<owner>/<name>[/<folder>]. A typed AE_HF_BUCKET_FOLDER wins over
 * a folder in the address.
 */
export function parsePlace(raw: string, folder: string, spaceOwner: string): Place {
	let namespace = "";
	let bucket = raw.trim();
	let fromLink = "";
	const link =
		/^hf:\/\/buckets\/([^/]+)\/([^/]+)(?:\/(.*))?$/i.exec(bucket) ??
		/^https:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/buckets\/([^/?#]+)\/([^/?#]+)(?:\/(?:tree|resolve))?(?:\/([^?#]*))?/i.exec(bucket);
	if (bucket.includes("://")) {
		if (!link) throw new Error("AE_HF_BUCKET is not a Hugging Face bucket address (huggingface.co/buckets/<owner>/<name>).");
		[, namespace, bucket] = link;
		fromLink = link[3] ?? "";
	} else if (bucket.includes("/")) {
		const [owner, name, ...rest] = bucket.split("/");
		if (rest.length) throw new Error("Enter AE_HF_BUCKET as the bucket's name, or as owner/name.");
		namespace = owner;
		bucket = name;
	}
	namespace ||= spaceOwner;
	if (!namespace) throw new Error("Name the bucket as owner/name in AE_HF_BUCKET.");
	if (!validName(bucket) || !validName(namespace)) throw new Error("AE_HF_BUCKET should be the bucket's name, such as my-videos, or owner/my-videos.");
	const prefix = cleanFolder(folder.trim() || fromLink);
	if (prefix.length > 700) throw new Error("That folder path is too long.");
	return { namespace, bucket, prefix };
}

async function refuse(res: Response, at: Place): Promise<never> {
	const text = await res.text().catch(() => "");
	const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? "";
	const where = `${at.namespace}/${at.bucket}`;
	if (res.status === 404 || code === "NoSuchBucket") throw new Error(`Hugging Face has no bucket ${where}. Make it at huggingface.co/new-bucket, then restart the Space.`);
	if (res.status === 403) {
		if (code === "SignatureDoesNotMatch" || code === "InvalidAccessKeyId") throw new Error("Hugging Face does not accept these S3 keys. Make new ones from a write token and update the secrets.");
		throw new Error(`These S3 keys may not write to ${where}. Use keys made from a write token, for a bucket you or your organization own.`);
	}
	if (/quota|storage limit/i.test(text)) throw new Error("Your Hugging Face storage is full.");
	throw new Error(`Hugging Face refused the write (${res.status}${code ? ` ${code}` : ""}).`);
}

/** A path part made safe: no slashes, no control characters, not empty. */
export function bucketSafe(s: string): string {
	const out = s
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
		.replace(/[\u0000-\u001f\u007f\\/]+/g, "_")
		.replace(/^\.+/, "_")
		.trim()
		.slice(0, 180);
	return out || "file";
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

const httpsPut: PutFn = (url, headers, size, body) =>
	new Promise((resolve, reject) => {
		const req = https.request(url, { method: "PUT", headers: { ...headers, "content-length": String(size) } }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (c: Buffer) => parts.push(c));
			res.on("end", () => {
				const status = res.statusCode ?? 0;
				if (status >= 200 && status < 300) return resolve();
				const text = Buffer.concat(parts).toString("utf8");
				const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? "";
				if (status === 404 || code === "NoSuchBucket") return reject(new Error("Hugging Face has no such bucket. Make it at huggingface.co/new-bucket."));
				if (status === 403) return reject(new Error(`Hugging Face refused the upload${code ? ` (${code})` : ""}: check the S3 keys come from a write token.`));
				if (/quota|storage limit/i.test(text)) return reject(new Error("Your Hugging Face storage is full."));
				reject(new Error(`Hugging Face refused the upload (${status}${code ? ` ${code}` : ""}).`));
			});
			res.on("error", reject);
		});
		req.on("error", reject);
		(async () => {
			for await (const chunk of body) if (!req.write(Buffer.from(chunk))) await new Promise((r) => req.once("drain", r));
			req.end();
		})().catch((e) => req.destroy(e instanceof Error ? e : new Error(String(e))));
	});
