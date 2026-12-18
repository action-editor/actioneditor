/**
 * The TanStack Start server's environment, made ready before it answers a
 * request (src/server.ts). In order, each filling only what is still empty:
 *
 *   1. grouped secrets expanded into their names (lib/env/groups.ts);
 *   2. the `PUBLIC_*` values the build saw, for a build that hands them
 *      to the page at run time (lib/env/public-env.ts), so the server hands
 *      over what it was built with plus what the install set since;
 *   3. switches every install gets (lib/env/defaults.ts);
 *   4. values worked out from others (derivedEnv), so an install does not
 *      enter them: the site's address from the request, the browser's PayPal
 *      mode from PAYPAL_ENV, the Google button from a Google client.
 *
 * Cheap and safe to repeat, so it runs on every request: on Workers the
 * environment is only certain once a request has arrived.
 */

import { applyEnvDefaults } from "@/lib/env/defaults";
import { envGroups, expandEnvGroups } from "@/lib/env/groups";
import { type SiteSettings, siteSettings } from "@/lib/site/settings";

declare const __AE_BUILT_PUBLIC_ENV__: Record<string, string> | undefined;

let groups: ReturnType<typeof envGroups> | undefined;
const filledByGroups = new Map<string, string>();
const reported = new Set<string>();

function builtPublicEnv(): Record<string, string> {
	return typeof __AE_BUILT_PUBLIC_ENV__ === "undefined" ? {} : __AE_BUILT_PUBLIC_ENV__;
}

/** Names derivedEnv filled, with the value it put there, so an install's own value always wins. */
const filledByDerived = new Map<string, string>();

/**
 * Values an install no longer enters, worked out from what it has:
 *   - PUBLIC_APP_URL: the address this request came in on (an install sets it
 *     only to name one address for every link, such as its own domain);
 *   - PUBLIC_PAYPAL_ENV: PAYPAL_ENV, for the browser's links to PayPal;
 *   - PUBLIC_AUTH_GOOGLE: "1" once a Google client is set (GOOGLE_SIGN_IN_CLIENT_ID
 *     or GOOGLE_DRIVE_CLIENT_ID; lib/auth/google-enabled.ts still checks the secret);
 *   - HIGHLEVEL_HOSTED_POSTING and HIGHLEVEL_POSTING_USER_ID: the site's
 *     "post through the shared location" setting (Admin → Site), read where
 *     they always were (lib/posting/hosted.ts, integrations/highlevel/publisher.ts).
 * Pure: returns the names and values to set.
 */
export function derivedEnv(
	env: Record<string, string | undefined>,
	origin?: string | null,
	site: Pick<SiteSettings, "hostedPosting" | "hostedPostingUserId"> = siteSettings(),
): Record<string, string> {
	const out: Record<string, string> = {};
	if (origin && /^https?:\/\/[^/]+$/.test(origin)) out.PUBLIC_APP_URL = origin;
	const paypal = env.PAYPAL_ENV?.trim();
	if (paypal) out.PUBLIC_PAYPAL_ENV = paypal;
	if (env.GOOGLE_SIGN_IN_CLIENT_ID?.trim() || env.GOOGLE_DRIVE_CLIENT_ID?.trim()) out.PUBLIC_AUTH_GOOGLE = "1";
	if (site.hostedPosting) out.HIGHLEVEL_HOSTED_POSTING = "1";
	if (site.hostedPostingUserId) out.HIGHLEVEL_POSTING_USER_ID = site.hostedPostingUserId;
	return out;
}

function applyDerived(env: Record<string, string | undefined>, origin?: string | null): void {
	const wanted = derivedEnv(env, origin);
	for (const [name, value] of Object.entries(wanted)) {
		const current = env[name];
		const own = current !== undefined && current !== "" && filledByDerived.get(name) !== current;
		if (own) continue;
		env[name] = value;
		filledByDerived.set(name, value);
	}
	for (const [name, value] of [...filledByDerived]) {
		if (name in wanted) continue;
		if (env[name] === value) delete env[name];
		filledByDerived.delete(name);
	}
}

export function prepareServerEnv(env: Record<string, string | undefined> = process.env, origin?: string | null): void {
	groups ??= envGroups();
	const report = expandEnvGroups(env, groups, filledByGroups);
	for (const group of report.invalid) warnOnce(`${group}:invalid`, `[env] ${group} is not a JSON object of names and values; it was not used.`);
	for (const [group, names] of Object.entries(report.ignored)) {
		warnOnce(`${group}:ignored:${names.join(",")}`, `[env] ${group} may not set ${names.join(", ")}; ignored.`);
	}
	for (const [name, value] of Object.entries(builtPublicEnv())) {
		if ((env[name] === undefined || env[name] === "") && value) env[name] = value;
	}
	applyEnvDefaults(env);
	applyDerived(env, origin);
}

function warnOnce(key: string, message: string): void {
	if (reported.has(key)) return;
	reported.add(key);
	console.warn(message);
}
