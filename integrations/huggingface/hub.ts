/**
 * A Hugging Face bucket through the Hub's own API, with the access token of a
 * sign-in (./connect.ts). The S3 endpoint (./writer.ts) takes only S3 keys,
 * which a sign-in cannot make, so a signed-in connection goes here instead.
 *
 * What the Hub's API does with plain requests: make a bucket, say what is at
 * a path, hand out a file's signed address, and `batch`: add a file whose
 * bytes its storage already holds (named by their hash), copy one, delete
 * one. What it has no plain request for is sending a file's bytes: those go
 * to Hugging Face's Xet storage in chunks, which a page does with Hugging
 * Face's library (lib/storage/direct-upload.ts, ./hub-upload.ts). An empty
 * file has no chunks to cut, so the server writes those here (`hubAddEmptyFile`).
 *
 * A sign-in's token reaches only the buckets this site's Hugging Face app
 * made (the `contribute-repos` permission): one the person made another way
 * answers 404, as if it were not there.
 *
 * Browser-safe: plain fetch, no env reads.
 */

import { StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";
import { HF_HUB } from "./reader";

/** The hash the Hub lists an empty file by. */
export const EMPTY_XET_HASH = "0".repeat(64);

/**
 * What Hugging Face's library sends its Xet storage for an empty file (read
 * off the wire on 2026-12-22): a 392-byte "shard", the record that says a
 * file of that hash exists, here with no chunks. It is the same for every
 * bucket but for the time it was made, eight bytes at offset 296. A bucket's
 * storage must have been sent it once before the Hub adds a file by the empty
 * hash ("File not found in Xet storage" otherwise).
 */
const EMPTY_SHARD_HEAD =
	"SEZSZXBvTWV0YURhdGEAVWlnRWp7gVeDpb3ZXM3RSqkCAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAA//////////////////////////////////////////8AAAAAAAAAAAAAAAAAAAAA//////////////////////////////////////////8AAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAwAAAAAAAAAJAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const EMPTY_SHARD_TAIL = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAA==";

function bytesOf(base64: string): Uint8Array {
	return Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
}

/** The empty file's shard, made now. */
export function emptyFileShard(now: number = Date.now()): Uint8Array {
	const head = bytesOf(EMPTY_SHARD_HEAD);
	const tail = bytesOf(EMPTY_SHARD_TAIL);
	const out = new Uint8Array(head.length + 8 + tail.length);
	out.set(head, 0);
	new DataView(out.buffer).setBigUint64(head.length, BigInt(Math.floor(now / 1000)), true);
	out.set(tail, head.length + 8);
	return out;
}

export type HubBucket = { namespace: string; bucket: string };

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

/** The address of a bucket's API. Both names are checked by the caller (reader.ts validHuggingFaceName). */
export function hubBucketApi(at: HubBucket): string {
	return `${HF_HUB}/api/buckets/${encodeURIComponent(at.namespace)}/${encodeURIComponent(at.bucket)}`;
}

function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` };
}

/** Throws what to tell the person for an answer the Hub refused. */
export async function refuseHub(res: Response, at: HubBucket, doing: string): Promise<never> {
	const text = await res.text().catch(() => "");
	const where = `${at.namespace}/${at.bucket}`;
	if (res.status === 401) {
		throw new StorageConnectError("needs_reconnect", "Hugging Face no longer accepts this sign-in. Connect Hugging Face again in Settings.");
	}
	if (res.status === 403 || res.status === 404) {
		throw new StorageConnectError(
			"invalid",
			`Your Hugging Face sign-in cannot use the bucket ${where}: it reaches only the buckets this site made. Leave the bucket empty to have one made for you, or connect with S3 keys to use a bucket you made yourself.`,
		);
	}
	if (/quota|storage limit/i.test(text)) throw new StorageConnectError("invalid", "Your Hugging Face storage is full.");
	throw new StorageConnectError("provider", `Hugging Face refused ${doing} (${res.status}).`);
}

/** Whether the token sees that bucket. */
export async function hubBucketExists(token: string, at: HubBucket, doFetch: FetchLike): Promise<boolean> {
	const res = await doFetch(hubBucketApi(at), { headers: bearer(token) });
	await res.body?.cancel().catch(() => {});
	if (res.ok) return true;
	if (res.status === 404 || res.status === 403) return false;
	return refuseHub(res, at, "the bucket check");
}

/** Makes a private bucket. Throws when the name is taken by one this sign-in cannot use. */
export async function hubCreateBucket(token: string, at: HubBucket, doFetch: FetchLike): Promise<void> {
	const res = await doFetch(hubBucketApi(at), {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify({ private: true }),
	});
	if (res.ok) {
		await res.body?.cancel().catch(() => {});
		return;
	}
	if (res.status === 409) {
		await res.body?.cancel().catch(() => {});
		throw new StorageConnectError(
			"invalid",
			`Your Hugging Face account already has a bucket named ${at.bucket} that this sign-in cannot use: it reaches only the buckets this site made. Choose another name, or connect with S3 keys to use that one.`,
		);
	}
	if (res.status === 403) {
		await res.body?.cancel().catch(() => {});
		throw new StorageConnectError("invalid", `Your Hugging Face sign-in may not make a bucket for ${at.namespace}. Connect Hugging Face again and allow creating repositories.`);
	}
	await refuseHub(res, at, "making the bucket");
}

export type HubBatchLine =
	| { type: "addFile"; path: string; xetHash: string }
	| { type: "copyFile"; path: string; xetHash: string; sourceRepoType: "bucket"; sourceRepoId: string }
	| { type: "deleteFile"; path: string };

/** One `batch` call: every line done, or a throw saying what was refused. */
export async function hubBatch(token: string, at: HubBucket, lines: readonly HubBatchLine[], doing: string, doFetch: FetchLike): Promise<void> {
	const res = await doFetch(`${hubBucketApi(at)}/batch`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/x-ndjson" },
		body: lines.map((line) => JSON.stringify(line)).join("\n"),
	});
	// 422: the answer lists the lines that failed.
	if (!res.ok && res.status !== 422) await refuseHub(res, at, doing);
	const answer = (await res.json().catch(() => null)) as { failed?: Array<{ path?: string; error?: string }> } | null;
	const failed = answer?.failed?.[0];
	if (failed) throw new StorageConnectError("provider", `Hugging Face refused ${doing}${failed.error ? `: ${String(failed.error).slice(0, 200)}` : ""}.`);
}

/** The file at a path: its size and the hash of its bytes. Null when there is none. */
export async function hubPathInfo(token: string, at: HubBucket, path: string, doFetch: FetchLike): Promise<{ size: number | null; xetHash: string | null } | null> {
	const res = await doFetch(`${hubBucketApi(at)}/paths-info`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify({ paths: [path] }),
	});
	if (res.status === 404) {
		await res.body?.cancel().catch(() => {});
		return null;
	}
	if (!res.ok) await refuseHub(res, at, "the file check");
	const entries = (await res.json().catch(() => null)) as Array<{ type?: string; path?: string; size?: number; xetHash?: string }> | null;
	const found = Array.isArray(entries) ? entries.find((e) => e.type === "file" && e.path === path) : null;
	if (!found) return null;
	return { size: typeof found.size === "number" ? found.size : null, xetHash: typeof found.xetHash === "string" ? found.xetHash : null };
}

/** A file's signed address on Hugging Face's file host: it serves ranges and answers other sites' pages. */
export async function hubFileLink(token: string, at: HubBucket, path: string, doFetch: FetchLike): Promise<string> {
	const res = await doFetch(`${HF_HUB}/buckets/${encodeURIComponent(at.namespace)}/${encodeURIComponent(at.bucket)}/resolve/${encodePath(path)}`, {
		headers: bearer(token),
		redirect: "manual",
	});
	const to = res.headers.get("location");
	if (res.status >= 300 && res.status < 400 && to && /^https:\/\//.test(to)) {
		await res.body?.cancel().catch(() => {});
		return to;
	}
	if (res.ok) {
		// A host that followed the redirect itself: the address it ended at is the signed one.
		await res.body?.cancel().catch(() => {});
		if (res.url && res.url.startsWith("https://") && !res.url.startsWith(`${HF_HUB}/`)) return res.url;
		throw new StorageConnectError("provider", "Hugging Face gave no address for that file.");
	}
	return refuseHub(res, at, "reading the file");
}

/** A short-lived pass to Hugging Face's Xet storage for this bucket's uploads, as the Hub answers it. */
export async function hubXetWriteToken(token: string, at: HubBucket, doFetch: FetchLike, sessionId?: string | null): Promise<Response> {
	return doFetch(`${hubBucketApi(at)}/xet-write-token`, {
		headers: { ...bearer(token), ...(sessionId ? { "x-xet-session-id": sessionId } : {}) },
	});
}

/**
 * Adds an empty file (a folder's marker, the write check): tells the bucket's
 * Xet storage the empty file exists, then adds it by the empty hash. No
 * chunking, so it runs on any host.
 */
export async function hubAddEmptyFile(token: string, at: HubBucket, path: string, doing: string, doFetch: FetchLike): Promise<void> {
	const res = await hubXetWriteToken(token, at, doFetch);
	if (!res.ok) await refuseHub(res, at, doing);
	const pass = (await res.json().catch(() => null)) as { accessToken?: string; casUrl?: string } | null;
	// Only Hugging Face's own storage is sent anything.
	let cas: URL | null = null;
	try {
		cas = pass?.casUrl ? new URL(pass.casUrl) : null;
	} catch {
		cas = null;
	}
	if (!pass?.accessToken || !cas || cas.protocol !== "https:" || !/(^|\.)hf\.co$/.test(cas.hostname)) {
		throw new StorageConnectError("provider", `Hugging Face gave no way to store a file for ${doing}.`);
	}
	const sent = await doFetch(`${cas.origin}/v1/shards`, {
		method: "POST",
		headers: { authorization: `Bearer ${pass.accessToken}` },
		body: emptyFileShard() as unknown as BodyInit,
	});
	await sent.body?.cancel().catch(() => {});
	if (!sent.ok) throw new StorageConnectError("provider", `Hugging Face's storage refused ${doing} (${sent.status}).`);
	await hubBatch(token, at, [{ type: "addFile", path, xetHash: EMPTY_XET_HASH }], doing, doFetch);
}
