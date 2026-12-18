/**
 * AWS Signature Version 4, for S3-style storage: the S3 plugin's private-bucket
 * requests and its STS calls (integrations/s3), and Hugging Face buckets
 * (integrations/huggingface), which answer the same protocol. Signs a
 * request's headers, or makes a presigned GET or PUT address that carries its
 * own signature and can be handed on.
 *
 * Browser-safe like reader.ts: Web Crypto and plain strings, no Node imports.
 * A guest's tab signs with keys it keeps in its own storage; they never reach
 * a server.
 */

export interface AwsKeys {
	accessKeyId: string;
	secretAccessKey: string;
	/** Present on temporary credentials (an assumed role, an SSO login). */
	sessionToken?: string | null;
}

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function hmac(key: ArrayBuffer | Uint8Array, text: string): Promise<ArrayBuffer> {
	const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return crypto.subtle.sign("HMAC", k, enc.encode(text));
}

/** RFC 3986 encoding, as SigV4 wants it: only A-Z a-z 0-9 - _ . ~ stay as they are. */
export function awsEncode(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** An object key as a URL path: each segment encoded, slashes kept. */
export function awsKeyPath(key: string): string {
	return key.split("/").map(awsEncode).join("/");
}

/** "20130524T000000Z" */
function amzDate(now: Date): string {
	return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function canonicalQuery(query: Record<string, string>): string {
	return Object.keys(query)
		.sort()
		.map((k) => `${awsEncode(k)}=${awsEncode(query[k])}`)
		.join("&");
}

async function signature(
	keys: AwsKeys,
	scope: { date: string; region: string; service: string },
	stamp: string,
	canonicalRequest: string,
): Promise<string> {
	const credentialScope = `${scope.date}/${scope.region}/${scope.service}/aws4_request`;
	const toSign = `AWS4-HMAC-SHA256\n${stamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;
	let key = await hmac(enc.encode(`AWS4${keys.secretAccessKey}`), scope.date);
	for (const part of [scope.region, scope.service, "aws4_request"]) key = await hmac(key, part);
	return hex(await hmac(key, toSign));
}

export interface AwsRequest {
	method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
	host: string;
	/** Already encoded (awsKeyPath), starting with "/". */
	path: string;
	query?: Record<string, string>;
	region: string;
	service: "s3" | "sts";
	/** Extra headers to sign and send (lower-case names). */
	headers?: Record<string, string>;
	/**
	 * True when the request carries a body: its hash is left out of the signature
	 * (UNSIGNED-PAYLOAD, which S3 accepts over HTTPS), so the bytes need not be
	 * hashed first.
	 */
	body?: boolean;
	now?: Date;
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The address and headers of a signed request: an empty body, or one whose hash is not signed (`body`). */
export async function signAwsRequest(keys: AwsKeys, req: AwsRequest): Promise<{ url: string; headers: Record<string, string> }> {
	const stamp = amzDate(req.now ?? new Date());
	const payload = req.body ? "UNSIGNED-PAYLOAD" : EMPTY_SHA256;
	const headers: Record<string, string> = {
		...(req.headers ?? {}),
		host: req.host,
		"x-amz-content-sha256": payload,
		"x-amz-date": stamp,
		...(keys.sessionToken ? { "x-amz-security-token": keys.sessionToken } : {}),
	};
	const names = Object.keys(headers).sort();
	const query = canonicalQuery(req.query ?? {});
	const canonical = [
		req.method,
		req.path,
		query,
		...names.map((n) => `${n}:${headers[n].trim()}`),
		"",
		names.join(";"),
		payload,
	].join("\n");
	const date = stamp.slice(0, 8);
	const sig = await signature(keys, { date, region: req.region, service: req.service }, stamp, canonical);
	const { host: _host, ...sent } = headers;
	return {
		url: `https://${req.host}${req.path}${query ? `?${query}` : ""}`,
		headers: {
			...sent,
			Authorization: `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${date}/${req.region}/${req.service}/aws4_request, SignedHeaders=${names.join(";")}, Signature=${sig}`,
		},
	};
}

/**
 * An address that carries its own signature and works for `expiresIn` seconds
 * with no header, so a tab, a box or a redirect can use it: a GET to read an
 * object, or a PUT to write one (the body is not part of the signature). With
 * temporary credentials it stops working when they expire, whichever is first.
 */
export async function presignAwsUrl(
	keys: AwsKeys,
	req: { method: "GET" | "PUT"; host: string; path: string; region: string; expiresIn: number; now?: Date },
): Promise<string> {
	const stamp = amzDate(req.now ?? new Date());
	const date = stamp.slice(0, 8);
	const query: Record<string, string> = {
		"X-Amz-Algorithm": "AWS4-HMAC-SHA256",
		"X-Amz-Credential": `${keys.accessKeyId}/${date}/${req.region}/s3/aws4_request`,
		"X-Amz-Date": stamp,
		"X-Amz-Expires": String(req.expiresIn),
		"X-Amz-SignedHeaders": "host",
		...(keys.sessionToken ? { "X-Amz-Security-Token": keys.sessionToken } : {}),
	};
	const q = canonicalQuery(query);
	const canonical = [req.method, req.path, q, `host:${req.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
	const sig = await signature(keys, { date, region: req.region, service: "s3" }, stamp, canonical);
	return `https://${req.host}${req.path}?${q}&X-Amz-Signature=${sig}`;
}

/** A presigned GET (presignAwsUrl). */
export function presignAwsGet(
	keys: AwsKeys,
	req: { host: string; path: string; region: string; expiresIn: number; now?: Date },
): Promise<string> {
	return presignAwsUrl(keys, { method: "GET", ...req });
}
