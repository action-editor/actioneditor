/**
 * Writing to a person's own Hugging Face bucket: uploads and what
 * is made for them go in a bucket and folder they chose, with the S3 keys of
 * their Hugging Face connection, over Hugging Face's S3-compatible endpoint.
 *
 * - A tab or a box uploads through a presigned PUT, so it never sees a key.
 *   Hugging Face's endpoint answers any site's page (CORS), so nothing needs
 *   setting up on the bucket.
 * - The server writes bytes it already holds with a signed PUT.
 * - A written file is read through a presigned GET that works for an hour.
 *   It redirects to Hugging Face's CDN, which serves ranges, so a video plays
 *   and seeks in place.
 *
 * A location is { namespace, bucket, prefix }; a ref is { namespace, bucket,
 * key }. A file of the same name is replaced, as on S3. The bucket must exist:
 * the person makes it at huggingface.co/new-bucket (S3's CreateBucket is not
 * offered here). Only s3.hf.co is asked, in its path form.
 *
 * Browser-safe like reader.ts (plain fetch, lib/storage/providers/sigv4.ts).
 */

import { awsKeyPath, presignAwsUrl, signAwsRequest } from "@/lib/storage/providers/sigv4";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { cleanHuggingFacePath, HF_S3_HOST, HF_S3_REGION, parseHuggingFaceLink, validHuggingFaceName } from "./reader";

const UPLOAD_SECONDS = 3600;
const READ_SECONDS = 3600;
/** The marker written and removed to prove a folder can be written. */
const WRITE_CHECK = ".action-editor-write-check";

type Keys = NonNullable<WriterCredentials["huggingface"]>;

function keysOf(creds: WriterCredentials): Keys {
	if (!creds.huggingface) {
		throw new StorageConnectError("needs_reconnect", "Writing to Hugging Face needs your Hugging Face connection. Connect it again in Settings.");
	}
	return creds.huggingface;
}

/** "" or a folder path ending in "/". Null when it cannot be used. */
function cleanPrefix(raw: string): string | null {
	const path = cleanHuggingFacePath(raw.trim().replace(/^\/+/, ""));
	if (path === null || path.length > 700) return null;
	const folder = path.replace(/\/$/, "");
	return folder ? `${folder}/` : "";
}

/** The owner and bucket of a location or ref; the connection's own namespace when the location names none. */
function bucketOf(creds: WriterCredentials, at: StorageLocation | StorageObjectRef): { namespace: string; bucket: string } {
	const namespace = at.namespace || keysOf(creds).namespace;
	const bucket = at.bucket ?? "";
	if (!validHuggingFaceName(namespace) || !validHuggingFaceName(bucket)) {
		throw new StorageConnectError("invalid", "That is not a Hugging Face bucket name.");
	}
	return { namespace, bucket };
}

function pathOf(namespace: string, bucket: string, key: string): string {
	return `/${namespace}/${bucket}/${awsKeyPath(key)}`;
}

function xmlTag(xml: string, name: string): string | null {
	return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? null;
}

async function send(
	keys: Keys,
	path: string,
	init: { method: "PUT" | "HEAD" | "DELETE"; body?: ArrayBuffer; contentType?: string; headers?: Record<string, string> },
	doFetch: FetchLike,
): Promise<Response> {
	const signed = await signAwsRequest(keys, {
		method: init.method,
		host: HF_S3_HOST,
		path,
		region: HF_S3_REGION,
		service: "s3",
		body: init.body !== undefined,
		headers:
			init.contentType || init.headers
				? { ...(init.headers ?? {}), ...(init.contentType ? { "content-type": init.contentType } : {}) }
				: undefined,
	});
	return doFetch(signed.url, { method: init.method, headers: signed.headers, body: init.body });
}

async function refuse(res: Response, at: { namespace: string; bucket: string }, doing: string): Promise<never> {
	const text = await res.text().catch(() => "");
	const code = xmlTag(text, "Code") ?? "";
	const where = `${at.namespace}/${at.bucket}`;
	if (res.status === 404 || code === "NoSuchBucket") {
		throw new StorageConnectError("invalid", `Hugging Face has no bucket ${where}. Make it at huggingface.co/new-bucket, then try again.`);
	}
	if (res.status === 403) {
		if (code === "SignatureDoesNotMatch" || code === "InvalidAccessKeyId") {
			throw new StorageConnectError("needs_reconnect", "Hugging Face no longer accepts these S3 keys. Make new ones and connect Hugging Face again.");
		}
		throw new StorageConnectError(
			"invalid",
			`These Hugging Face keys may not write to ${where}. Use keys made from a write token, for a bucket you or your organization own.`,
		);
	}
	if (/quota|storage limit/i.test(text)) throw new StorageConnectError("invalid", "Your Hugging Face storage is full.");
	throw new StorageConnectError("provider", `Hugging Face refused ${doing} (${res.status}${code ? ` ${code}` : ""}).`);
}

function fetchOf(opts?: { fetch?: FetchLike }): FetchLike {
	return opts?.fetch ?? ((i, init) => fetch(i, init));
}

export const huggingFaceWriter: StorageWriter = {
	provider: "huggingface",
	locationFields: ["bucket", "folder"],

	parseLocation(input) {
		const rawBucket = (typeof input.bucket === "string" ? input.bucket : "").trim();
		let namespace: string | null = null;
		let bucket = rawBucket;
		let fromLink = "";
		// A pasted bucket address, or "owner/bucket".
		const link = rawBucket.includes("://") ? parseHuggingFaceLink(rawBucket) : null;
		if (link) {
			if (link.kind !== "bucket") throw new StorageConnectError("invalid", "That is a repository, not a bucket. Files can be saved to a Hugging Face bucket.");
			namespace = link.namespace;
			bucket = link.name;
			fromLink = link.path;
		} else if (rawBucket.includes("/")) {
			const [owner, name, ...rest] = rawBucket.split("/");
			if (rest.length) throw new StorageConnectError("invalid", "Enter the bucket as its name, or as owner/name.");
			namespace = owner;
			bucket = name;
		}
		if (!validHuggingFaceName(bucket) || (namespace !== null && !validHuggingFaceName(namespace))) {
			throw new StorageConnectError("invalid", "Enter the bucket's name, such as my-videos, or owner/my-videos.");
		}
		const typed = typeof input.prefix === "string" ? input.prefix : "";
		const prefix = cleanPrefix(typed || fromLink);
		if (prefix === null) throw new StorageConnectError("invalid", "That folder path cannot be used. Use plain folder names separated by /.");
		return {
			location: { namespace, bucket, prefix },
			label: `Hugging Face: ${namespace ? `${namespace}/` : ""}${bucket}${prefix ? `/${prefix.replace(/\/$/, "")}` : ""}`,
		};
	},

	async checkWrite(creds, location, opts) {
		const keys = keysOf(creds);
		const doFetch = fetchOf(opts);
		const at = bucketOf(creds, location);
		const key = `${location.prefix ?? ""}${WRITE_CHECK}`;
		const put = await send(keys, pathOf(at.namespace, at.bucket, key), { method: "PUT", body: new ArrayBuffer(0), contentType: "text/plain" }, doFetch);
		if (!put.ok) await refuse(put, at, "the test write");
		await put.body?.cancel().catch(() => {});
		await send(keys, pathOf(at.namespace, at.bucket, key), { method: "DELETE" }, doFetch)
			.then((d) => d.body?.cancel())
			.catch(() => {});
		// The owner is kept, so a later change of the connection's namespace does not move the place.
		return { ...location, namespace: at.namespace, bucket: at.bucket };
	},

	async directUpload(creds, location, file) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, location);
		const key = `${location.prefix ?? ""}${file.name}`;
		const now = new Date();
		return {
			url: await presignAwsUrl(keys, {
				method: "PUT",
				host: HF_S3_HOST,
				path: pathOf(at.namespace, at.bucket, key),
				region: HF_S3_REGION,
				expiresIn: UPLOAD_SECONDS,
				now,
			}),
			method: "PUT",
			headers: { "Content-Type": file.contentType },
			ref: { namespace: at.namespace, bucket: at.bucket, key },
			expiresAt: new Date(now.getTime() + UPLOAD_SECONDS * 1000).toISOString(),
		};
	},

	async upload(creds, location, file, opts) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, location);
		const key = `${location.prefix ?? ""}${file.name}`;
		const put = await send(keys, pathOf(at.namespace, at.bucket, key), { method: "PUT", body: file.bytes, contentType: file.contentType }, fetchOf(opts));
		if (!put.ok) await refuse(put, at, "the upload");
		await put.body?.cancel().catch(() => {});
		return { namespace: at.namespace, bucket: at.bucket, key };
	},

	async stat(creds, ref, opts) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, ref);
		if (!ref.key) return null;
		const head = await send(keys, pathOf(at.namespace, at.bucket, ref.key), { method: "HEAD" }, fetchOf(opts));
		if (!head.ok) return null;
		const size = head.headers.get("content-length");
		return { size: size ? Number(size) : null };
	},

	async copy(creds, from, to, opts) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, from);
		if (!from.key || !to.key || to.bucket !== at.bucket || (to.namespace && to.namespace !== at.namespace)) {
			throw new StorageConnectError("invalid", "A copy stays in its bucket.");
		}
		const put = await send(
			keys,
			pathOf(at.namespace, at.bucket, to.key),
			{ method: "PUT", headers: { "x-amz-copy-source": `/${at.bucket}/${awsKeyPath(from.key)}` } },
			fetchOf(opts),
		);
		// CopyObject can answer 200 with an <Error> body when it fails late.
		const text = put.ok ? await put.text().catch(() => "") : "";
		if (!put.ok) await refuse(put, at, "the copy");
		if (/<Error>/.test(text)) throw new StorageConnectError("provider", `Hugging Face refused the copy (${xmlTag(text, "Code") ?? "error"}).`);
		return { namespace: at.namespace, bucket: at.bucket, key: to.key };
	},

	async remove(creds, ref, opts) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, ref);
		if (!ref.key) throw new StorageConnectError("invalid", "That file has no key.");
		const del = await send(keys, pathOf(at.namespace, at.bucket, ref.key), { method: "DELETE" }, fetchOf(opts));
		if (!del.ok && del.status !== 404) await refuse(del, at, "the delete");
		await del.body?.cancel().catch(() => {});
	},

	async read(creds, ref) {
		const keys = keysOf(creds);
		const at = bucketOf(creds, ref);
		if (!ref.key) throw new StorageConnectError("invalid", "That file has no key.");
		const now = new Date();
		return {
			url: await presignAwsUrl(keys, {
				method: "GET",
				host: HF_S3_HOST,
				path: pathOf(at.namespace, at.bucket, ref.key),
				region: HF_S3_REGION,
				expiresIn: READ_SECONDS,
				now,
			}),
			portable: true,
			expiresAt: new Date(now.getTime() + READ_SECONDS * 1000).toISOString(),
		};
	},
};
