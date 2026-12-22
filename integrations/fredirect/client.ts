/**
 * Calls to a person's own fRedirect accounts with the API keys they connected. The keys stay on the
 * server: routes and tools hand back what fRedirect answered, never a key.
 *
 * A person may connect several fRedirects: this site's (FREDIRECT_ORIGIN, fredirect.com by default;
 * saved connection '') and copies they run (saved under the copy's origin), one the default. A
 * request names one by address or goes to the default. Requests to a copy go through requestPublicUrl: public
 * addresses only, sent to the address that was checked, and a redirect is never followed, so the
 * key only ever goes to the host the person named. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getProviderSecrets, listProviderConnections, markProviderNeedsReconnect } from "@/lib/credentials/provider-credentials";
import { PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";
import { FREDIRECT_PROVIDER, fredirectOrigin, ownFredirectOrigin } from "./config";

export class FredirectNotConnected extends Error {
	constructor(readonly address?: string) {
		super(
			address
				? `The fRedirect at ${address} is not connected here. Connect it in Settings → fRedirect.`
				: "Connect your fRedirect account first (Settings → fRedirect).",
		);
		this.name = "FredirectNotConnected";
	}
}

export class FredirectError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "FredirectError";
	}
}

type FetchLike = typeof fetch;

const TIMEOUT_MS = 15_000;
/** The most of a copy's answer this app reads. */
const MAX_ANSWER_BYTES = 2_000_000;

/** Where a connected account lives, and the key for it. */
export type FredirectAccess = {
	key: string;
	/** The saved connection's name ('' for this site's fRedirect). */
	connection: string;
	/** The fRedirect address the key belongs to. */
	origin: string;
	/** True for a copy the person runs; false for this site's fRedirect. */
	own: boolean;
};

/**
 * The saved connection's name for a fRedirect address: '' for this site's fRedirect (what Connect
 * saves), the origin itself for a copy someone runs.
 */
export function connectionKeyFor(origin: string): string {
	return origin === fredirectOrigin() ? "" : origin;
}

/** Where a saved connection points: this site's fRedirect for '', else the copy's origin. Null when the saved name is not usable. */
export function accessOrigin(connection: string): { origin: string; own: boolean } | null {
	if (!connection) return { origin: fredirectOrigin(), own: false };
	const own = ownFredirectOrigin(connection);
	if (!own) return null;
	return { origin: own, own: own !== fredirectOrigin() };
}

/** One of the person's fRedirect connections, without its key. */
export type FredirectConnectionRow = {
	/** The saved connection's name ('' for this site's fRedirect). */
	key: string;
	origin: string;
	own: boolean;
	account: string | null;
	ok: boolean;
	/** The one used when a request names none: the one picked, else this site's, else the first. */
	isDefault: boolean;
};

/** Every fRedirect the person connected, the default marked. Rows whose saved name is unusable are left out. */
export async function listFredirectConnections(supabase: SupabaseClient, userId: string): Promise<FredirectConnectionRow[]> {
	const rows: FredirectConnectionRow[] = [];
	let picked = false;
	for (const c of await listProviderConnections(supabase, userId)) {
		if (c.provider !== FREDIRECT_PROVIDER) continue;
		const where = accessOrigin(c.connection);
		if (!where) continue;
		const ok = c.status === "ok";
		rows.push({ key: c.connection, ...where, account: c.account?.label ?? null, ok, isDefault: ok && c.isDefault && !picked });
		if (ok && c.isDefault) picked = true;
	}
	if (!picked) {
		const fallback = rows.find((r) => r.ok && r.key === "") ?? rows.find((r) => r.ok);
		if (fallback) fallback.isDefault = true;
	}
	return rows;
}

/**
 * The key for one of the person's fRedirects: the one at `address` (an origin or host name), or
 * the default when none is named. Null when that fRedirect is not connected (or must reconnect).
 * Throws FredirectError for an address that is not one.
 */
export async function fredirectAccess(supabase: SupabaseClient, userId: string, address?: string): Promise<FredirectAccess | null> {
	let key: string;
	if (address?.trim()) {
		const origin = ownFredirectOrigin(address);
		if (!origin) throw new FredirectError("That is not a fRedirect address. Use one from link_domains, such as https://fredirect.com.", 400);
		key = connectionKeyFor(origin);
	} else {
		const chosen = (await listFredirectConnections(supabase, userId)).find((r) => r.isDefault);
		if (!chosen) return null;
		key = chosen.key;
	}
	const where = accessOrigin(key);
	if (!where) return null;
	const secrets = await getProviderSecrets(supabase, userId, FREDIRECT_PROVIDER, key);
	if (!secrets?.apiKey) return null;
	return { key: secrets.apiKey, connection: key, ...where };
}

/**
 * One request to a fRedirect address. A copy the person runs is reached through requestPublicUrl
 * (a private address or a redirect is an error, and a DELETE is never sent); this site's
 * fRedirect with fetch.
 */
export async function sendToFredirect(
	access: Pick<FredirectAccess, "origin" | "own">,
	path: string,
	init: { method?: "GET" | "POST" | "DELETE"; key?: string; body?: unknown; search?: Record<string, string | undefined> },
	fetchImpl: FetchLike = fetch,
): Promise<Response> {
	const url = new URL(path, access.origin);
	for (const [k, v] of Object.entries(init.search ?? {})) if (v) url.searchParams.set(k, v);
	const headers: Record<string, string> = { Accept: "application/json" };
	if (init.key) headers.Authorization = `Bearer ${init.key}`;
	const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const method = init.method ?? "GET";
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	if (!access.own) return fetchImpl(url, { method, headers, body, signal, cache: "no-store" });
	if (method === "DELETE") throw new FredirectError("Not sent to a copy of fRedirect", 400);
	let res: Response;
	try {
		res = await requestPublicUrl(url, { method, headers, body, signal });
	} catch (e) {
		if (e instanceof PublicUrlRefused) throw new FredirectError("That fRedirect address cannot be reached from here.", 400);
		throw e;
	}
	if (res.status >= 300 && res.status < 400) {
		await res.body?.cancel().catch(() => {});
		throw new FredirectError("That fRedirect address redirects somewhere else. Use the address it redirects to.", 400);
	}
	const length = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(length) && length > MAX_ANSWER_BYTES) {
		await res.body?.cancel().catch(() => {});
		throw new FredirectError("fRedirect's answer was too large", 502);
	}
	return res;
}

/**
 * One request to fRedirect's API as this account, at the fRedirect `init.fredirect` names (an
 * address) or the default one. Throws FredirectNotConnected without a key, and FredirectError
 * with fRedirect's own message when it refuses. A refused key (401) marks that connection so
 * Settings asks to reconnect.
 */
export async function fredirectRequest<T>(
	supabase: SupabaseClient,
	userId: string,
	path: string,
	init: { method?: "GET" | "POST"; body?: unknown; search?: Record<string, string | undefined>; fredirect?: string } = {},
	fetchImpl: FetchLike = fetch,
): Promise<T> {
	const { fredirect, ...request } = init;
	const access = await fredirectAccess(supabase, userId, fredirect);
	if (!access) throw new FredirectNotConnected(fredirect?.trim() ? (ownFredirectOrigin(fredirect) ?? fredirect) : undefined);
	let res: Response;
	try {
		res = await sendToFredirect(access, path, { ...request, key: access.key }, fetchImpl);
	} catch (e) {
		if (e instanceof FredirectError) throw e;
		throw new FredirectError("fRedirect did not answer. Try again in a moment.", 504);
	}
	const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
	if (res.status === 401) {
		await markProviderNeedsReconnect(supabase, userId, FREDIRECT_PROVIDER, "fRedirect refused the key", access.connection).catch(() => {});
		throw new FredirectNotConnected(access.own ? access.origin : undefined);
	}
	if (!res.ok) {
		const message = typeof json?.error === "string" && json.error ? json.error : `fRedirect answered ${res.status}`;
		throw new FredirectError(message, res.status);
	}
	return (json ?? {}) as T;
}
