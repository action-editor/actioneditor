/**
 * The older `v1.` form three stores used before lib/credentials/seal.ts:
 * AES-256-GCM under sha256("<label>:" + GHL_SHARED_SECRET), no additional
 * authenticated data. A `v1.` value is not bound to its row, so it is only
 * read now, never written by those stores (they seal `v2.` values, bound to
 * the row, and replace a `v1.` value the next time they write the row).
 *
 * `v1.<payload>` and seal.ts's `v2.<kid>.<payload>` are told apart by their
 * prefix ({@link isLegacyV1}).
 *
 * Server only.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** Whether a stored value is the older unbound `v1.` form. */
export function isLegacyV1(stored: unknown): stored is string {
	return typeof stored === "string" && stored.startsWith("v1.") && stored.split(".").length === 2;
}

function legacyKey(label: string, secret: string): Buffer {
	return createHash("sha256").update(`${label}:${secret}`).digest();
}

/**
 * Write a `v1.` value. Kept for callers outside the three stores that still
 * use the old form (and for tests making an old row); the stores seal `v2.`.
 */
export function sealLegacyV1(label: string, plain: string, secret: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", legacyKey(label, secret), iv);
	const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

/** Read a `v1.` value. Throws when it is not one or does not open. */
export function openLegacyV1(label: string, stored: string, secret: string): string {
	const [v, payload] = stored.split(".");
	if (v !== "v1" || !payload) throw new Error("Not a v1 value");
	const buf = Buffer.from(payload, "base64url");
	const decipher = createDecipheriv("aes-256-gcm", legacyKey(label, secret), buf.subarray(0, 12));
	decipher.setAuthTag(buf.subarray(12, 28));
	return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}
