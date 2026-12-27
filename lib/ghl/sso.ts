import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "crypto";

/**
 * What we keep of the SSO payload HighLevel sends its embedded pages. Which fields are there
 * depends on the HighLevel context (agency or location). Only these are read; anything else in
 * the payload is dropped.
 */
export interface GhlSsoContext {
	userId?: string;
	companyId?: string;
	activeLocation?: string;
	role?: string;
	type?: string;
	userName?: string;
	email?: string;
}

/** The one error every bad payload gets, whatever is wrong with it. */
const INVALID_SSO_PAYLOAD = "Invalid SSO payload";

/** Longest payload read, in base64 characters. HighLevel's are a few hundred. */
const SSO_PAYLOAD_MAX_CHARS = 8192;

/** A HighLevel id (user, company, location): letters and digits. Nothing else is taken as one. */
const SSO_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** `role` and `type`: a short word ("admin", "user", "agency", "account"). */
const SSO_WORD = /^[A-Za-z][A-Za-z _-]{0,39}$/;
const SSO_TEXT_MAX_CHARS = 320;

/**
 * True when a JSON object's text names one of its own keys twice. `JSON.parse` keeps the last
 * one without saying so, which is what a tampered payload relies on to put a second
 * `companyId` after HighLevel's.
 */
function repeatsTopLevelKey(json: string): boolean {
	const seen = new Set<string>();
	let depth = 0;
	let keyNext = false;
	for (let i = 0; i < json.length; i++) {
		const c = json[i];
		if (c === '"') {
			const start = i;
			for (i++; i < json.length && json[i] !== '"'; i++) {
				if (json[i] === "\\") i++;
			}
			if (depth === 1 && keyNext) {
				const key = JSON.parse(json.slice(start, i + 1)) as string;
				if (seen.has(key)) return true;
				seen.add(key);
				keyNext = false;
			}
		} else if (c === "{" || c === "[") {
			depth++;
			if (depth === 1) keyNext = c === "{";
		} else if (c === "}" || c === "]") {
			depth--;
		} else if (c === "," && depth === 1) {
			keyNext = true;
		}
	}
	return false;
}

/** One field of the payload: absent (or null, or ""), or a string that passes `ok`. Anything else throws. */
function ssoField(data: Record<string, unknown>, key: keyof GhlSsoContext, ok: (value: string) => boolean): string | undefined {
	const value = data[key];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || !ok(value)) throw new Error(INVALID_SSO_PAYLOAD);
	return value;
}

/**
 * Decrypt the AES-256-CBC "Salted__" payload HighLevel sends to embedded custom pages via
 * postMessage, and return the fields we read from it.
 *
 * The format is HighLevel's (CryptoJS's passphrase form) and has no integrity check: there
 * is no MAC, so the ciphertext can be altered and still decrypt. An altered block comes out as
 * 16 random bytes, and whoever holds one real payload of their own knows its plaintext. So
 * what decrypts is trusted only when all of it reads as HighLevel wrote it:
 *
 *  - strict UTF-8 (random bytes rarely are: Node's default decoding would let them through),
 *  - one JSON object, no key twice,
 *  - `userId`, `companyId` and `activeLocation` shaped like HighLevel ids, `role` and `type`
 *    like the short words they are.
 *
 * Every failure throws the same error: a caller that could tell bad padding from bad JSON
 * could decrypt, and then write, any payload it liked (a padding oracle). Callers must answer
 * the same way too, and must never send back text from the payload other than the ids.
 *
 * This narrows forgery; it cannot end it. See `verifyGhlSsoFrom` (lib/ghl/sso-attempts.ts)
 * for the limit on failed tries, and lib/ghl/subaccount-links.ts for what a payload can open.
 */
export function decryptSsoPayload(
	base64Payload: string,
	password: string,
): GhlSsoContext {
	try {
		if (typeof base64Payload !== "string" || base64Payload.length > SSO_PAYLOAD_MAX_CHARS) {
			throw new Error(INVALID_SSO_PAYLOAD);
		}
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64Payload)) throw new Error(INVALID_SSO_PAYLOAD);
		const encryptedBuffer = Buffer.from(base64Payload, "base64");

		// OpenSSL "Salted__" format: first 8 bytes = "Salted__", next 8 = salt, then whole blocks.
		if (encryptedBuffer.length < 32 || encryptedBuffer.length % 16 !== 0) throw new Error(INVALID_SSO_PAYLOAD);
		if (encryptedBuffer.subarray(0, 8).toString("latin1") !== "Salted__") throw new Error(INVALID_SSO_PAYLOAD);

		const salt = encryptedBuffer.subarray(8, 16);
		const encrypted = encryptedBuffer.subarray(16);

		const { key, iv } = evpBytesToKey(password, salt, 32, 16);

		const decipher = createDecipheriv("aes-256-cbc", key, iv);
		const decrypted = Buffer.concat([
			decipher.update(encrypted),
			decipher.final(),
		]);

		const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decrypted);
		const data = JSON.parse(json) as unknown;
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(INVALID_SSO_PAYLOAD);
		if (repeatsTopLevelKey(json)) throw new Error(INVALID_SSO_PAYLOAD);

		const d = data as Record<string, unknown>;
		const isId = (v: string) => SSO_ID.test(v);
		const isWord = (v: string) => SSO_WORD.test(v);
		const isText = (v: string) => v.length <= SSO_TEXT_MAX_CHARS;
		const context: GhlSsoContext = {
			userId: ssoField(d, "userId", isId),
			companyId: ssoField(d, "companyId", isId),
			activeLocation: ssoField(d, "activeLocation", isId),
			role: ssoField(d, "role", isWord),
			type: ssoField(d, "type", isWord),
			userName: ssoField(d, "userName", isText),
			email: ssoField(d, "email", isText),
		};
		for (const k of Object.keys(context) as Array<keyof GhlSsoContext>) {
			if (context[k] === undefined) delete context[k];
		}
		return context;
	} catch {
		throw new Error(INVALID_SSO_PAYLOAD);
	}
}

/**
 * OpenSSL EVP_BytesToKey (MD5-based). Matches `openssl enc -aes-256-cbc`.
 */
function evpBytesToKey(
	password: string,
	salt: Buffer,
	keyLen: number,
	ivLen: number,
): { key: Buffer; iv: Buffer } {
	const totalLen = keyLen + ivLen;
	const result: Buffer[] = [];
	let lastHash: Buffer = Buffer.alloc(0);
	let totalBytes = 0;

	while (totalBytes < totalLen) {
		const h = createHash("md5");
		if (lastHash.length > 0) h.update(lastHash);
		h.update(password, "utf8");
		h.update(salt);
		lastHash = h.digest();
		result.push(lastHash);
		totalBytes += lastHash.length;
	}

	const combined = Buffer.concat(result);
	return {
		key: combined.subarray(0, keyLen),
		iv: combined.subarray(keyLen, keyLen + ivLen),
	};
}

/**
 * Verify a GHL SSO payload and return the decrypted context. Returns null if
 * the shared secret is missing or the payload is bad in any way (one answer for all of them).
 * A route that takes a payload from a request reads it through `verifyGhlSsoFrom`
 * (lib/ghl/sso-attempts.ts), which also limits failed tries.
 */
export function verifyGhlSso(payload: string | null | undefined): GhlSsoContext | null {
	if (!payload) return null;
	const secret = process.env.GHL_SHARED_SECRET;
	if (!secret) return null;
	try {
		return decryptSsoPayload(payload, secret);
	} catch {
		return null;
	}
}

/**
 * HMAC-sign an arbitrary JSON-serializable object to carry through an OAuth
 * `state` round-trip. Keyed on GHL_SHARED_SECRET so we don't need an extra
 * env var. Format: base64url(json).base64url(hmac-sha256).
 *
 * The session cookie is signed the same way, so every payload must say what it
 * is (a `k`), carry an `exp`, and name its account with a key other than
 * `userId` (by convention `u`): `readSessionCookie` refuses anything that is
 * not marked as a session, but a blob shaped like an old session cookie
 * (`{ userId, exp }`) still passes until 2027-01-08.
 */
export function signState(data: unknown): string {
	const secret = process.env.GHL_SHARED_SECRET;
	if (!secret) throw new Error("GHL_SHARED_SECRET is required");
	const json = JSON.stringify(data);
	const payload = Buffer.from(json).toString("base64url");
	const sig = createHmac("sha256", secret).update(payload).digest("base64url");
	return `${payload}.${sig}`;
}

/**
 * Verify an HMAC-signed state string and return the decoded object. Returns
 * null on any mismatch (bad signature, missing secret, malformed payload).
 */
export function verifyState<T = unknown>(signed: string | null | undefined): T | null {
	if (!signed) return null;
	const secret = process.env.GHL_SHARED_SECRET;
	if (!secret) return null;
	const [payload, sig] = signed.split(".");
	if (!payload || !sig) return null;
	const expected = createHmac("sha256", secret).update(payload).digest("base64url");
	const sigBuf = Buffer.from(sig, "base64url");
	const expectedBuf = Buffer.from(expected, "base64url");
	if (sigBuf.length !== expectedBuf.length) return null;
	try {
		if (!timingSafeEqual(sigBuf, expectedBuf)) return null;
	} catch {
		return null;
	}
	try {
		return JSON.parse(Buffer.from(payload, "base64url").toString()) as T;
	} catch {
		return null;
	}
}

/**
 * Name of the HTTP-only session cookie: which account is signed in in this
 * browser. Signed with GHL_SHARED_SECRET so it
 * cannot be forged client-side.
 */
export const SESSION_COOKIE = "ae_session";

/** 30 days. */
export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

/**
 * The `k` every session cookie carries. `signState` signs any object with the same key, so a
 * cookie must say what it is: without the mark, any signed blob holding a `userId` (an OAuth
 * state, a link token) would pass as a sign-in for that account.
 */
export const SESSION_COOKIE_KIND = "session";

export type SessionCookiePayload = {
	k: typeof SESSION_COOKIE_KIND;
	userId: string;
	/** Epoch ms at which this cookie should be considered expired. Required. */
	exp: number;
	/**
	 * Set when the cookie was made for a worker box's page (`/worker/authorize`) and not by
	 * the person signing in. A box acts as the job's user for everything else; routes that
	 * must only answer the person (their own AI keys) refuse a cookie that carries it.
	 * Any cookie made from such a one (a renewal, a trade in HighLevel's frame) keeps it.
	 */
	from?: "box";
	/**
	 * Epoch ms the cookie was signed at. Optional: cookies signed before 2026-12-08 have none.
	 * `exp - iat` below the full lifetime marks a cookie made with a shorter one (a worker box's,
	 * or an account picked in HighLevel's frame), which the experience layout does not renew
	 * (`sessionCookieNeedsWrite`).
	 */
	iat?: number;
	/**
	 * The database the account belongs to: the host of `PUBLIC_SUPABASE_URL` when the cookie
	 * was signed (see {@link sessionCookieDatabase}). Absent only where no database is set.
	 */
	db?: string;
};

/** Every key a session cookie may carry. Anything else in it means it is not one. */
const SESSION_COOKIE_KEYS: ReadonlySet<string> = new Set(["k", "userId", "exp", "from", "iat", "db"]);

/**
 * Which database a session cookie is good for: the host of `PUBLIC_SUPABASE_URL`, or "" when
 * none is set. A cookie names an account by its id in one database, and the same address
 * can move to another (actioneditor.com moved from Vercel's project to AI Studio's on
 * 2026-12-10, and the browsers that had signed in kept their cookies). A cookie read
 * against another database, or one signed before cookies said (no `db`), is no session: the
 * person signs in again. Without this the account id it carries had no `users` row, so a
 * page showed as signed in and every write for that account failed.
 */
export function sessionCookieDatabase(): string {
	const raw = process.env.PUBLIC_SUPABASE_URL;
	if (!raw) return "";
	try {
		return new URL(raw).host.toLowerCase();
	} catch {
		return "";
	}
}

/**
 * Cookies signed before the `k` mark existed were `{ userId, exp }`, with `from: "box"` since
 * 2026-12-02; no other key was ever in one. Until this date such a cookie is still read, so
 * the deploy that added the mark did not sign everyone out; the editor writes the new shape
 * when it sees one (`sessionCookieNeedsWrite`). Cookies last 30 days, so every unmarked
 * cookie has expired by then: delete this constant, `LEGACY_SESSION_COOKIE_KEYS` and the
 * legacy branch of `readSessionCookiePayload` after 2027-01-08.
 */
export const LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS = Date.parse("2027-01-08T00:00:00Z");
const LEGACY_SESSION_COOKIE_KEYS: ReadonlySet<string> = new Set(["userId", "exp", "from"]);

/** Clock difference between the machine that signed a cookie and the one reading it. */
const SESSION_COOKIE_EXP_SLACK_MS = 5 * 60 * 1000;

/**
 * Seconds a session cookie made with `lifetimeSeconds` lasts: whole seconds, at least one,
 * never more than {@link SESSION_COOKIE_MAX_AGE}. Absent or not a number: the full lifetime.
 */
export function sessionCookieLifetimeSeconds(lifetimeSeconds?: number): number {
	if (typeof lifetimeSeconds !== "number" || !Number.isFinite(lifetimeSeconds)) return SESSION_COOKIE_MAX_AGE;
	return Math.min(SESSION_COOKIE_MAX_AGE, Math.max(1, Math.floor(lifetimeSeconds)));
}

/**
 * Sign the account id into a string suitable for a cookie value. `fromBox` marks a cookie
 * made for a worker box's page (see `SessionCookiePayload.from`). `lifetimeSeconds` makes a
 * cookie that runs out sooner than the default 30 days (capped at it; see
 * {@link sessionCookieLifetimeSeconds}): pass the same value to `serializeSessionCookie` as
 * `maxAge` so the browser drops it when it stops being good.
 */
export function signSessionCookie(
	userId: string,
	options: { fromBox?: boolean; lifetimeSeconds?: number } = {},
): string {
	const now = Date.now();
	const db = sessionCookieDatabase();
	return signState({
		k: SESSION_COOKIE_KIND,
		userId,
		exp: now + sessionCookieLifetimeSeconds(options.lifetimeSeconds) * 1000,
		...(options.fromBox ? { from: "box" as const } : {}),
		iat: now,
		...(db ? { db } : {}),
	} satisfies SessionCookiePayload);
}

/**
 * True for a good cookie made with a shorter lifetime than the default (a worker box's hour,
 * HighLevel's seven days): `exp - iat` short of the full 30 days. Cookies without `iat` count
 * as full ones.
 */
export function sessionCookieIsShortLived(payload: Pick<SessionCookiePayload, "exp" | "iat">): boolean {
	if (typeof payload.iat !== "number") return false;
	return payload.exp - payload.iat < SESSION_COOKIE_MAX_AGE * 1000;
}

/** A session cookie that verified. `legacy`: signed before the `k` mark, so due a rewrite. */
export type SessionCookieRead = SessionCookiePayload & { legacy: boolean };

/**
 * Verify a session cookie and return what it says, or null when it is not a good session
 * cookie: bad signature, no `k: "session"` mark (outside the legacy rule above), no numeric
 * `exp`, expired, an `exp` further out than a cookie lives, made for another database (or
 * for none, where this server has one: {@link sessionCookieDatabase}), or any key a session
 * cookie never has (`purpose`, `kind`, `next`, `jti`…: those are other signed things).
 */
export function readSessionCookiePayload(
	value: string | null | undefined,
	now: number = Date.now(),
): SessionCookieRead | null {
	const data = verifyState<unknown>(value);
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const d = data as Record<string, unknown>;
	if (typeof d.userId !== "string" || !d.userId) return null;
	if (typeof d.exp !== "number" || !Number.isFinite(d.exp) || d.exp <= now) return null;
	if (d.exp > now + SESSION_COOKIE_MAX_AGE * 1000 + SESSION_COOKIE_EXP_SLACK_MS) return null;
	if (d.from !== undefined && d.from !== "box") return null;
	if (d.iat !== undefined) {
		if (typeof d.iat !== "number" || !Number.isFinite(d.iat)) return null;
		if (d.iat > now + SESSION_COOKIE_EXP_SLACK_MS || d.iat >= d.exp) return null;
	}
	if (d.db !== undefined && (typeof d.db !== "string" || !d.db)) return null;
	if ((d.db ?? "") !== sessionCookieDatabase()) return null;
	const keys = Object.keys(d);
	let legacy: boolean;
	if (d.k === SESSION_COOKIE_KIND) {
		if (!keys.every((key) => SESSION_COOKIE_KEYS.has(key))) return null;
		legacy = false;
	} else if (!("k" in d) && now < LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS) {
		if (!keys.every((key) => LEGACY_SESSION_COOKIE_KEYS.has(key))) return null;
		legacy = true;
	} else {
		return null;
	}
	return {
		k: SESSION_COOKIE_KIND,
		userId: d.userId,
		exp: d.exp,
		...(d.from === "box" ? { from: "box" as const } : {}),
		...(typeof d.iat === "number" ? { iat: d.iat } : {}),
		...(typeof d.db === "string" ? { db: d.db } : {}),
		legacy,
	};
}

/**
 * True when this is a good session cookie that was made for a worker box's page. False for
 * a person's sign-in, and for no cookie or one that does not verify (which is no session at all).
 */
export function sessionCookieIsFromBox(value: string | null | undefined): boolean {
	return readSessionCookiePayload(value)?.from === "box";
}

/**
 * Verify and extract the account id from a cookie value. Returns null if
 * the signature is invalid, the cookie is missing, it has expired, or it is
 * not a session cookie at all (see `readSessionCookiePayload`).
 */
export function readSessionCookie(
	value: string | null | undefined,
): string | null {
	return readSessionCookiePayload(value)?.userId ?? null;
}

/**
 * The `Max-Age` for a session cookie value: the seconds its `exp` has left, so a cookie signed
 * with a shorter lifetime leaves the browser when it stops being good. The full lifetime for
 * anything that does not read as a session cookie (an empty value is cleared with maxAge 0).
 */
function sessionCookieMaxAgeFor(value: string, now: number = Date.now()): number {
	const payload = value ? readSessionCookiePayload(value, now) : null;
	if (!payload) return SESSION_COOKIE_MAX_AGE;
	return Math.min(SESSION_COOKIE_MAX_AGE, Math.max(1, Math.ceil((payload.exp - now) / 1000)));
}

/**
 * Serialize a `Set-Cookie` header value for the session cookie.
 *
 * The cookie is set `SameSite=None; Secure` because this app is embedded in a
 * GHL iframe served from a different origin, and cookies must be allowed in
 * cross-site iframe contexts. `HttpOnly` prevents client-side JS from reading
 * the signed value — the browser still sends it on fetches to our API.
 */
export function serializeSessionCookie(
	value: string,
	options: { maxAge?: number; partitioned?: boolean } = {},
): string {
	const maxAge = options.maxAge ?? sessionCookieMaxAgeFor(value);
	const parts = [
		`${SESSION_COOKIE}=${value}`,
		"Path=/",
		"HttpOnly",
		"Secure",
		"SameSite=None",
		`Max-Age=${maxAge}`,
	];
	// Partitioned (CHIPS) only when the *response* is for a request that
	// originated inside the embed (the HighLevel iframe). A popup or top-level
	// OAuth callback is first-party — Partitioned there stores the cookie in
	// the wrong jar and the iframe never sees it.
	if (options.partitioned) parts.push("Partitioned");
	return parts.join("; ");
}

/**
 * `Set-Cookie` header value to clear the session cookie.
 */
export function clearSessionCookieHeader(): string {
	return serializeSessionCookie("", { maxAge: 0 });
}

/** Clear both the first-party and CHIPS copies of the session cookie. */
export function clearSessionCookieHeaders(): string[] {
	return [
		serializeSessionCookie("", { maxAge: 0 }),
		serializeSessionCookie("", { maxAge: 0, partitioned: true }),
	];
}
