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
 *   3. the origin of the request being answered, where there is one.
 *
 * With none of them it answers null: never a guessed host, so a token is
 * never sent to someone else's site. {@link requireAppOrigin} throws
 * {@link AppOriginUnsetError} instead, for callers that cannot go on without
 * one.
 */

import { requestOrigin } from "@/lib/oauth/metadata";
import { siteSettings } from "@/lib/site/settings";

type Env = Record<string, string | undefined>;

export interface AppOriginOptions {
	env?: Env;
	/** The request being answered, if any: its origin is the last resort. */
	request?: { url: string; headers: Headers } | null;
	/** Prefer `WORKER_APP_BASE_URL`, the origin rented and own machines call back. */
	worker?: boolean;
	/** Accept only an https origin (anything a remote machine or vendor calls). */
	httpsOnly?: boolean;
}

export class AppOriginUnsetError extends Error {
	constructor(what?: string) {
		super(
			`Set PUBLIC_APP_URL to this site's public address (https://…)${what ? `: ${what} needs it` : ""}.`,
		);
		this.name = "AppOriginUnsetError";
	}
}

function originOf(raw: string | undefined | null, httpsOnly: boolean): string | null {
	const value = raw?.trim();
	if (!value) return null;
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
		if (url.protocol === "https:") return url.origin;
		if (url.protocol === "http:" && !httpsOnly) return url.origin;
	} catch {}
	return null;
}

/** This install's public origin without a trailing slash, or null when nothing names it. */
export function appOrigin(opts: AppOriginOptions = {}): string | null {
	const env = opts.env ?? process.env;
	const httpsOnly = opts.httpsOnly ?? false;
	const named = [
		...(opts.worker ? [env.WORKER_APP_BASE_URL] : []),
		env.PUBLIC_APP_URL,
		env.PUBLIC_SITE_URL,
		// The owner's own choice in /admin → Site → Address.
		opts.env ? undefined : siteSettings().address ?? undefined,
		env.VERCEL_PROJECT_PRODUCTION_URL,
	];
	for (const raw of named) {
		const origin = originOf(raw, httpsOnly);
		if (origin) return origin;
	}
	if (opts.request) {
		try {
			return originOf(requestOrigin(opts.request), httpsOnly);
		} catch {}
	}
	return null;
}

/** {@link appOrigin}, or a clear error naming what needs it. */
export function requireAppOrigin(opts: AppOriginOptions = {}, what?: string): string {
	const origin = appOrigin(opts);
	if (!origin) throw new AppOriginUnsetError(what);
	return origin;
}

/** An address on this site (`siteUrl("/upgrade")`): absolute when something names the site's origin, else the bare path. */
export function siteUrl(path: string, opts: AppOriginOptions = {}): string {
	return `${appOrigin(opts) ?? ""}${path.startsWith("/") ? path : `/${path}`}`;
}
