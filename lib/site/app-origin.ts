/**
 * This install's own public origin (`https://host`), for addresses that leave
 * the app: links people open later, callbacks a vendor or a machine makes,
 * webhooks that carry a token.
 *
 * In order:
 *   1. `WORKER_APP_BASE_URL` (only for {@link AppOriginOptions.worker}: the
 *      origin machines call), then `PUBLIC_APP_URL`, then
 *      `PUBLIC_SITE_URL`, then the address set in /admin → Site;
 *   2. the hosting platform's own production address for this project
 *      (Vercel's `VERCEL_PROJECT_PRODUCTION_URL`), which is always the
 *      install's own domain;
 *   3. the address the request being answered came in on. It is kept with that
 *      request ({@link withAskedOrigin}), never in the environment: all
 *      requests share that, and one's address got into the links of another.
 *
 * Whoever sends a request writes the host in it, and only some servers check
 * it ({@link hostIsChecked}). So the third is for what goes back to the person
 * asking. What goes to somebody else ({@link AppOriginOptions.forOthers}), and
 * a sign-in link ({@link linkOrigin}), takes it only when it is the site's own.
 *
 * With none of them it answers null: never a guessed host, so a token is
 * never sent to someone else's site. {@link requireAppOrigin} throws
 * {@link AppOriginUnsetError} instead, for callers that cannot go on without
 * one.
 *
 * Also loaded in the browser (the texts for an AI app, lib/mcp/account-asks.ts), where the page's own
 * address stands for the request's (lib/site/public-site.ts).
 */

import { isLoopbackHost } from "@/lib/auth/request-host";
import { isWorkersRuntime } from "@/lib/build/runtime";
import { requestOrigin } from "@/lib/oauth/metadata";
import { askedAddress, publicSiteOrigin } from "@/lib/site/public-site";
import { siteSettings } from "@/lib/site/settings";

type Env = Record<string, string | undefined>;

export interface AppOriginOptions {
	/** Another environment than this server's own (tests): the address in /admin and the request being answered are not read for it. */
	env?: Env;
	/** The request being answered, for a caller that has it: its origin is the last resort. Without it, the one src/server.ts is answering. */
	request?: { url: string; headers: Headers } | null;
	/** Prefer `WORKER_APP_BASE_URL`, the origin rented and own machines call back. */
	worker?: boolean;
	/** Accept only an https origin (anything a remote machine or vendor calls). */
	httpsOnly?: boolean;
	/** For somebody else than the person asking (an email, a webhook, a machine that is rented): the request's address counts only when it is surely the site's. */
	forOthers?: boolean;
}

export class AppOriginUnsetError extends Error {
	constructor(what?: string) {
		super(
			`Set PUBLIC_APP_URL to this site's public address (https://…), or enter it in /admin → Site → Address${what ? `: ${what} needs it` : ""}.`,
		);
		this.name = "AppOriginUnsetError";
	}
}

/** Answers a request knowing the address it came in on (src/server.ts, around everything else). */
export function withAskedOrigin<T>(origin: string, run: () => T): T {
	return askedAddress.run(origin, run);
}

/** The address the request being answered came in on; in a browser, the page's. Null outside both (a script). */
export function askedOrigin(): string | null {
	return askedAddress.getStore() ?? (typeof window === "undefined" ? null : publicSiteOrigin() || null);
}

function originOf(raw: string | undefined | null, httpsOnly = false): string | null {
	const value = raw?.trim();
	if (!value) return null;
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
		if (url.protocol === "https:") return url.origin;
		if (url.protocol === "http:" && !httpsOnly) return url.origin;
	} catch {}
	return null;
}

const isThisServers = (env: Env | undefined): boolean => !env || env === process.env;

/** The addresses the owner gave the site, first the one that counts. */
function namedOrigins({ env = process.env, worker, httpsOnly }: AppOriginOptions = {}): string[] {
	const named = [
		...(worker ? [env.WORKER_APP_BASE_URL] : []),
		env.PUBLIC_APP_URL,
		env.PUBLIC_SITE_URL,
		// The owner's own choice in /admin → Site → Address.
		isThisServers(env) ? siteSettings().address : null,
		env.VERCEL_PROJECT_PRODUCTION_URL,
	];
	return named.flatMap((raw) => originOf(raw, httpsOnly) ?? []);
}

/** The address the person asking is on. */
function hereOf(opts: AppOriginOptions): string | null {
	try {
		return originOf(opts.request ? requestOrigin(opts.request) : isThisServers(opts.env) ? askedOrigin() : null, opts.httpsOnly);
	} catch {
		return null;
	}
}

/**
 * HighLevel AI Studio (Cloudflare Workers) and Vercel pass on only what was sent to a domain the
 * owner connected. A server of one's own answers whatever host a stranger writes in a request.
 */
const hostIsChecked = (): boolean => isWorkersRuntime() || Boolean(process.env.VERCEL);

const bare = (host: string): string => host.replace(/^www\./, "");

/**
 * An address as the origin to use for it, when the owner named its host: one of the site's own, with
 * or without `www.`, or one of the "Other domains" in /admin → Site. Null on any other host.
 */
function asNamed({ protocol, host }: URL, env?: Env): string | null {
	const named = namedOrigins({ env }).map((one) => new URL(one));
	const own = named.find((one) => bare(one.host) === bare(host));
	// With its port: another one on the same name may be somebody else's.
	if (!own && !(isThisServers(env) && siteSettings().forwardHosts.includes(host))) return null;
	// By https when either says so: a proxy that does not say how the browser came leaves http in the request.
	return `${[protocol, (own ?? named[0])?.protocol].includes("https:") ? "https:" : "http:"}//${host}`;
}

/** The address the person asking is on, when it is surely this site's: nobody else can have written it into the request. */
function sureOf(opts: AppOriginOptions): string | null {
	const here = hereOf(opts);
	return !here || hostIsChecked() ? here : asNamed(new URL(here), opts.env);
}

/** The address the owner gave the site, or null: none is named, whatever address it is asked at. */
export function namedOrigin(opts: AppOriginOptions = {}): string | null {
	return namedOrigins(opts)[0] ?? null;
}

/** This install's public origin without a trailing slash, or null when nothing names it. */
export function appOrigin(opts: AppOriginOptions = {}): string | null {
	return namedOrigin(opts) ?? (opts.forOthers ? sureOf(opts) : hereOf(opts));
}

/** {@link appOrigin}, or a clear error naming what needs it. */
export function requireAppOrigin(opts: AppOriginOptions = {}, what?: string): string {
	const origin = appOrigin(opts);
	if (!origin) throw new AppOriginUnsetError(what);
	return origin;
}

/**
 * Where the link in a sign-in email goes. Whoever is at that address gets the token in it, so it is
 * never one that somebody else can have written into the request. The person stays on the domain
 * they are on (a site may have several, and their cookies are there) when that is surely the site's,
 * or this very computer; otherwise it is the address the owner named. Null: neither, and the email
 * carries its code without a link.
 */
export function linkOrigin(opts: Pick<AppOriginOptions, "env" | "request"> = {}): string | null {
	const here = hereOf(opts);
	return sureOf(opts) ?? (here && isLoopbackHost(new URL(here).host) ? here : namedOrigin(opts));
}

/**
 * This site's address for the person asking to pass on (a referral link, a webhook address to copy,
 * the canonical address of a page): the domain they are on when that is surely the site's, else the
 * one the owner named, else the one they asked at.
 */
export function shownOrigin(request: { url: string; headers: Headers }): string {
	return sureOf({ request }) ?? appOrigin({ request }) ?? new URL(request.url).origin;
}

/**
 * Whether an address is on this site, for files it keeps under its own address. By host alone: one
 * written down while the site was reached by http, or on another of its domains, still counts.
 */
export function isOwnAddress(url: URL): boolean {
	if (asNamed(url)) return true;
	// The host of the request, where it is checked or nothing better is known.
	const here = hostIsChecked() || !namedOrigins().length ? askedOrigin() : null;
	return here !== null && new URL(here).host === url.host;
}

/** An address on this site (`siteUrl("/upgrade")`): absolute when something names the site's origin, else the bare path. */
export function siteUrl(path: string, opts: AppOriginOptions = {}): string {
	return `${appOrigin(opts) ?? ""}${path.startsWith("/") ? path : `/${path}`}`;
}
