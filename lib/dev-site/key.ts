/**
 * The local development key of a site (docs/local-development.md).
 *
 * A site's owner creates one on the site page (/admin → Site → Local
 * development). A server on the owner's own computer then reaches the site's
 * database through the site's gateway (lib/dev-site/gateway.ts) with it,
 * because a hosted site does not hand out its database key.
 *
 * The key holds no secret of the site: `aedev_<expires>.<id>.<signature>`,
 * signed with the site's session secret. The site stores only the id of the
 * one key it accepts (the `localDevelopmentKeyId` setting), so making a new
 * key, or switching local development off, ends the old one. Pure.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const DEV_SITE_KEY_PREFIX = "aedev";
/** How long a new key works. */
export const DEV_SITE_KEY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const KEY_ID = /^[a-f0-9]{32}$/;

export function isDevSiteKeyId(value: unknown): value is string {
	return typeof value === "string" && KEY_ID.test(value);
}

export function newDevSiteKeyId(): string {
	return randomBytes(16).toString("hex");
}

function signature(secret: string, expiresAtSec: number, keyId: string): string {
	return createHmac("sha256", secret).update(`ae-dev-site-key\n${expiresAtSec}\n${keyId}`).digest("base64url");
}

export function mintDevSiteKey(opts: { secret: string; keyId: string; expiresAt: number }): string {
	if (!opts.secret) throw new Error("The site has no session secret (GHL_SHARED_SECRET).");
	if (!isDevSiteKeyId(opts.keyId)) throw new Error("Not a key id.");
	const exp = Math.floor(opts.expiresAt / 1000);
	return `${DEV_SITE_KEY_PREFIX}_${exp}.${opts.keyId}.${signature(opts.secret, exp, opts.keyId)}`;
}

export function looksLikeDevSiteKey(value: string | null | undefined): boolean {
	return typeof value === "string" && value.startsWith(`${DEV_SITE_KEY_PREFIX}_`);
}

export type DevSiteKeyCheck = { ok: true; expiresAt: number } | { ok: false; reason: "off" | "malformed" | "signature" | "expired" | "replaced" };

/**
 * Whether `key` is the one this site accepts now: local development is on
 * (`acceptedKeyId` is set), the signature is the site's, the key has not
 * expired, and it is the newest key made.
 */
export function checkDevSiteKey(
	key: string | null | undefined,
	opts: { secret: string | undefined; acceptedKeyId: string | null; now?: number },
): DevSiteKeyCheck {
	if (!opts.secret || !opts.acceptedKeyId) return { ok: false, reason: "off" };
	const prefix = `${DEV_SITE_KEY_PREFIX}_`;
	const parts = typeof key === "string" && key.startsWith(prefix) ? key.slice(prefix.length).split(".") : [];
	if (parts.length !== 3 || !/^\d{1,12}$/.test(parts[0] as string)) return { ok: false, reason: "malformed" };
	const exp = Number(parts[0]);
	const keyId = parts[1] as string;
	if (!Number.isSafeInteger(exp) || exp <= 0 || !isDevSiteKeyId(keyId)) return { ok: false, reason: "malformed" };
	const given = Buffer.from(parts[2] as string);
	const expected = Buffer.from(signature(opts.secret, exp, keyId));
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "signature" };
	if (exp * 1000 <= (opts.now ?? Date.now())) return { ok: false, reason: "expired" };
	if (keyId !== opts.acceptedKeyId) return { ok: false, reason: "replaced" };
	return { ok: true, expiresAt: exp * 1000 };
}
