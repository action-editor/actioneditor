import {
	readSessionCookiePayload,
	serializeSessionCookie,
	sessionCookieIsShortLived,
	signSessionCookie,
	signState,
	verifyState,
} from "@/lib/ghl/sso";

/**
 * How long a worker box's page keeps its user's session, and how it is kept while the page
 * is still working.
 *
 * `/worker/authorize` used to sign the same 30-day cookie a person's sign-in gets, so a
 * rented machine that served one job could act as that account for a month. Now:
 *
 *   - The cookie lasts {@link BOX_SESSION_LIFETIME_SECONDS} (one hour).
 *   - The page that holds it says it is alive once a minute (`POST /api/presence`,
 *     app/(embeds)/worker/worker-boot.tsx). That call writes the cookie again once it is
 *     {@link BOX_SESSION_RENEW_AFTER_MS} old, for another hour, so a page that works all
 *     day never loses its session in the middle of a job. A page that is closed, or that
 *     rests while the site leaves its box alone, stops asking, and its cookie runs out.
 *   - Only a cookie `/worker/authorize` made is written again: that route also sets the
 *     {@link BOX_PAGE_COOKIE} note (who, which machine, when), and the renewal needs it.
 *   - The note ends {@link BOX_PAGE_MAX_AGE_MS} (24 hours) after the worker token was
 *     checked, and no renewal reaches past it. A page older than that needs a fresh worker
 *     token, which the app mints for a machine only while it has that person's work
 *     (`mintAuthorizeUrl`): opening it sets both cookies again. The box does that for a
 *     page it has open (`ContextPool.rest` in workers/ai-image-video/src/context-pool.mjs).
 *   - The machine the token named must still be one that may serve the person when the
 *     cookie is written again (lib/fleet/box-page-machine.ts): a machine that left the
 *     fleet, or was given to someone else, keeps nothing.
 *
 * Why an hour: the page asks every 60 s, so a renewal is missed only while the site cannot
 * be reached or the page is stuck. An hour covers the longest quiet the job queue itself
 * allows (a job may wait `PENDING_UNCLAIMED_MS`, 60 minutes, and a running one may be
 * silent for `COMFY_STALE_AFTER_MS`, 30 minutes: lib/mcp/job-staleness.ts) and is six times
 * the life of the worker token that opened the page (`WORKER_TOKEN_MAX_AGE_MS`, 10 minutes).
 *
 * What a box's session may not do at all, however fresh: lib/auth/person-session.ts.
 */

/** One hour. */
export const BOX_SESSION_LIFETIME_SECONDS = 60 * 60;

/** A box's cookie is written again once it is this old (the page asks every minute). */
export const BOX_SESSION_RENEW_AFTER_MS = 10 * 60 * 1000;

/** No renewal reaches past this long after the worker token was checked. */
export const BOX_PAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The note `/worker/authorize` sets beside the session cookie. HttpOnly, signed. */
export const BOX_PAGE_COOKIE = "ae_box";

/** The `k` of the note, so no other signed blob passes as one (see `signState`). */
const BOX_PAGE_KIND = "box-page";

type BoxPageNote = {
	k: typeof BOX_PAGE_KIND;
	/** The account the worker token named. */
	u: string;
	/** The machine the token was minted for, when it named one. */
	i?: string;
	/** Epoch ms the worker token was checked. */
	at: number;
	/** Epoch ms the note stops counting: `at` + {@link BOX_PAGE_MAX_AGE_MS}. */
	exp: number;
};

export type BoxPage = { userId: string; instanceId: string | null; authorizedAt: number; expiresAt: number };

/** The note's value, for a page whose worker token was just checked. */
export function signBoxPageNote(input: { userId: string; instanceId?: string | null; now?: number }): string {
	const now = input.now ?? Date.now();
	const instanceId = typeof input.instanceId === "string" ? input.instanceId.trim() : "";
	return signState({
		k: BOX_PAGE_KIND,
		u: input.userId,
		...(instanceId ? { i: instanceId } : {}),
		at: now,
		exp: now + BOX_PAGE_MAX_AGE_MS,
	} satisfies BoxPageNote);
}

/** What a note says, or null: not signed by this site, not a note, or past its end. */
export function readBoxPageNote(value: string | null | undefined, now: number = Date.now()): BoxPage | null {
	const data = verifyState<Partial<BoxPageNote>>(value);
	if (!data || typeof data !== "object" || data.k !== BOX_PAGE_KIND) return null;
	if (typeof data.u !== "string" || !data.u) return null;
	if (typeof data.at !== "number" || !Number.isFinite(data.at)) return null;
	if (typeof data.exp !== "number" || !Number.isFinite(data.exp) || data.exp <= now) return null;
	// A note never lasts longer than a page may: one that says otherwise was not made here.
	if (data.exp - data.at > BOX_PAGE_MAX_AGE_MS || data.at > now + 5 * 60 * 1000) return null;
	if (data.i !== undefined && (typeof data.i !== "string" || !data.i)) return null;
	return { userId: data.u, instanceId: data.i ?? null, authorizedAt: data.at, expiresAt: data.exp };
}

function serializeBoxPageCookie(value: string, maxAge: number): string {
	// The same attributes as the session cookie it stands beside (lib/ghl/sso.ts).
	return [`${BOX_PAGE_COOKIE}=${value}`, "Path=/", "HttpOnly", "Secure", "SameSite=None", `Max-Age=${maxAge}`].join("; ");
}

/**
 * The two `Set-Cookie` values for a page whose worker token was just checked: the session,
 * good for {@link BOX_SESSION_LIFETIME_SECONDS}, and the note its renewals need.
 */
export function boxPageSignInCookies(input: { userId: string; instanceId?: string | null; now?: number }): string[] {
	return [
		serializeSessionCookie(
			signSessionCookie(input.userId, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS }),
			{ maxAge: BOX_SESSION_LIFETIME_SECONDS },
		),
		serializeBoxPageCookie(signBoxPageNote(input), Math.floor(BOX_PAGE_MAX_AGE_MS / 1000)),
	];
}

export type BoxSessionRenewal = {
	userId: string;
	/** The machine to check before writing (lib/fleet/box-page-machine.ts); null: the token named none. */
	instanceId: string | null;
	/** Seconds the cookie written now lasts: an hour, or what the note has left when that is less. */
	lifetimeSeconds: number;
};

/**
 * Whether this request's box session is due to be written again, and for how long. Null
 * when it is not a box's short session, has no note from `/worker/authorize` for the same
 * account, was written less than {@link BOX_SESSION_RENEW_AFTER_MS} ago, or its note ended.
 * Pure: the caller checks the machine and writes the cookie ({@link renewedBoxSessionCookie}).
 */
export function boxSessionRenewalDue(input: {
	sessionCookie: string | null | undefined;
	boxPageCookie: string | null | undefined;
	now?: number;
}): BoxSessionRenewal | null {
	const now = input.now ?? Date.now();
	const session = readSessionCookiePayload(input.sessionCookie, now);
	if (!session || session.from !== "box" || session.legacy) return null;
	// A 30-day box cookie from before this rule is left to run out: nothing lengthens it.
	if (!sessionCookieIsShortLived(session) || typeof session.iat !== "number") return null;
	const page = readBoxPageNote(input.boxPageCookie, now);
	if (!page || page.userId !== session.userId) return null;
	if (now - session.iat < BOX_SESSION_RENEW_AFTER_MS) return null;
	const lifetimeSeconds = Math.min(BOX_SESSION_LIFETIME_SECONDS, Math.floor((page.expiresAt - now) / 1000));
	if (lifetimeSeconds < 1) return null;
	// Nothing to gain: the cookie already lasts as long as one written now would.
	if (session.exp >= now + lifetimeSeconds * 1000) return null;
	return { userId: page.userId, instanceId: page.instanceId, lifetimeSeconds };
}

/** The `Set-Cookie` value for a renewal {@link boxSessionRenewalDue} allowed. Still a box's. */
export function renewedBoxSessionCookie(renewal: BoxSessionRenewal): string {
	return serializeSessionCookie(
		signSessionCookie(renewal.userId, { fromBox: true, lifetimeSeconds: renewal.lifetimeSeconds }),
		{ maxAge: renewal.lifetimeSeconds },
	);
}
