import { rememberReferrer } from "@/lib/affiliates/store";
import { isInstallOwner } from "@/lib/auth/admin";
import { siteSettings } from "@/lib/site/settings";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { waitUntil } from "@/lib/util/wait-until";
import { SignupsClosedError, ensureInternalUserFromAuth, linkedInternalUserId } from "@/lib/auth/app-user";
import { announceMarketingEvent, type MarketingEvent, setNewsletterOptIn } from "@/lib/marketing";
import { newsletterChoiceAtSignIn } from "@/lib/marketing/copy";
import { isBuyPath } from "@/lib/access/types";
import { safeNextPath } from "@/lib/site/account-pages";
import { AppOriginUnsetError, linkOrigin } from "@/lib/site/app-origin";
import { serializeSessionCookie, signSessionCookie } from "@/lib/ghl/sso";
import { revokeSessions } from "@/lib/auth/session-revocation";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";
import { sendSignInCodeOurselves } from "@/lib/auth/email-code";
import { wasGivenSeatByAddress } from "@/lib/team/seats";

/**
 * Finishing a Supabase Auth sign-in. Whichever way the person got
 * a session — an emailed code, a magic link, a password, Google — the end is
 * the same: find or make their `users` row, drop the Supabase session cookies
 * (our signed `ae_session` cookie is the session), and kick off the
 * newsletter, CRM and entitlement work in the background.
 */

export type AuthSignInErrorCode = "no_email" | "unverified_email" | "signups_closed";

export class AuthSignInError extends Error {
	readonly code: AuthSignInErrorCode;
	constructor(code: AuthSignInErrorCode, message?: string) {
		super(message ?? code);
		this.name = "AuthSignInError";
		this.code = code;
	}
}

/**
 * A password session for an auth user no `users` row is tied to yet. Supabase hands one out
 * straight from sign-up when the project confirms addresses by itself ("Confirm email" off),
 * so nothing has shown the address belongs to whoever typed it: it may not reach the account
 * that has that address (an `ADMIN_EMAILS` owner, a team seat, a referral or checkout stub),
 * nor make one in its name. {@link startEmailProof} sends the sign-in link instead.
 */
export class EmailProofRequiredError extends Error {
	readonly authUserId: string;
	readonly email: string;
	constructor(authUserId: string, email: string) {
		super("email_proof_required");
		this.name = "EmailProofRequiredError";
		this.authUserId = authUserId;
		this.email = email;
	}
}

/** Error strings the login form shows for each {@link AuthSignInErrorCode}. */
export const AUTH_SIGN_IN_ERROR_COPY: Record<AuthSignInErrorCode, string> = {
	no_email: "That account has no email address. Sign in with your email instead.",
	unverified_email: "Confirm your email address first, then sign in again.",
	signups_closed: "This site is not taking new accounts. Sign in with an account you already have here.",
};

/** Pure: the `/login?error=…` query key for a failed sign-in. */
export function authErrorQueryCode(err: unknown): string {
	if (err instanceof AuthSignInError) return err.code;
	return "auth_failed";
}

/** Pure: the message a route returns for a sign-in failure. */
export function authSignInErrorMessage(err: unknown): string {
	if (err instanceof AuthSignInError) return AUTH_SIGN_IN_ERROR_COPY[err.code];
	return "Sign-in did not complete. Try again.";
}

export type SignInContext = {
	next?: string | null;
	updates?: boolean;
	site?: string | null;
};

/**
 * Pure: the query string every auth route carries through to the callback so
 * the person lands where they started, with the updates choice intact.
 */
export function signInQuery(ctx: SignInContext): URLSearchParams {
	const params = new URLSearchParams();
	params.set("next", safeNextPath(ctx.next));
	if (ctx.updates) params.set("updates", "1");
	if (ctx.site) params.set("site", ctx.site);
	return params;
}

/** Pure: the absolute callback URL Supabase sends people (and links) back to. */
export function authCallbackUrl(origin: string, ctx: SignInContext): string {
	return `${origin}/api/auth/callback?${signInQuery(ctx)}`;
}

let saidUnnamed = false;

/**
 * {@link authCallbackUrl} as an email may carry it: on an address that is surely this site's
 * (lib/site/app-origin.ts linkOrigin), since whoever is there gets the token. Null: the email goes
 * without a link of ours, and the server's log tells the owner why, once.
 */
export function emailCallbackUrl(request: Request, ctx: SignInContext): string | null {
	const origin = linkOrigin({ request });
	if (!origin && !saidUnnamed) {
		saidUnnamed = true;
		console.warn(`[app-auth] ${new AppOriginUnsetError("the link in a sign-in email").message}`);
	}
	return origin && authCallbackUrl(origin, ctx);
}

/** Pure: where to send someone after a sign-in. */
export function signInRedirect(next: string | null | undefined, _site?: string | null): string {
	return safeNextPath(next);
}

/** Pure: the `/login` URL for a failed callback, keeping the person's context. */
export function loginErrorPath(error: string, ctx: SignInContext): string {
	const params = signInQuery(ctx);
	params.set("error", error);
	return `/login?${params}`;
}

/** Pure: whether Supabase Auth vouches for this user's email address. */
export function authEmailVerified(user: Pick<User, "email_confirmed_at" | "app_metadata" | "user_metadata">): boolean {
	if (user.email_confirmed_at) return true;
	const provider = user.app_metadata?.provider;
	if (provider === "google") return user.user_metadata?.email_verified === true;
	return false;
}

/** Pure: a display name from the auth user's metadata, if any. */
export function authDisplayName(user: Pick<User, "user_metadata">): string | null {
	const meta = user.user_metadata ?? {};
	const name = meta.full_name ?? meta.name;
	return typeof name === "string" && name.trim() ? name.trim() : null;
}

export type CompletedSignIn = {
	internalUserId: string;
	created: boolean;
	/** `Set-Cookie` header value for the app session. */
	cookie: string;
	/** Same-origin path to send the person to. */
	location: string;
};

/** Pure: what a sign-up, or the first sign-in of a seat's account, tells the marketing providers (lib/marketing). */
export function signedUpEvent(via: "app-signup" | "team-seat", ctx: SignInContext): MarketingEvent {
	return { type: "signed_up", via, site: ctx.site || "cra", newsletter: ctx.updates === true };
}

/** The newsletter step of a sign-in ({@link newsletterChoiceAtSignIn}). */
export async function applyNewsletterChoiceAtSignIn(
	service: SupabaseClient,
	row: { id: string; email: string },
	opts: { updates: boolean; created: boolean },
): Promise<void> {
	const { data } = await service.from("users").select("email_opt_in").eq("id", row.id).maybeSingle();
	const choice = newsletterChoiceAtSignIn({ ...opts, recorded: data?.email_opt_in as boolean | null | undefined });
	if (choice === "subscribe") await setNewsletterOptIn(service, row, true, { source: "app" });
	else if (choice === "record_no") {
		await service.from("users").update({ email_opt_in: false, updated_at: new Date().toISOString() }).eq("id", row.id);
	}
}

/**
 * A sign-in by an account that is not a HighLevel contact yet and that a
 * team's owner once gave a seat by typing its address: this is where the
 * marketing providers hear of it (HighLevel makes the contact).
 *
 * Such an account is not sent to HighLevel when the address is typed
 * (lib/team/seat-email.ts): nobody has signed in, and the address is someone
 * else's to give. Signing in is the person's own act, as a sign-up is, so the
 * contact is made here, tagged for how the account arrived and with the
 * newsletter choice of this sign-in.
 *
 * Asked at every sign-in that did not make the account, and it stops at the
 * first question for one that has a contact: so a HighLevel outage on the
 * first sign-in is made up on the next. Accounts that came any other way are
 * left as they are. True when it was announced.
 */
export async function mirrorSeatAccountOnSignIn(
	service: SupabaseClient,
	row: { id: string; email: string; name?: string | null },
	ctx: SignInContext,
	/** Test seam. */
	announce: typeof announceMarketingEvent = announceMarketingEvent,
): Promise<boolean> {
	const { data, error } = await service.from("users").select("ghl_contact_id").eq("id", row.id).maybeSingle();
	if (error || !data || data.ghl_contact_id) return false;
	if (!(await wasGivenSeatByAddress(service, row.id))) return false;
	await announce(service, { userId: row.id, email: row.email, name: row.name }, signedUpEvent("team-seat", ctx));
	return true;
}

/**
 * The SSR client holds a session after a successful exchange/verify. Reads
 * the user, links the `users` row, signs the Supabase session out locally and
 * returns the app cookie plus where to go.
 */
export async function completeSignIn(opts: {
	supabase: SupabaseClient;
	origin: string;
	next?: string | null;
	updates?: boolean;
	site?: string | null;
	/** Test seam. Defaults to the service-role client. */
	service?: SupabaseClient;
	/**
	 * A password sign-in or sign-up: the session proves the password, not the address. Only an
	 * auth user already tied to a `users` row gets in; any other throws {@link EmailProofRequiredError}.
	 */
	requireLinkedAccount?: boolean;
	/** The request's Cookie header: a new account keeps who referred it (lib/affiliates). */
	cookieHeader?: string | null;
}): Promise<CompletedSignIn> {
	const { data, error } = await opts.supabase.auth.getUser();
	if (error || !data.user) throw new Error(`completeSignIn: getUser failed: ${error?.message ?? "no user"}`);
	const user = data.user;
	const email = user.email?.trim();
	if (!email) throw new AuthSignInError("no_email");
	if (!authEmailVerified(user)) throw new AuthSignInError("unverified_email");

	const service = opts.service ?? getServiceSupabase();
	if (opts.requireLinkedAccount && !(await linkedInternalUserId(service, user.id))) {
		throw new EmailProofRequiredError(user.id, email);
	}
	const name = authDisplayName(user);
	// A site that takes no new accounts still lets its owners in (they make the first one).
	const mayCreate = siteSettings().signups === "open" || isInstallOwner({ email });
	const { internalUserId, created } = await ensureInternalUserFromAuth(service, {
		authUserId: user.id,
		email,
		name,
		mayCreate,
	}).catch((err: unknown) => {
		if (err instanceof SignupsClosedError) throw new AuthSignInError("signups_closed");
		throw err;
	});

	// Only an account made just now: the referral link was opened before it existed. Someone
	// who already had an account is tied to a referrer only by starting a checkout.
	if (created) await rememberReferrer(internalUserId, opts.cookieHeader ?? null);

	// Our own cookie is the session; the sb-* cookies would only be a second
	// identity to keep in step.
	try {
		await opts.supabase.auth.signOut({ scope: "local" });
	} catch (err) {
		console.warn("[app-auth] local signOut skipped", err);
	}

	const ctx: SignInContext = { next: opts.next, updates: opts.updates, site: opts.site };
	const row = { id: internalUserId, email: email.toLowerCase(), name };
	const background: Promise<unknown>[] = [syncUserEntitlementsById(service, internalUserId)];
	background.push(
		(async () => {
			// The marketing providers hear of the person first (HighLevel makes the contact)…
			if (created) await announceMarketingEvent(service, { userId: row.id, email: row.email, name }, signedUpEvent("app-signup", ctx));
			// …and an account its team's owner made by typing the address, at a sign-in, not before.
			else await mirrorSeatAccountOnSignIn(service, row, ctx);
			// Then the consent. The form asks about the newsletter once: an account
			// with a choice on record is left alone, so a later sign-in neither
			// cancels a subscription nor restores one the person ended.
			// Somebody on their way to buy something saw no box, so a new account of theirs has not said no.
			await applyNewsletterChoiceAtSignIn(service, row, { updates: opts.updates === true, created: created && !isBuyPath(signInRedirect(opts.next)) });
		})(),
	);
	waitUntil(
		Promise.allSettled(background).then((results) => {
			for (const r of results) {
				if (r.status === "rejected") console.warn("[app-auth] background step failed", r.reason);
			}
		}),
	);

	return {
		internalUserId,
		created,
		cookie: serializeSessionCookie(signSessionCookie(internalUserId)),
		location: signInRedirect(opts.next, opts.site),
	};
}

/**
 * After {@link EmailProofRequiredError}: end the password session, take the password off the
 * auth user (it was set by someone who has not shown the address is theirs; a person who did
 * can set one again once in), and email the sign-in code and link, as /api/auth/otp/send does.
 * The account is reached through /api/auth/callback or the code, which prove the address.
 * Resolves the send error, if any.
 */
export async function startEmailProof(opts: {
	supabase: SupabaseClient;
	err: EmailProofRequiredError;
	/** Where the email's link leads ({@link emailCallbackUrl}). */
	callbackUrl: string | null;
	/** False: end the session and take the password off, but send nothing (the sender is rate limited). */
	sendEmail?: boolean;
	/** Test seam. Defaults to the service-role client. */
	service?: SupabaseClient;
}): Promise<unknown> {
	const service = opts.service ?? getServiceSupabase();
	const { error: resetError } = await service.auth.admin.updateUserById(opts.err.authUserId, {
		password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
	});
	if (resetError) return resetError;
	// The password was replaced: any app session of an account tied to this auth user ends
	// too (lib/auth/session-revocation.ts). None is expected (the auth user had no account,
	// which is why proof is asked), so this only matters if one was tied to it meanwhile.
	const revoked = await revokeSessions(service, { column: "auth_user_id", value: opts.err.authUserId });
	if (!revoked.ok && revoked.reason === "error") {
		console.warn("[app-auth] sessions not revoked after password reset", revoked.message ?? "");
	}
	try {
		await opts.supabase.auth.signOut({ scope: "local" });
	} catch (err) {
		console.warn("[app-auth] local signOut skipped", err);
	}
	if (opts.sendEmail === false) return null;
	const { callbackUrl } = opts;
	// Through the app's own email when it is set up (lib/auth/email-code.ts), else the database's.
	if ((await sendSignInCodeOurselves({ email: opts.err.email, callbackUrl, createUser: false, service })) === "sent") return null;
	const { error } = await opts.supabase.auth.signInWithOtp({
		email: opts.err.email,
		options: { shouldCreateUser: false, emailRedirectTo: callbackUrl ?? undefined },
	});
	return error ?? null;
}
