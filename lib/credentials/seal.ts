/**
 * Encryption for a credential kept in a table: AES-256-GCM, one helper.
 *
 * A sealed value is `v2.<kid>.<payload>`: `kid` names the key that sealed it and `payload` is
 * base64url of iv (12 bytes), auth tag (16 bytes) and ciphertext.
 *
 * - `purpose` names the store ("provider-credentials"). Each purpose has its own derived key, so
 *   a value sealed for one store does not open in another.
 * - `aad` binds the value to its row ("<userId>:<provider>"): copied to another row, it does not open.
 * - The secret is `CREDENTIALS_KEY`. `CREDENTIALS_KEY_PREVIOUS` still opens what it sealed, so a
 *   key can be rotated: open with the old, seal again with the new (`sealedWithCurrentKey`).
 * - With no `CREDENTIALS_KEY`, the key is derived from `GHL_SHARED_SECRET` under its own kid
 *   ("ghl"), so an install works before the new variable is set, and what it sealed still opens
 *   after `CREDENTIALS_KEY` is added.
 *
 * Losing the secret orphans every value sealed with it.
 *
 * The older stores (lib/gpu/machine-connection.ts, lib/storage/connections.ts) keep their own
 * `v1.` form and are not read here.
 *
 * Server only.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

type Env = Record<string, string | undefined>;

/** This install has no secret to seal with: neither CREDENTIALS_KEY nor GHL_SHARED_SECRET is set. */
export class CredentialsKeyMissing extends Error {
	constructor(message = "CREDENTIALS_KEY (or GHL_SHARED_SECRET) is required to keep a credential") {
		super(message);
		this.name = "CredentialsKeyMissing";
	}
}

/** A stored value that does not open: another row's, another purpose's, damaged, or sealed with a key this install no longer has. */
export class CredentialsUnreadable extends Error {
	constructor(message = "The stored credential could not be read") {
		super(message);
		this.name = "CredentialsUnreadable";
	}
}

/** The kid of everything sealed with the GHL_SHARED_SECRET fallback. */
const FALLBACK_KID = "ghl";

interface SealKey {
	kid: string;
	secret: string;
}

/** A short, stable name for a CREDENTIALS_KEY value. It says which key sealed a value, and nothing about the key. */
function kidOf(secret: string): string {
	return `k${createHash("sha256").update(`credentials-kid:${secret}`).digest("hex").slice(0, 8)}`;
}

/** The keys this install holds, the one that seals first. */
function keys(env: Env): SealKey[] {
	const out: SealKey[] = [];
	const current = env.CREDENTIALS_KEY?.trim();
	const previous = env.CREDENTIALS_KEY_PREVIOUS?.trim();
	const shared = env.GHL_SHARED_SECRET?.trim();
	if (current) out.push({ kid: kidOf(current), secret: current });
	if (previous && previous !== current) out.push({ kid: kidOf(previous), secret: previous });
	if (shared) out.push({ kid: FALLBACK_KID, secret: shared });
	return out;
}

function derive(key: SealKey, purpose: string): Buffer {
	return Buffer.from(hkdfSync("sha256", key.secret, "", `ae-credentials:${key.kid}:${purpose}`, 32));
}

function bound(purpose: string, aad: string): Buffer {
	return Buffer.from(`${purpose}\n${aad}`, "utf8");
}

/** Whether this install can seal at all. */
export function canSeal(env: Env = process.env): boolean {
	return keys(env).length > 0;
}

/** Encrypt `plain` for one store and one row. Throws `CredentialsKeyMissing` when no secret is set. */
export function seal(purpose: string, aad: string, plain: string, env: Env = process.env): string {
	const key = keys(env)[0];
	if (!key) throw new CredentialsKeyMissing();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", derive(key, purpose), iv);
	cipher.setAAD(bound(purpose, aad));
	const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	return `v2.${key.kid}.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

/**
 * Decrypt what `seal` made, with the same purpose and aad. Throws `CredentialsKeyMissing` when
 * no secret is set, and `CredentialsUnreadable` for anything that does not open.
 */
export function open(purpose: string, aad: string, stored: string, env: Env = process.env): string {
	const held = keys(env);
	if (held.length === 0) throw new CredentialsKeyMissing();
	const parts = typeof stored === "string" ? stored.split(".") : [];
	if (parts.length !== 3 || parts[0] !== "v2") throw new CredentialsUnreadable();
	const key = held.find((k) => k.kid === parts[1]);
	if (!key) throw new CredentialsUnreadable("The stored credential was sealed with a key this install does not have");
	const buf = Buffer.from(parts[2], "base64url");
	if (buf.length < 28) throw new CredentialsUnreadable();
	try {
		const decipher = createDecipheriv("aes-256-gcm", derive(key, purpose), buf.subarray(0, 12));
		decipher.setAAD(bound(purpose, aad));
		decipher.setAuthTag(buf.subarray(12, 28));
		return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
	} catch {
		throw new CredentialsUnreadable();
	}
}

/** False for a value an older key sealed (the previous key, or the fallback once CREDENTIALS_KEY is set): open it and seal it again. */
export function sealedWithCurrentKey(stored: string, env: Env = process.env): boolean {
	const key = keys(env)[0];
	return !!key && typeof stored === "string" && stored.startsWith(`v2.${key.kid}.`);
}
