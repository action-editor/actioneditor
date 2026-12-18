/**
 * "Sign out everywhere": a session cookie signed before its account's
 * `users.sessions_valid_after` is no longer a session.
 *
 * The check is made once, in the request path both builds share (proxy.ts →
 * `updateSession` in lib/supabase/middleware.ts), and not in each of the ~135
 * places that read the cookie: a revoked cookie is taken off the request
 * before any route or page runs, so every `readSessionCookie` caller sees no
 * cookie, exactly as for an expired one (API routes answer their own 401,
 * pages show the signed-out view), and the browser is told to drop it.
 *
 * Cost: the cookie's HMAC is checked (it is anyway, downstream) and a Map is
 * read. The `sessions_valid_after` value is read from the database at most
 * once per account per {@link SESSIONS_VALID_AFTER_TTL_MS} per server instance
 * (a Vercel function instance, a Workers isolate: neither shares memory), so a
 * revoked cookie can keep working on an instance that read the value just
 * before the revocation for up to that long. The instance that made the
 * revocation knows at once (`noteSessionsValidAfter`).
 *
 * Fails open: when the database cannot answer (an outage, a timeout, no
 * service key), the cookie is let through, so a database blip never signs
 * everyone out; the miss is remembered for {@link SESSIONS_VALID_AFTER_ERROR_TTL_MS}
 * so an outage does not add a timed-out read to every request. Fails closed
 * on a definite answer: an issue time before the account's
 * `sessions_valid_after` drops the cookie.
 *
 * The column may not exist yet (the migration is applied by hand): Postgres
 * 42703 (or PostgREST's PGRST204) reads as "never revoked".
 *
 * Nothing here reads the request through src/web/request.ts, so proxy.ts can use it.
 */
import {
	readSessionCookiePayload,
	SESSION_COOKIE,
	SESSION_COOKIE_MAX_AGE,
	type SessionCookiePayload,
	signSessionCookie,
	sessionCookieIsShortLived,
} from "@/lib/ghl/sso";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

/** How long one instance trusts a `sessions_valid_after` it read. The worst-case delay of a revocation. */
export const SESSIONS_VALID_AFTER_TTL_MS = 60_000;
/** How long one instance lets cookies through without asking again after the database did not answer. */
export const SESSIONS_VALID_AFTER_ERROR_TTL_MS = 10_000;
/** The lookup gives up after this; the request then goes on (fail open). */
export const SESSIONS_VALID_AFTER_TIMEOUT_MS = 1_500;
/**
 * The longest a revoked cookie can still pass the proxy on an instance that answered from its
 * cache: the cache's life plus a lookup that was in flight when the revocation was written.
 */
export const SESSION_REVOCATION_MAX_DELAY_MS = SESSIONS_VALID_AFTER_TTL_MS + SESSIONS_VALID_AFTER_TIMEOUT_MS;
/** Accounts remembered per instance; the oldest is forgotten first. */
const CACHE_MAX_ENTRIES = 5_000;

/**
 * When a session cookie was signed: its `iat`, or for a cookie from before `iat` existed
 * (still read until `LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS`) `exp` less the full lifetime.
 */
export function sessionIssuedAt(payload: Pick<SessionCookiePayload, "exp" | "iat">): number {
	if (typeof payload.iat === "number") return payload.iat;
	return payload.exp - SESSION_COOKIE_MAX_AGE * 1000;
}

/**
 * Pure: whether a session signed at `issuedAt` is revoked by `validAfter` (epoch ms, or null
 * when the account never revoked). A session signed at the very millisecond is still good:
 * the revoking request signs its own fresh cookie after it writes the time.
 */
export function sessionIsRevoked(issuedAt: number, validAfter: number | null | undefined): boolean {
	if (typeof validAfter !== "number" || !Number.isFinite(validAfter)) return false;
	return issuedAt < validAfter;
}

/** Pure: a `sessions_valid_after` value from the database as epoch ms, or null. */
export function parseSessionsValidAfter(value: unknown): number | null {
	if (typeof value !== "string" || !value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

/** Pure: the error codes that mean the column (or table) is not there yet. */
export function isMissingColumnError(code: unknown): boolean {
	return code === "42703" || code === "PGRST204" || code === "42P01" || code === "PGRST205";
}

/**
 * `number`: the account's `sessions_valid_after`; `null`: none (never revoked, no such
 * account, or no column yet). Throws when the database did not give an answer.
 */
export type SessionsValidAfterLoader = (userId: string) => Promise<number | null>;

/**
 * Read `users.sessions_valid_after` straight from PostgREST: one small GET, no client to
 * build, and the same on Node and Workers. Throws on anything but an answer.
 */
export async function loadSessionsValidAfterFromDatabase(
	userId: string,
	opts: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<number | null> {
	const env = opts.env ?? process.env;
	const url = env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey(env);
	if (!url || !key) throw new Error("Supabase not configured");
	const doFetch = opts.fetchImpl ?? fetch;
	const res = await doFetch(
		`${url.replace(/\/+$/, "")}/rest/v1/users?select=sessions_valid_after&id=eq.${encodeURIComponent(userId)}&limit=1`,
		{
			headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
			signal: AbortSignal.timeout(opts.timeoutMs ?? SESSIONS_VALID_AFTER_TIMEOUT_MS),
		},
	);
	const body = (await res.json().catch(() => null)) as unknown;
	if (!res.ok) {
		const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
		if (isMissingColumnError(code)) return null;
		throw new Error(`sessions_valid_after lookup failed: ${res.status}`);
	}
	if (!Array.isArray(body)) throw new Error("sessions_valid_after lookup: unexpected answer");
	const row = body[0] as { sessions_valid_after?: unknown } | undefined;
	return parseSessionsValidAfter(row?.sessions_valid_after);
}

type CacheEntry = { value: number | null | undefined; until: number };

/**
 * A per-instance cache of `sessions_valid_after` by account. `undefined` from `get` means
 * "unknown" (the database did not answer): let the cookie through.
 */
export function createSessionsValidAfterCache(opts: {
	load: SessionsValidAfterLoader;
	now?: () => number;
	ttlMs?: number;
	errorTtlMs?: number;
	maxEntries?: number;
}) {
	const now = opts.now ?? Date.now;
	const ttl = opts.ttlMs ?? SESSIONS_VALID_AFTER_TTL_MS;
	const errorTtl = opts.errorTtlMs ?? SESSIONS_VALID_AFTER_ERROR_TTL_MS;
	const max = opts.maxEntries ?? CACHE_MAX_ENTRIES;
	const entries = new Map<string, CacheEntry>();
	const inFlight = new Map<string, Promise<number | null | undefined>>();

	function put(userId: string, value: number | null | undefined, forMs: number) {
		entries.delete(userId);
		entries.set(userId, { value, until: now() + forMs });
		while (entries.size > max) {
			const oldest = entries.keys().next().value;
			if (oldest === undefined) break;
			entries.delete(oldest);
		}
	}

	return {
		async get(userId: string): Promise<number | null | undefined> {
			const hit = entries.get(userId);
			if (hit && hit.until > now()) return hit.value;
			const pending = inFlight.get(userId);
			if (pending) return pending;
			const read = (async () => {
				try {
					const value = await opts.load(userId);
					put(userId, value, ttl);
					return value;
				} catch {
					put(userId, undefined, errorTtl);
					return undefined;
				} finally {
					inFlight.delete(userId);
				}
			})();
			inFlight.set(userId, read);
			return read;
		},
		/** This instance just wrote the value: use it at once. */
		set(userId: string, value: number | null) {
			put(userId, value, ttl);
		},
		clear() {
			entries.clear();
			inFlight.clear();
		},
		size() {
			return entries.size;
		},
	};
}

let loader: SessionsValidAfterLoader = (userId) => loadSessionsValidAfterFromDatabase(userId);
const cache = createSessionsValidAfterCache({ load: (userId) => loader(userId) });

/** Test seam: swap the database read (and start from an empty cache). Returns the one it replaced. */
export function setSessionsValidAfterLoaderForTests(next: SessionsValidAfterLoader): SessionsValidAfterLoader {
	const previous = loader;
	loader = next;
	cache.clear();
	return previous;
}

/** This instance wrote `sessions_valid_after` for an account: its own requests see it at once. */
export function noteSessionsValidAfter(userId: string, validAfter: number | null): void {
	cache.set(userId, validAfter);
}

/**
 * Pure apart from the cache: whether this cookie value is a good session cookie that its
 * account has since revoked. False for no cookie, a cookie that does not verify (nothing to
 * revoke: every reader refuses it already), and whenever the database cannot say.
 */
export async function sessionCookieIsRevoked(value: string | null | undefined): Promise<boolean> {
	if (!value) return false;
	const payload = readSessionCookiePayload(value);
	if (!payload) return false;
	const validAfter = await cache.get(payload.userId);
	return sessionIsRevoked(sessionIssuedAt(payload), validAfter);
}

/**
 * A fresh, uncached read for the rare places that turn an older proof into a new cookie
 * (`setSessionCookieAction`): true when a session signed at `issuedAt` has been revoked.
 * Fails open, like the proxy check.
 */
export async function sessionIssuedAtIsRevoked(userId: string, issuedAt: number): Promise<boolean> {
	try {
		const validAfter = await loader(userId);
		cache.set(userId, validAfter);
		return sessionIsRevoked(issuedAt, validAfter);
	} catch {
		return false;
	}
}

/** The request side proxy.ts hands over: its cookies can be read and deleted. */
type RequestWithCookies = {
	cookies: { get(name: string): { value: string } | undefined; delete(name: string): unknown };
};

/**
 * proxy.ts: when the request carries a revoked session cookie, take it off the request (so
 * nothing after sees it) and return true; the caller then tells the browser to drop it
 * ({@link clearRevokedSessionCookie}). False, and the request untouched, otherwise.
 */
export async function dropRevokedSessionCookie(request: RequestWithCookies): Promise<boolean> {
	const value = request.cookies.get(SESSION_COOKIE)?.value;
	if (!value) return false;
	if (!(await sessionCookieIsRevoked(value))) return false;
	request.cookies.delete(SESSION_COOKIE);
	return true;
}

/** The response side: cookies that can be set, and raw headers. */
type ResponseWithCookies = {
	headers: Headers;
	cookies: {
		set(cookie: {
			name: string;
			value: string;
			path?: string;
			httpOnly?: boolean;
			secure?: boolean;
			sameSite?: "none" | "lax" | "strict";
			maxAge?: number;
		}): unknown;
	};
};

/**
 * Tell the browser to drop both copies of the session cookie. The first-party copy goes
 * through `response.cookies`, which proxy.ts carries onto its rewrites; the Partitioned copy
 * (inside HighLevel's frame) is added as a header after it, since the cookie list keeps one
 * cookie per name. Returns the same response.
 */
export function clearRevokedSessionCookie<R extends ResponseWithCookies>(response: R): R {
	response.cookies.set({
		name: SESSION_COOKIE,
		value: "",
		path: "/",
		httpOnly: true,
		secure: true,
		sameSite: "none",
		maxAge: 0,
	});
	response.headers.append(
		"set-cookie",
		`${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0; Partitioned`,
	);
	return response;
}

/** What `revokeSessions` reports. `unavailable`: the column is not there yet (migration not applied). */
export type RevokeSessionsResult = { ok: true; validAfter: number } | { ok: false; reason: "unavailable" | "error"; message?: string };

type UsersUpdater = {
	from(table: "users"): {
		update(values: Record<string, unknown>): {
			eq(column: string, value: string): PromiseLike<{ error: { code?: string; message?: string } | null }>;
		};
	};
};

/**
 * End every session of an account signed before now: write `sessions_valid_after`. The time
 * is this server's clock, not the database's `now()`, so a cookie this server signs right
 * after (`signSessionCookie`) is never "before" it, whatever the two clocks say.
 * `match`: the `users` column to match (`id`, or `auth_user_id` for a Supabase Auth user).
 */
export async function revokeSessions(
	service: UsersUpdater,
	match: { column: "id" | "auth_user_id"; value: string },
	now: number = Date.now(),
): Promise<RevokeSessionsResult> {
	const validAfter = now;
	const { error } = await service
		.from("users")
		.update({ sessions_valid_after: new Date(validAfter).toISOString() })
		.eq(match.column, match.value);
	if (error) {
		if (isMissingColumnError(error.code)) return { ok: false, reason: "unavailable" };
		return { ok: false, reason: "error", message: error.message };
	}
	if (match.column === "id") noteSessionsValidAfter(match.value, validAfter);
	return { ok: true, validAfter };
}

/**
 * The cookie to hand back to the person who just revoked (or changed their password), so this
 * device stays signed in: same account and box mark; a short-lived cookie (a recorder or OBS
 * link's) keeps its end, so this never turns a link into a 30-day sign-in.
 */
export function freshSessionCookieValue(payload: SessionCookiePayload, now: number = Date.now()): string {
	const shortLived = sessionCookieIsShortLived(payload);
	return signSessionCookie(payload.userId, {
		fromBox: payload.from === "box",
		...(shortLived ? { lifetimeSeconds: Math.max(1, Math.ceil((payload.exp - now) / 1000)) } : {}),
	});
}
