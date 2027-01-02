/**
 * Chrome's origin trials: something Chrome is still trying out, switched on
 * for the visitors of one site by a token its owner registers for at
 * developer.chrome.com/origintrials. The owner pastes the tokens into
 * /admin → Site (the `originTrialTokens` setting), and the app's pages carry
 * them in an `Origin-Trial` header (lib/site/security-headers.ts).
 *
 * A token is no secret: every visitor's browser is sent it, and it works on
 * the site it was made for alone. Chrome checks its signature and passes over
 * one that is not for the page or has ended. What a token says is read here
 * only to tell the owner what they pasted.
 *
 * Pure: no imports.
 */

export interface OriginTrialToken {
	/** The name of the trial, such as `WebMCP`. */
	feature: string;
	/** The site it was made for, such as `https://www.example.com`. */
	origin: string;
	/** Whether it works on that site's subdomains too. */
	subdomains: boolean;
	/** When it ends, in milliseconds. */
	ends: number;
}

/** A version (1 byte) and a signature (64), then how long the JSON is (4) that the rest is. */
const LENGTH_AT = 65;
const JSON_AT = 69;

/** What a token says, or null when this is not a whole one. */
export function readOriginTrialToken(token: string): OriginTrialToken | null {
	// `atob` passes over a line break, and a page with one in its header is not sent at all.
	if (/\s/.test(token)) return null;
	try {
		const bytes = Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
		if (new DataView(bytes.buffer).getUint32(LENGTH_AT) !== bytes.length - JSON_AT) return null;
		const { feature, origin, isSubdomain, expiry } = JSON.parse(new TextDecoder().decode(bytes.subarray(JSON_AT))) as Record<string, unknown>;
		if (typeof feature !== "string" || typeof origin !== "string" || typeof expiry !== "number") return null;
		return { feature, origin: new URL(origin).origin, subdomains: isSubdomain === true, ends: expiry * 1000 };
	} catch {
		return null;
	}
}

/** What to tell the owner of a token they pasted, and whether Chrome takes it at one of these addresses of their site. */
export function aboutOriginTrialToken(token: string, addresses: readonly string[], now = Date.now()): { works: boolean; text: string } {
	const read = readOriginTrialToken(token);
	if (!read) return { works: false, text: `${token.slice(0, 24)}… is not a whole token. Copy all of it.` };
	const { host } = new URL(read.origin);
	const day = new Date(read.ends).toLocaleDateString("en-US", { dateStyle: "long" });
	const what = `${read.feature} on ${host}${read.subdomains ? " and its subdomains" : ""}`;
	if (read.ends <= now) return { works: false, text: `${what} ended on ${day}. Renew it where you registered.` };
	const here = addresses.some((address) => address === read.origin || (read.subdomains && address.startsWith("https://") && address.endsWith(`.${host}`)));
	return here
		? { works: true, text: `${what}, until ${day}.` }
		: { works: false, text: `${what}, until ${day}. Chrome does not take it here: this site's address is ${addresses[0]}.` };
}
