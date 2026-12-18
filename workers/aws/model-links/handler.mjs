/**
 * Signed download links for the AWS "Fast Start" image's model weights.
 *
 * An instance launched from our Marketplace listing posts its instance identity
 * document and the document's base64 signature (both from the instance metadata
 * service). The signature is checked against AWS's public RSA certificate for the
 * instance's Region (certs.json, from "AWS public certificates for instance identity
 * document signatures" in the EC2 User Guide). Only a document that carries one of
 * our Marketplace product codes (PRODUCT_CODES), or comes from one of our own
 * accounts (TEST_ACCOUNTS, for testing before the listing exists), gets links.
 *
 * The links are S3 presigned GETs for models/<version>/<path> in the bucket for the
 * instance's Region (BUCKETS), or the nearest one (NEAREST). They expire after
 * LINK_SECONDS; workers/aws/ai-image-video/ec-models-fetch.py asks again when they do.
 *
 * Deployed as a Lambda function URL (auth NONE): the identity check is the auth.
 */

import { createHash, createHmac, createPublicKey, createVerify, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Regions without a bucket: the bucket that serves them (cross-Region transfer, paid by us). */
export const NEAREST = Object.freeze({
	"us-west-1": "us-west-2",
	"ca-central-1": "us-east-1",
	"ca-west-1": "us-west-2",
	"sa-east-1": "us-east-1",
	"eu-west-1": "eu-west-2",
	"eu-west-3": "eu-west-2",
	"eu-north-1": "eu-central-1",
	"eu-south-1": "eu-central-1",
	"eu-south-2": "eu-central-1",
	"eu-central-2": "eu-central-1",
	"ap-northeast-2": "ap-northeast-1",
	"ap-northeast-3": "ap-northeast-1",
	"ap-east-1": "ap-northeast-1",
	"ap-southeast-1": "ap-south-1",
	"ap-southeast-3": "ap-south-1",
	"ap-south-2": "ap-south-1",
	"me-central-1": "ap-south-1",
	"me-south-1": "ap-south-1",
	"il-central-1": "eu-central-1",
	"af-south-1": "eu-west-2",
});

const PATH_RE = /^[A-Za-z0-9._@+=-]+(?:\/[A-Za-z0-9._@+=-]+)*$/;

export function loadCerts(file = join(HERE, "certs.json")) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

function publicKeyFrom(pem) {
	try {
		return new X509Certificate(pem).publicKey;
	} catch {
		return createPublicKey(pem);
	}
}

/**
 * The document's base64 signature checked against the Region's AWS RSA certificate.
 * @param {string} document
 * @param {string} signature
 * @param {Record<string, string>} certs
 * @returns {{ ok: true, doc: any } | { ok: false, why: string }}
 */
export function verifyDocument(document, signature, certs) {
	let doc;
	try {
		doc = JSON.parse(document);
	} catch {
		return { ok: false, why: "not an identity document" };
	}
	const pem = certs[doc.region];
	if (!pem) return { ok: false, why: `no AWS certificate on file for ${doc.region}` };
	const ok = createVerify("RSA-SHA256").update(document).verify(publicKeyFrom(pem), String(signature).replace(/\s+/g, ""), "base64");
	return ok ? { ok: true, doc } : { ok: false, why: "the signature does not match" };
}

/**
 * Whether this instance may download: one of our product codes, or one of our own accounts.
 * @param {{ accountId?: string, marketplaceProductCodes?: string[] | null }} doc
 * @param {Record<string, string | undefined>} env
 */
export function entitled(doc, env) {
	const codes = String(env.PRODUCT_CODES || "").split(",").map((s) => s.trim()).filter(Boolean);
	const accounts = String(env.TEST_ACCOUNTS || "").split(",").map((s) => s.trim()).filter(Boolean);
	const mine = (doc.marketplaceProductCodes || []).some((c) => codes.includes(c));
	return mine || accounts.includes(String(doc.accountId));
}

/**
 * The Region whose bucket serves this instance.
 * @param {string} region
 * @param {Record<string, string>} buckets
 */
export function bucketRegion(region, buckets) {
	if (buckets[region]) return region;
	const near = NEAREST[region];
	if (near && buckets[near]) return near;
	return Object.keys(buckets)[0];
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => createHmac("sha256", key).update(s).digest();

/**
 * An S3 presigned GET (SigV4, query string), virtual-hosted style.
 * @param {{ bucket: string, region: string, key: string, credentials: { accessKeyId?: string, secretAccessKey?: string, sessionToken?: string }, expires?: number, now?: Date, host?: string }} args
 */
export function presignGet({ bucket, region, key, credentials, expires = 21600, now = new Date(), host = `${bucket}.s3.${region}.amazonaws.com` }) {
	const path = `/${key.split("/").map(enc).join("/")}`;
	const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
	const day = stamp.slice(0, 8);
	const scope = `${day}/${region}/s3/aws4_request`;
	const query = {
		"X-Amz-Algorithm": "AWS4-HMAC-SHA256",
		"X-Amz-Credential": `${credentials.accessKeyId}/${scope}`,
		"X-Amz-Date": stamp,
		"X-Amz-Expires": String(expires),
		"X-Amz-SignedHeaders": "host",
	};
	if (credentials.sessionToken) query["X-Amz-Security-Token"] = credentials.sessionToken;
	const qs = Object.keys(query)
		.sort()
		.map((k) => `${enc(k)}=${enc(query[k])}`)
		.join("&");
	const canonical = ["GET", path, qs, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
	const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonical)].join("\n");
	const kDate = hmac(`AWS4${credentials.secretAccessKey}`, day);
	const kSigning = hmac(hmac(hmac(kDate, region), "s3"), "aws4_request");
	const sig = createHmac("sha256", kSigning).update(toSign).digest("hex");
	return `https://${host}${path}?${qs}&X-Amz-Signature=${sig}`;
}

function reply(statusCode, body) {
	return { statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) };
}

/**
 * The request as the function URL hands it over, answered.
 * @param {any} event
 * @param {{ env?: Record<string, string | undefined>, certs?: Record<string, string>, now?: () => Date }} [options]
 */
export async function handle(event, { env = process.env, certs = loadCerts(), now = () => new Date() } = {}) {
	if (event?.requestContext?.http?.method && event.requestContext.http.method !== "POST") return reply(405, { error: "POST only" });
	let body;
	try {
		const raw = event?.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event?.body || "{}";
		body = JSON.parse(raw);
	} catch {
		return reply(400, { error: "JSON body required" });
	}
	const { document, signature, version, paths } = body || {};
	if (typeof document !== "string" || typeof signature !== "string") return reply(400, { error: "document and signature required" });
	if (!/^v[0-9a-z.-]{1,20}$/.test(String(version || ""))) return reply(400, { error: "bad version" });
	if (!Array.isArray(paths) || paths.length > 1000 || !paths.every((p) => typeof p === "string" && PATH_RE.test(p) && !p.split("/").includes(".."))) {
		return reply(400, { error: "bad paths" });
	}
	const check = verifyDocument(document, signature, certs);
	if (!check.ok) return reply(403, { error: `identity not verified: ${check.why}` });
	if (!entitled(check.doc, env)) return reply(403, { error: "this instance was not launched from the AI Generation Machine listing" });
	const buckets = JSON.parse(env.BUCKETS || "{}");
	const region = bucketRegion(check.doc.region, buckets);
	if (!region) return reply(503, { error: "no model bucket configured" });
	const credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };
	const expires = Number(env.LINK_SECONDS || 21600);
	const at = now();
	const urls = {};
	for (const p of paths) urls[p] = presignGet({ bucket: buckets[region], region, key: `models/${version}/${p}`, credentials, expires, now: at });
	console.log(JSON.stringify({ instance: check.doc.instanceId, account: check.doc.accountId, from: check.doc.region, bucket: region, files: paths.length }));
	return reply(200, { region, bucket: buckets[region], expires: new Date(at.getTime() + expires * 1000).toISOString(), urls });
}

export const handler = (event) => handle(event);
