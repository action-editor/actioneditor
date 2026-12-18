/**
 * HighLevel signs its marketplace webhooks (INSTALL, UNINSTALL, …) with
 * Ed25519 and sends the signature, base64, in `X-GHL-Signature`. The public
 * keys are the ones HighLevel publishes in its webhook integration guide
 * (https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide/index.html).
 * The older RSA `X-WH-Signature` was retired on 2026-09-01 and is not accepted.
 *
 * The guide's sample checks `JSON.stringify(req.body)`; the bytes HighLevel
 * signs are the body as sent, which that equals when HighLevel sends compact
 * JSON. Both are tried, so either reading of the guide passes.
 */

import { createPublicKey, verify } from "node:crypto";

export const GHL_SIGNATURE_HEADER = "x-ghl-signature";

/**
 * HighLevel's signing keys. It rotates to the second on 2026-12-21 07:30 UTC
 * (webhook integration guide); both are accepted, so nothing breaks at the
 * switch whatever the clocks say. Drop the first once the rotation is done.
 */
const GHL_WEBHOOK_PUBLIC_KEYS = [
	"MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=",
	"MCowBQYDK2VwAyEAzhX2Zu2n99HuGVhwjXS13e9gkypdaI/p6YN8XLpFLOY=",
].map((b64) => `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`);

let keys: ReturnType<typeof createPublicKey>[] | null = null;
function publicKeys() {
	keys ??= GHL_WEBHOOK_PUBLIC_KEYS.map((pem) => createPublicKey(pem));
	return keys;
}

/** Whether `signature` (base64) is HighLevel's signature of this body. */
export function verifyGhlWebhook(rawBody: string, signature: string | null, publicKeyPem?: string): boolean {
	if (!signature) return false;
	let sig: Buffer;
	try {
		sig = Buffer.from(signature.trim(), "base64");
	} catch {
		return false;
	}
	if (sig.length !== 64) return false;
	const ks = publicKeyPem ? [createPublicKey(publicKeyPem)] : publicKeys();
	const candidates = [rawBody];
	try {
		const compact = JSON.stringify(JSON.parse(rawBody));
		if (compact !== rawBody) candidates.push(compact);
	} catch {
		// Not JSON: only the body as sent.
	}
	return candidates.some((body) =>
		ks.some((k) => {
			try {
				return verify(null, Buffer.from(body, "utf8"), k, sig);
			} catch {
				return false;
			}
		}),
	);
}
