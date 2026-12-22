/**
 * Where this install's search store is, and with which key.
 *
 *   - own: a turbopuffer key of the install's own organization
 *     (`TURBOPUFFER_API_KEY`, integrations/turbopuffer). It wins.
 *   - hosted: no key of its own, and a key for another site's hosted store
 *     (`SOURCE_STORE_HOSTED_KEY`, lib/store-hosting): the same requests go to
 *     that site's /api/store-gateway, which keeps them in namespaces of this
 *     install's own and charges its prepaid balance. The site is the Action
 *     Editor project's unless `SOURCE_STORE_HOSTED_URL` names another.
 *   - none: no store. Cards' meaning vectors are kept in each person's
 *     browser (records-hooks.ts cardMeaningPlace), and rows answer the rest.
 *
 * A hosted store that answers "the balance is used up" is left alone for a
 * while (`pauseHostedStore`): until then this install behaves as one with no
 * store, so searches go on by words and the browser keeps new vectors,
 * instead of every request failing against the gateway.
 *
 * Pure but for that one clock. No imports beyond the project's address, so
 * the light flag readers (read-flags.ts) can use it.
 */

import { PROJECT_HOME } from "@/lib/site/project-home";

type Env = Record<string, string | undefined>;

export const HOSTED_STORE_KEY_ENV = "SOURCE_STORE_HOSTED_KEY";
export const HOSTED_STORE_URL_ENV = "SOURCE_STORE_HOSTED_URL";
/** The gateway's path on the hosting site. */
export const STORE_GATEWAY_PATH = "/api/store-gateway";
/** How long a hosted store that refused for its balance is left alone. */
export const HOSTED_STORE_PAUSE_MS = 10 * 60_000;

export type StoreEndpoint =
	/** turbopuffer itself, in the install's region. */
	| { kind: "own"; base: string; key: string }
	/** Another site's gateway. */
	| { kind: "hosted"; base: string; key: string };

let pausedUntil = 0;

/** Leave the hosted store alone until `HOSTED_STORE_PAUSE_MS` from now: it said the balance is used up. */
export function pauseHostedStore(now: number = Date.now()): void {
	pausedUntil = now + HOSTED_STORE_PAUSE_MS;
}

/** Use the hosted store again at once (the owner added to the balance, or a test). */
export function resumeHostedStore(): void {
	pausedUntil = 0;
}

/** When a paused hosted store is asked again (ms since the epoch), or 0. */
export function hostedStorePausedUntil(now: number = Date.now()): number {
	return pausedUntil > now ? pausedUntil : 0;
}

/** A region is one part of a host name: anything else would send the key somewhere it was not meant for. */
const REGION = /^[a-z0-9][a-z0-9-]{0,39}$/;

function hostedBase(env: Env): string | null {
	const raw = (env[HOSTED_STORE_URL_ENV] ?? "").trim() || PROJECT_HOME;
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null;
		return `${url.origin}${STORE_GATEWAY_PATH}`;
	} catch {
		return null;
	}
}

/** The store this install uses now, or null when it has none (or its hosted one is paused). */
export function storeEndpoint(env: Env = process.env, now: number = Date.now()): StoreEndpoint | null {
	const own = (env.TURBOPUFFER_API_KEY ?? "").trim();
	if (own) {
		const region = (env.TURBOPUFFER_REGION ?? "").trim() || "aws-us-east-1";
		return REGION.test(region) ? { kind: "own", base: `https://${region}.turbopuffer.com`, key: own } : null;
	}
	const hosted = (env[HOSTED_STORE_KEY_ENV] ?? "").trim();
	if (!hosted || hostedStorePausedUntil(now)) return null;
	const base = hostedBase(env);
	return base ? { kind: "hosted", base, key: hosted } : null;
}

/** Whether this install has a store to write to and read now. */
export function storeKeyed(env: Env = process.env, now: number = Date.now()): boolean {
	return storeEndpoint(env, now) !== null;
}
