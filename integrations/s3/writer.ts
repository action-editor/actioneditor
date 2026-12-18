/**
 * Writing to a person's own S3 bucket: renders and exports go under a prefix they chose, with the keys of
 * their S3 connection (access keys, or an assumed role's).
 *
 * - A tab or a box uploads through a presigned PUT, so it never sees a key.
 *   The bucket's CORS rules must allow PUT from this site (README.md).
 * - The server writes bytes it already holds with a signed PUT.
 * - A written object is read through a presigned GET that works for an hour.
 *
 * Only AWS's own hosts are asked: the host is built from the checked bucket
 * and region. Browser-safe like reader.ts (plain fetch, lib/storage/providers/sigv4.ts).
 */

import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { type AwsKeys, awsKeyPath, presignAwsUrl, signAwsRequest } from "@/lib/storage/providers/sigv4";

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z]{2}(?:-gov|-iso[a-z]*)?-[a-z]+-\d$/;
const UPLOAD_SECONDS = 3600;
const READ_SECONDS = 3600;
/** The marker written and removed to prove a prefix can be written. */
const WRITE_CHECK = ".action-editor-write-check";

function keysOf(creds: WriterCredentials): AwsKeys {
	if (!creds.s3) throw new StorageConnectError("needs_reconnect", "Writing to S3 needs your S3 connection. Connect it again in Settings.");
	return creds.s3;
}

function validBucket(b: string): boolean {
	return BUCKET.test(b) && !b.includes("..") && !/^\d+\.\d+\.\d+\.\d+$/.test(b);
}

/** "" or a folder path ending in "/", with no empty, "." or ".." parts. */
function cleanPrefix(raw: string): string | null {
	const parts = raw.trim().replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.some((p) => p === "." || p === ".." || p.length > 255)) return null;
	const prefix = parts.join("/");
	if (prefix.length > 700 || [...prefix].some((c) => c.charCodeAt(0) < 32)) return null;
	return prefix ? `${prefix}/` : "";
}

function bucketOf(location: StorageLocation | StorageObjectRef): { bucket: string; region: string } {
	const bucket = location.bucket ?? "";
	if (!validBucket(bucket)) throw new StorageConnectError("invalid", "That is not an S3 bucket name.");
	const region = location.region && REGION.test(location.region) ? location.region : "us-east-1";
	return { bucket, region };
}

/** Path style for dotted buckets (their names break the TLS wildcard). */
function target(bucket: string, region: string, key: string): { host: string; path: string } {
	const host = `s3.${region}.amazonaws.com`;
	const path = `/${awsKeyPath(key)}`;
	return bucket.includes(".") ? { host, path: `/${bucket}${path}` } : { host: `${bucket}.${host}`, path };
}

function xmlTag(xml: string, name: string): string | null {
	return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? null;
}

/** One signed request, sent again to the region S3 names when the first guess was wrong. */
async function send(
	keys: AwsKeys,
	at: { bucket: string; region: string; key: string },
	init: { method: "PUT" | "HEAD" | "DELETE"; body?: ArrayBuffer; contentType?: string; headers?: Record<string, string> },
	doFetch: FetchLike,
): Promise<{ res: Response; region: string }> {
	let region = at.region;
	for (let attempt = 0; ; attempt++) {
		const signed = await signAwsRequest(keys, {
			method: init.method,
			...target(at.bucket, region, at.key),
			region,
			service: "s3",
			body: init.body !== undefined,
			headers: init.contentType || init.headers ? { ...(init.headers ?? {}), ...(init.contentType ? { "content-type": init.contentType } : {}) } : undefined,
		});
		const res = await doFetch(signed.url, { method: init.method, headers: signed.headers, body: init.body });
		const named = res.headers.get("x-amz-bucket-region");
		if (attempt === 0 && (res.status === 301 || res.status === 307 || res.status === 400) && named && REGION.test(named) && named !== region) {
			await res.body?.cancel().catch(() => {});
			region = named;
			continue;
		}
		return { res, region };
	}
}

async function refuse(res: Response, bucket: string, doing: string): Promise<never> {
	const code = xmlTag(await res.text().catch(() => ""), "Code") ?? "";
	if (res.status === 404 || code === "NoSuchBucket") throw new StorageConnectError("invalid", `S3 has no bucket named ${bucket}.`);
	if (res.status === 403) {
		throw new StorageConnectError(
			"invalid",
			`These AWS keys may not write to ${bucket}${code ? ` (${code})` : ""}. They need s3:PutObject and s3:GetObject on the folder you chose.`,
		);
	}
	throw new StorageConnectError("provider", `S3 refused ${doing} (${res.status}${code ? ` ${code}` : ""}).`);
}

export const s3Writer: StorageWriter = {
	provider: "s3",

	parseLocation(input) {
		const bucket = (typeof input.bucket === "string" ? input.bucket : "").trim().replace(/^s3:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
		const prefix = cleanPrefix(typeof input.prefix === "string" ? input.prefix : "");
		if (!validBucket(bucket)) throw new StorageConnectError("invalid", "Enter the bucket's name, such as my-company-media.");
		if (prefix === null) throw new StorageConnectError("invalid", "That folder path cannot be used. Use plain folder names separated by /.");
		return { location: { bucket, prefix, region: null }, label: `s3://${bucket}/${prefix}` };
	},

	async checkWrite(creds, location, opts) {
		const keys = keysOf(creds);
		const doFetch: FetchLike = opts?.fetch ?? ((i, init) => fetch(i, init));
		const { bucket, region } = bucketOf(location);
		const key = `${location.prefix ?? ""}${WRITE_CHECK}`;
		const put = await send(keys, { bucket, region, key }, { method: "PUT", body: new ArrayBuffer(0), contentType: "text/plain" }, doFetch);
		if (!put.res.ok) await refuse(put.res, bucket, "the test write");
		// Tidying up is a courtesy: keys that may write but not delete are still fine for outputs.
		await send(keys, { bucket, region: put.region, key }, { method: "DELETE" }, doFetch)
			.then((d) => d.res.body?.cancel())
			.catch(() => {});
		return { ...location, bucket, region: put.region };
	},

	async directUpload(creds, location, file) {
		const keys = keysOf(creds);
		const { bucket, region } = bucketOf(location);
		const key = `${location.prefix ?? ""}${file.name}`;
		const now = new Date();
		return {
			url: await presignAwsUrl(keys, { method: "PUT", ...target(bucket, region, key), region, expiresIn: UPLOAD_SECONDS, now }),
			method: "PUT",
			headers: { "Content-Type": file.contentType },
			ref: { bucket, key, region },
			expiresAt: new Date(now.getTime() + UPLOAD_SECONDS * 1000).toISOString(),
		};
	},

	async upload(creds, location, file, opts) {
		const keys = keysOf(creds);
		const doFetch: FetchLike = opts?.fetch ?? ((i, init) => fetch(i, init));
		const { bucket, region } = bucketOf(location);
		const key = `${location.prefix ?? ""}${file.name}`;
		const put = await send(keys, { bucket, region, key }, { method: "PUT", body: file.bytes, contentType: file.contentType }, doFetch);
		if (!put.res.ok) await refuse(put.res, bucket, "the upload");
		await put.res.body?.cancel().catch(() => {});
		return { bucket, key, region: put.region };
	},

	async stat(creds, ref, opts) {
		const keys = keysOf(creds);
		const doFetch: FetchLike = opts?.fetch ?? ((i, init) => fetch(i, init));
		const { bucket, region } = bucketOf(ref);
		if (!ref.key) return null;
		const head = await send(keys, { bucket, region, key: ref.key }, { method: "HEAD" }, doFetch);
		if (!head.res.ok) return null;
		const size = head.res.headers.get("content-length");
		return { size: size ? Number(size) : null };
	},

	async copy(creds, from, to, opts) {
		const keys = keysOf(creds);
		const doFetch: FetchLike = opts?.fetch ?? ((i, init) => fetch(i, init));
		const { bucket, region } = bucketOf(from);
		if (!from.key || !to.key || to.bucket !== bucket) throw new StorageConnectError("invalid", "A copy stays in its bucket.");
		const put = await send(
			keys,
			{ bucket, region, key: to.key },
			{ method: "PUT", headers: { "x-amz-copy-source": `/${bucket}/${awsKeyPath(from.key)}` } },
			doFetch,
		);
		// CopyObject can answer 200 with an <Error> body when it fails late.
		const text = put.res.ok ? await put.res.text().catch(() => "") : "";
		if (!put.res.ok || /<Error>/.test(text)) {
			if (!put.res.ok) await refuse(put.res, bucket, "the copy");
			throw new StorageConnectError("provider", `S3 refused the copy (${xmlTag(text, "Code") ?? "error"}).`);
		}
		return { bucket, key: to.key, region: put.region };
	},

	async remove(creds, ref, opts) {
		const keys = keysOf(creds);
		const doFetch: FetchLike = opts?.fetch ?? ((i, init) => fetch(i, init));
		const { bucket, region } = bucketOf(ref);
		if (!ref.key) throw new StorageConnectError("invalid", "That object has no key.");
		const del = await send(keys, { bucket, region, key: ref.key }, { method: "DELETE" }, doFetch);
		// S3 answers 204 whether or not the key was there.
		if (!del.res.ok && del.res.status !== 404) await refuse(del.res, bucket, "the delete");
		await del.res.body?.cancel().catch(() => {});
	},

	async read(creds, ref) {
		const keys = keysOf(creds);
		const { bucket, region } = bucketOf(ref);
		if (!ref.key) throw new StorageConnectError("invalid", "That output has no file.");
		const now = new Date();
		return {
			url: await presignAwsUrl(keys, { method: "GET", ...target(bucket, region, ref.key), region, expiresIn: READ_SECONDS, now }),
			portable: true,
			expiresAt: new Date(now.getTime() + READ_SECONDS * 1000).toISOString(),
		};
	},
};
