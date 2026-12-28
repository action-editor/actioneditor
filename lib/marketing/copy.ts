/**
 * The newsletter opt-in's copy and form parsing. Pure, so the login form can
 * use it in the browser without dragging lib/marketing (and the
 * service-role Supabase client behind it) into the bundle.
 */

export const CONTENT_REWARDS_UPDATES_LABEL =
	"Subscribe to the Action Editor Newsletter, our free email newsletter with advice to help you grow your social media accounts and achieve your goals";

/** Pure: whether what is typed so far reads as an email address. The sign-in form looks the address up once it does. */
export function looksLikeAnEmailSoFar(value: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim()) && value.trim().length <= 254;
}

/**
 * Pure: whether the form asks this address about the newsletter, given
 * `users.email_opt_in` of every account with that address (none when there is
 * no account). It asks unless one of them has a choice on record.
 */
export function asksAboutNewsletter(recorded: readonly (boolean | null | undefined)[]): boolean {
	return !recorded.some((choice) => choice === true || choice === false);
}

/** What the form knows about an address: the address it asked about and the answer. */
export type NewsletterAnswer = { email: string; ask: boolean };

/** Pure: an address as the form compares it. */
export function newsletterEmailKey(value: string): string {
	return value.trim().toLowerCase();
}

/**
 * Pure: whether the sign-in form shows the newsletter box. Only for a complete
 * address, and only once the lookup for that exact address said to ask. While
 * the answer is unknown (still typing, lookup in flight) the box stays hidden.
 */
export function updatesBoxShown(email: string, answer: NewsletterAnswer | null): boolean {
	if (!looksLikeAnEmailSoFar(email) || !answer) return false;
	return answer.ask && answer.email === newsletterEmailKey(email);
}

/**
 * Pure: what a sign-in does with the newsletter, given what the form sent and
 * what the account has on record.
 *
 * The form asks once. An account with a choice on record (it subscribed, said
 * no, or unsubscribed since) is left alone whatever the box says: a ticked box
 * on a later sign-in must not put someone back on a list they left. The first
 * time, a ticked box subscribes; an unticked one on a new account is recorded
 * as a no.
 */
export function newsletterChoiceAtSignIn(opts: {
	/** The box as submitted. */
	updates: boolean;
	/** `users.email_opt_in`: null or undefined when the account was never asked. */
	recorded: boolean | null | undefined;
	/** This sign-in made the account, so the form (and its box) was just shown. */
	created: boolean;
}): "subscribe" | "record_no" | "leave" {
	if (opts.recorded === true || opts.recorded === false) return "leave";
	if (opts.updates) return "subscribe";
	return opts.created ? "record_no" : "leave";
}

/** Pure: whether a checkbox or query value means "yes". */
export function wantsContentRewardsUpdates(value: string | null | undefined): boolean {
	return value === "1" || value === "true" || value === "on";
}

/**
 * Pure: whether the sign-in form's updates box starts ticked.
 *
 * A link that says either way wins (`?updates=1` or `?updates=0`). Otherwise
 * it goes by the visitor's country as the host reports it ({@link visitorCountry}):
 * ticked for the United States, unticked everywhere
 * else and when the country is not known. The EU, the UK and Canada, among
 * others, expect a person to tick such a box themselves. It only sets where
 * the box starts: what the person submits is what counts.
 */
export function updatesBoxStartsTicked(
	explicit: string | null | undefined,
	country: string | null | undefined,
): boolean {
	if (explicit !== undefined && explicit !== null) return wantsContentRewardsUpdates(explicit);
	return (country ?? "").trim().toUpperCase() === "US";
}

/**
 * Pure: the visitor's country as the host reports it, or null. Vercel sends
 * `x-vercel-ip-country`; Cloudflare (AI Studio runs there) sends `cf-ipcountry`,
 * with `XX` when it does not know and `T1` for Tor, which count as unknown.
 */
export function visitorCountry(header: (name: string) => string | null | undefined): string | null {
	for (const name of ["x-vercel-ip-country", "cf-ipcountry"]) {
		const value = header(name)?.trim().toUpperCase();
		if (value && value !== "XX" && value !== "T1") return value;
	}
	return null;
}
