/**
 * What goes over the wire to a person's webhook, and what its answer means.
 * The request is documented for receivers in README.md: change the two together.
 *
 * The address is the person's, so every request goes through requestPublicUrl
 * (lib/rss/public-url.ts): https only here, no private, loopback or link-local
 * host, the socket opened to the address that was checked, and a redirect is
 * answered, never followed. Neither the secret nor the body is ever logged.
 *
 * Server only.
 */

import { createHash, createHmac } from "node:crypto";
import { PublisherConnectError, type PublishOutcome, type PublishRequest } from "@/lib/posting/types";
import { type PublicRequestDeps, type PublicRequestInit, PublicUrlRefused, assertPublicHttpUrl, requestPublicUrl } from "@/lib/rss/public-url";

export const WEBHOOK_TIMEOUT_MS = 15_000;
export const WEBHOOK_SIGNATURE_HEADER = "X-AE-Signature";
export const WEBHOOK_TIMESTAMP_HEADER = "X-AE-Timestamp";
export const WEBHOOK_IDEMPOTENCY_HEADER = "X-AE-Idempotency-Key";
/** The platform name of a webhook's one account: where the post ends up is the receiver's business. */
export const WEBHOOK_PLATFORM = "webhook";
export const WEBHOOK_SECRET_MIN = 16;
const WEBHOOK_SECRET_MAX = 256;
const WEBHOOK_URL_MAX = 2048;
/** More of an answer than this is not read. */
const ANSWER_MAX_BYTES = 64 * 1024;

/** One checked request. requestPublicUrl unless a test gives its own. */
export type WebhookRequest = (url: string | URL, init?: PublicRequestInit, deps?: PublicRequestDeps) => Promise<Response>;

/** Pure: the signature header's value, `sha256=<hex HMAC-SHA256 of the raw body, keyed with the secret>`. */
export function signWebhookBody(secret: string, rawBody: string): string {
	return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/**
 * Pure: the address when it may be sent to: https, a public host by name or
 * literal address, no user name or password. A PublisherConnectError
 * otherwise. What a host name resolves to is checked when a request is sent.
 */
export function webhookAddress(raw: unknown): URL {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (!text || text.length > WEBHOOK_URL_MAX) throw new PublisherConnectError("invalid", "Enter the https address posts are sent to.");
	let url: URL;
	try {
		url = assertPublicHttpUrl(text);
	} catch (e) {
		const why = e instanceof PublicUrlRefused && e.because === "private" ? "That address is not a public one." : "That is not a valid address.";
		throw new PublisherConnectError("invalid", `${why} Enter an https address on the public internet.`);
	}
	if (url.protocol !== "https:") throw new PublisherConnectError("invalid", "The address must start with https://.");
	if (url.username || url.password) throw new PublisherConnectError("invalid", "An address with a user name or password in it is not allowed.");
	return url;
}

/** Pure: the signing secret as typed, or a PublisherConnectError. */
export function webhookSecret(raw: unknown): string {
	const secret = typeof raw === "string" ? raw.trim() : "";
	if (secret.length < WEBHOOK_SECRET_MIN || secret.length > WEBHOOK_SECRET_MAX || /\s/.test(secret)) {
		throw new PublisherConnectError("invalid", `Enter a signing secret of at least ${WEBHOOK_SECRET_MIN} characters, with no spaces.`);
	}
	return secret;
}

/** Pure: a stable id for an address that does not give the address away (it can hold a token). */
export function webhookAccountId(url: URL): string {
	return createHash("sha256").update(url.href).digest("hex").slice(0, 32);
}

/** What core stored for a connection, when it is whole. */
export function storedWebhook(stored: unknown): { url: string; secret: string } | null {
	const s = (stored ?? {}) as { url?: unknown; secret?: unknown };
	return typeof s.url === "string" && s.url && typeof s.secret === "string" && s.secret ? { url: s.url, secret: s.secret } : null;
}

/** Pure: the JSON sent for one post. `timestamp` (Unix seconds) repeats the header, so it is signed too. */
export function webhookBody(req: PublishRequest, timestamp: number): string {
	return JSON.stringify({
		version: 1,
		event: "post.publish",
		timestamp,
		idempotencyKey: req.idempotencyKey,
		account: { id: req.account.externalAccountId, platform: req.account.platform },
		post: req.post,
	});
}

function short(v: unknown, max: number): string | undefined {
	const s = typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
	return s ? s.slice(0, max) : undefined;
}

function httpUrl(v: unknown): string | undefined {
	if (typeof v !== "string" || v.length > 2000) return undefined;
	try {
		const u = new URL(v);
		return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pure: what an answer means. A 2xx is the receipt; its body may be JSON
 * `{ id, url, status, message }`, each optional: `status` "accepted" (taken,
 * not yet out) or "failed" (with `message`); anything else reads as published.
 * A redirect is not followed. `payload` goes on the receipt as it is.
 */
export function webhookOutcome(status: number, bodyText: string, payload?: unknown): PublishOutcome {
	if (status >= 300 && status < 400) {
		return { state: "failed", code: "provider", message: "The webhook address answered with a redirect, which is not followed. Enter the final address.", payload };
	}
	if (status === 401 || status === 403) {
		return { state: "failed", code: "needs_reconnect", message: `The webhook address refused the request (HTTP ${status}). Check its signing secret.`, payload };
	}
	if (status === 429) return { state: "failed", code: "rate_limited", message: "The webhook address is taking no more requests for now (HTTP 429).", payload };
	if (status < 200 || status >= 300) return { state: "failed", code: "provider", message: `The webhook address answered HTTP ${status}.`, payload };

	let said: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(bodyText) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) said = parsed as Record<string, unknown>;
	} catch {
		// Not JSON (Zapier answers plain text): the 2xx alone is the receipt.
	}
	const id = short(said.id, 200);
	const postUrl = httpUrl(said.url);
	const response = { status, ...(id ? { id } : {}), ...(postUrl ? { url: postUrl } : {}) };
	const state = typeof said.status === "string" ? said.status.trim().toLowerCase() : "";
	if (state === "failed") {
		return {
			state: "failed",
			code: "provider",
			message: short(said.message, 300) ?? short(said.error, 300) ?? "The webhook's receiver reported that the post failed.",
			payload,
			response,
		};
	}
	return { state: state === "accepted" ? "accepted" : "published", externalPostId: id, postUrl, payload, response };
}

/** At most `max` bytes of an answer, as text; the rest is dropped and the socket let go. */
async function readCapped(res: Response, max: number): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < max) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			chunks.push(value.subarray(0, max - total));
			total += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return Buffer.concat(chunks).toString("utf8");
}

export function isTimeout(err: unknown): boolean {
	const name = (err as { name?: string } | null)?.name;
	return name === "AbortError" || name === "TimeoutError";
}

/**
 * Send one signed post. The address is checked again here, whatever was
 * checked when it was saved: a host name can come to resolve somewhere else.
 * Throws what the request throws (PublicUrlRefused, a timeout, a failed fetch).
 */
export async function sendWebhook(
	target: { url: string; secret: string },
	rawBody: string,
	opts: { timestamp: number; idempotencyKey: string; request?: WebhookRequest; net?: PublicRequestDeps; timeoutMs?: number },
): Promise<{ status: number; bodyText: string }> {
	const url = webhookAddress(target.url);
	const res = await (opts.request ?? requestPublicUrl)(
		url,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				"User-Agent": "ActionEditor-Webhook/1",
				[WEBHOOK_SIGNATURE_HEADER]: signWebhookBody(target.secret, rawBody),
				[WEBHOOK_TIMESTAMP_HEADER]: String(opts.timestamp),
				[WEBHOOK_IDEMPOTENCY_HEADER]: opts.idempotencyKey,
			},
			body: rawBody,
			// Covers the lookup, the connection, the answer and its body.
			signal: AbortSignal.timeout(opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS),
		},
		opts.net,
	);
	return { status: res.status, bodyText: await readCapped(res, ANSWER_MAX_BYTES) };
}
