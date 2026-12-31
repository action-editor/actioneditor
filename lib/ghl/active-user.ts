/**
 * What lets a request set the session cookie through POST /api/ghl/set-active-user.
 *
 * That route writes `ae_session` for the account its body names, so the body alone must never
 * be enough: an account id and a location id are not secrets. One of three things has to
 * stand behind the request:
 *
 *  - a grant: `/ext/signed-in` signed it for the account that had just signed in in the popup
 *    (the HighLevel settings frame cannot see the popup's cookie, so the popup hands it this);
 *  - a session: the request already carries a good cookie for that same account;
 *  - HighLevel's own word: the encrypted SSO payload HighLevel gives its embedded page. It
 *    says which company and location the viewer is in; the route then lets them pick an
 *    account that has itself been signed in inside that same location (or that agency's own
 *    view), and only those (lib/ghl/subaccount-links.ts, `pickableFromSubaccount`).
 *
 * The last is the weakest of the three: the payload is encrypted but not signed, never runs
 * out, and anyone who can see it in the frame can send it again (lib/ghl/sso.ts,
 * `decryptSsoPayload`). So a session made from it alone is a short one
 * ({@link HIGHLEVEL_SESSION_SECONDS}), bad payloads are limited per caller
 * (lib/ghl/sso-attempts.ts), and it opens one location's accounts, not the whole agency's.
 *
 * Server only.
 */
import {
	readSessionCookiePayload,
	type SessionCookiePayload,
	sessionCookieIsShortLived,
	signState,
	verifyState,
} from "@/lib/ghl/sso";
import { verifyGhlSsoFrom } from "@/lib/ghl/sso-attempts";

/**
 * How long a session lasts when HighLevel's payload was the only proof behind it (an account
 * picked in the settings frame without signing in): seven days, not the thirty of a sign-in.
 * Shorter than a full session, it is also never renewed (`sessionCookieNeedsWrite`) or
 * stretched by a later trade (`sessionExpToKeep`); the viewer picks the account again.
 */
export const HIGHLEVEL_SESSION_SECONDS = 60 * 60 * 24 * 7;

/** How long the popup's grant stays good: long enough for the frame to trade it, no longer. */
export const ACTIVE_USER_GRANT_TTL_MS = 10 * 60 * 1000;

/**
 * `sessionExp`: when the session the grant was made from was a short one or a worker box's,
 * the epoch ms it runs out. The cookie traded for the grant runs out then too.
 */
type ActiveUserGrant = { activeUserFor: string; exp: number; fromBox?: true; sessionExp?: number };

/**
 * When a cookie traded on (through a grant, or as the session behind the request) must keep
 * its own end: a short-lived one ({@link HIGHLEVEL_SESSION_SECONDS}) or a worker box's.
 * Re-signing either as a fresh 30-day sign-in would let it outlive itself.
 * Undefined for a person's own full sign-in.
 */
export function sessionExpToKeep(
	payload: Pick<SessionCookiePayload, "exp" | "iat" | "from"> | null | undefined,
): number | undefined {
	if (!payload) return undefined;
	return payload.from === "box" || sessionCookieIsShortLived(payload) ? payload.exp : undefined;
}

/** A signed note that this account signed in in this browser just now. Null when it cannot be signed. */
export function signActiveUserGrant(
	userId: string,
	options: { fromBox?: boolean; sessionExp?: number; now?: number } = {},
): string | null {
	if (!userId) return null;
	const now = options.now ?? Date.now();
	const sessionExp =
		typeof options.sessionExp === "number" && Number.isFinite(options.sessionExp) ? options.sessionExp : undefined;
	if (sessionExp !== undefined && sessionExp <= now) return null;
	try {
		return signState({
			activeUserFor: userId,
			exp: Math.min(now + ACTIVE_USER_GRANT_TTL_MS, sessionExp ?? Number.POSITIVE_INFINITY),
			...(options.fromBox ? { fromBox: true as const } : {}),
			...(sessionExp !== undefined ? { sessionExp } : {}),
		} satisfies ActiveUserGrant);
	} catch {
		return null;
	}
}

function readActiveUserGrant(grant: unknown, now: number): ActiveUserGrant | null {
	if (typeof grant !== "string") return null;
	const data = verifyState<Partial<ActiveUserGrant>>(grant);
	if (!data || typeof data.activeUserFor !== "string" || !data.activeUserFor) return null;
	if (typeof data.exp !== "number" || now > data.exp) return null;
	if (data.sessionExp !== undefined && (typeof data.sessionExp !== "number" || data.sessionExp <= now)) return null;
	return data as ActiveUserGrant;
}

export type ActiveUserProof =
	/**
	 * The account itself is proven (it signed in, or is signed in). Nothing more to check.
	 * `sessionExp`: the epoch ms the cookie written from this proof must run out by (the
	 * proving session was a short one or a worker box's); undefined for a full sign-in.
	 */
	| { kind: "grant" | "session"; fromBox: boolean; sessionExp?: number }
	/**
	 * HighLevel vouches for the viewer's company and location; the account must be one that may
	 * be picked there. `hlUserId`: the HighLevel user the payload names, when it names one.
	 */
	| { kind: "highlevel"; companyId: string | null; locationId: string | null; hlUserId: string | null; fromBox: boolean };

/**
 * The proof behind a request to become `userId`, or null when there is none. The company and
 * location of a HighLevel proof come from HighLevel's payload, never from the request's body.
 */
export function activeUserProof(input: {
	userId: string;
	grant?: unknown;
	sso?: unknown;
	cookieValue?: string | null;
	/** The request's headers: whose tries at a payload are counted (lib/ghl/sso-attempts.ts). */
	headers?: Headers;
	now?: number;
}): ActiveUserProof | null {
	const now = input.now ?? Date.now();
	const cookie = readSessionCookiePayload(input.cookieValue, now);
	// A worker box's session stays a box's whatever it is traded through.
	const boxCookie = cookie?.from === "box";

	const grant = readActiveUserGrant(input.grant, now);
	if (grant && grant.activeUserFor === input.userId) {
		return {
			kind: "grant",
			fromBox: boxCookie || grant.fromBox === true,
			...(grant.sessionExp !== undefined ? { sessionExp: grant.sessionExp } : {}),
		};
	}

	if (cookie && cookie.userId === input.userId) {
		// The cookie keeps its own end: a short one or a box's is not stretched to 30 days.
		const sessionExp = sessionExpToKeep(cookie);
		return { kind: "session", fromBox: boxCookie, ...(sessionExp !== undefined ? { sessionExp } : {}) };
	}

	const subaccount = highLevelSubaccount(input.sso, input.headers);
	if (subaccount) return { kind: "highlevel", ...subaccount, fromBox: boxCookie };
	return null;
}

/** The subaccount a HighLevel payload names, and the HighLevel user it was made for. */
export type HighLevelSubaccount = { companyId: string | null; locationId: string | null; hlUserId: string | null };

/**
 * The company and location HighLevel's encrypted payload names, or null when this is not a
 * payload of HighLevel's or it names neither. What a route may trust about "which subaccount
 * is this viewer in"; an id from the address is only a claim. `headers` are the request's, so
 * bad payloads are counted against the caller (lib/ghl/sso-attempts.ts).
 *
 * A payload with only a company stands for the agency's own view, which opens all of the
 * agency's locations (lib/ghl/location-access.ts). A sub-account's user has no such view, so
 * one that says its viewer is of another `type` than "agency" names no place.
 */
export function highLevelSubaccount(sso: unknown, headers: Headers = new Headers()): HighLevelSubaccount | null {
	const context = typeof sso === "string" && sso ? verifyGhlSsoFrom(sso, headers) : null;
	if (!context) return null;
	const companyId = context.companyId ?? null;
	const locationId = context.activeLocation ?? null;
	if (!locationId && context.type && context.type.toLowerCase() !== "agency") return null;
	return companyId || locationId ? { companyId, locationId, hlUserId: context.userId ?? null } : null;
}

/**
 * The request headers the HighLevel settings page sends its proof in on a read (a GET has no
 * body, and neither belongs in an address): HighLevel's payload, and the sign-in popup's grant.
 */
export const HIGHLEVEL_SSO_HEADER = "x-ghl-sso";
export const ACTIVE_USER_GRANT_HEADER = "x-ae-active-user-grant";
