/**
 * A person's fRedirect connections: any number, one per fRedirect address, one of them the default.
 *
 * - Connect (this site's fRedirect): the browser goes to fRedirect's /connect page; fRedirect
 *   returns a one-time code to /api/fredirect/callback, and the code (with this app's secret) is
 *   traded for an API key made for this app. Disconnect revokes that key.
 * - Add a fRedirect by address and token: a copy the person runs (or this site's fRedirect, by
 *   hand). The token is checked against that address and kept as that address's connection.
 *   Disconnect only forgets it here: it is usually the account's main token, used elsewhere too.
 *
 * Saved connections (user_provider_credentials, provider "fredirect"): connection '' is this
 * site's fRedirect, any other is a copy's origin. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { deleteProviderConnection, getProviderSecrets, saveProviderConnection, setDefaultProviderConnection } from "@/lib/credentials/provider-credentials";
import { accessOrigin, connectionKeyFor, FredirectError, listFredirectConnections, sendToFredirect } from "./client";
import { FREDIRECT_PROVIDER, fredirectClient, fredirectOrigin, fredirectRedirectUri, ownFredirectOrigin } from "./config";

/** Saved with a token the person pasted, so Disconnect never revokes it. */
const PASTED = "token";

/** One connected fRedirect, as Settings and the Links tab see it. */
export type FredirectConnectionEntry = {
	origin: string;
	host: string;
	/** The fRedirect account's email when Connect said, else null. */
	account: string | null;
	/** A copy the person runs, not this site's fRedirect. */
	own: boolean;
	isDefault: boolean;
	needsReconnect: boolean;
	/** Where the person manages links in full. */
	manageUrl: string;
};

export type FredirectConnection = {
	/** Whether this site's one-click Connect works (FREDIRECT_CLIENT_SECRET is set). */
	available: boolean;
	/** At least one fRedirect is connected and working. */
	connected: boolean;
	/** This site's fRedirect, for its Connect button and sign-up link. */
	defaultOrigin: string;
	/** Every fRedirect connected, the default first. */
	connections: FredirectConnectionEntry[];
};

export function fredirectConnectUrl(input: { appOrigin: string; state: string }): string | null {
	const client = fredirectClient();
	if (!client) return null;
	const url = new URL("/connect", fredirectOrigin());
	url.searchParams.set("client_id", client.id);
	url.searchParams.set("redirect_uri", fredirectRedirectUri(input.appOrigin));
	url.searchParams.set("state", input.state);
	return url.toString();
}

export async function fredirectConnection(supabase: SupabaseClient, userId: string): Promise<FredirectConnection> {
	const rows = await listFredirectConnections(supabase, userId);
	const connections = rows
		.map((r) => ({
			origin: r.origin,
			host: new URL(r.origin).host,
			account: r.own ? null : r.account,
			own: r.own,
			isDefault: r.isDefault,
			needsReconnect: !r.ok,
			manageUrl: `${r.origin}/app`,
		}))
		.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(a.own) - Number(b.own) || a.host.localeCompare(b.host));
	return {
		available: fredirectClient() !== null,
		connected: connections.some((c) => !c.needsReconnect),
		defaultOrigin: fredirectOrigin(),
		connections,
	};
}

/** Trade fRedirect's one-time code for a key and keep it on this account. */
export async function finishFredirectConnect(
	supabase: SupabaseClient,
	input: { userId: string; code: string; appOrigin: string },
	fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; account: string | null } | { ok: false; error: string }> {
	const client = fredirectClient();
	if (!client) return { ok: false, error: "fRedirect is not set up on this site" };
	let res: Response;
	try {
		res = await fetchImpl(new URL("/api/connect/token", fredirectOrigin()), {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				client_id: client.id,
				client_secret: client.secret,
				code: input.code,
				redirect_uri: fredirectRedirectUri(input.appOrigin),
			}),
			signal: AbortSignal.timeout(15_000),
			cache: "no-store",
		});
	} catch {
		return { ok: false, error: "fRedirect did not answer" };
	}
	const json = (await res.json().catch(() => null)) as { key?: string; account?: { email?: string | null }; error?: string } | null;
	if (!res.ok || typeof json?.key !== "string" || !json.key.startsWith("ec_")) {
		return { ok: false, error: json?.error ?? `fRedirect answered ${res.status}` };
	}
	const account = json.account?.email ?? null;
	// A key this account had before is replaced; tell fRedirect to stop accepting it.
	await revokeSavedKey(supabase, input.userId, "", fetchImpl);
	await saveProviderConnection(supabase, input.userId, FREDIRECT_PROVIDER, { apiKey: json.key }, account ? { label: account } : {}, "");
	return { ok: true, account };
}

/** Why a copy of fRedirect was not connected, in words for the person. */
export type OwnConnectResult = { ok: true; account: string; origin: string } | { ok: false; status: number; error: string };

/**
 * Add a fRedirect by address and token: check the token against its API (GET /api/v1/domains)
 * and keep it as that address's connection, beside the others. A second token for the same
 * address replaces the first. The address may also be this site's fRedirect, with a token from
 * its link manager.
 */
export async function connectOwnFredirect(
	supabase: SupabaseClient,
	input: { userId: string; origin: unknown; token: unknown },
	fetchImpl: typeof fetch = fetch,
): Promise<OwnConnectResult> {
	const origin = ownFredirectOrigin(input.origin);
	if (!origin) return { ok: false, status: 400, error: "Enter your fRedirect's https address, such as https://links.example.com." };
	const token = typeof input.token === "string" ? input.token.trim() : "";
	if (!/^ec_[A-Za-z0-9_-]{16,200}$/.test(token)) {
		return { ok: false, status: 400, error: "Paste the API token from your fRedirect's link manager. It starts with ec_." };
	}
	const key = connectionKeyFor(origin);
	const where = { origin, own: key !== "" };
	let res: Response;
	try {
		res = await sendToFredirect(where, "/api/v1/domains", { key: token }, fetchImpl);
	} catch (e) {
		if (e instanceof FredirectError) return { ok: false, status: 400, error: e.message };
		return { ok: false, status: 502, error: "That fRedirect address did not answer." };
	}
	const json = (await res.json().catch(() => null)) as { domains?: unknown } | null;
	if (res.status === 401 || res.status === 403) {
		return { ok: false, status: 400, error: "That fRedirect refused the token. Copy it again from its link manager." };
	}
	if (!res.ok || !json || !Array.isArray(json.domains)) {
		return { ok: false, status: 400, error: "That address does not answer like fRedirect. Check it and try again." };
	}
	const account = new URL(origin).hostname;
	await revokeSavedKey(supabase, input.userId, key, fetchImpl);
	await saveProviderConnection(supabase, input.userId, FREDIRECT_PROVIDER, { apiKey: token, source: PASTED }, { label: account }, key);
	return { ok: true, account, origin };
}

/** The saved connection's name for an address a page or tool sent, or null when it is not one. Empty means this site's fRedirect. */
function keyForAddress(address: unknown): string | null {
	if (address === undefined || address === null || address === "") return "";
	const origin = ownFredirectOrigin(address);
	return origin ? connectionKeyFor(origin) : null;
}

/** Make the fRedirect at `address` the one used when nothing names one. */
export async function setDefaultFredirect(supabase: SupabaseClient, userId: string, address: unknown): Promise<boolean> {
	const key = keyForAddress(address);
	if (key === null) throw new FredirectError("That is not a fRedirect address.", 400);
	return setDefaultProviderConnection(supabase, userId, FREDIRECT_PROVIDER, key);
}

/**
 * Disconnect the fRedirect at `address` (this site's fRedirect when none is given): a key made by
 * Connect is revoked at fRedirect; a pasted token is only forgotten. The others stay connected; if
 * this was the default, the next one in line becomes it.
 */
export async function disconnectFredirect(supabase: SupabaseClient, userId: string, address?: unknown, fetchImpl: typeof fetch = fetch): Promise<void> {
	const key = keyForAddress(address);
	if (key === null) throw new FredirectError("That is not a fRedirect address.", 400);
	await revokeSavedKey(supabase, userId, key, fetchImpl);
	await deleteProviderConnection(supabase, userId, FREDIRECT_PROVIDER, key);
}

/** Revokes a saved key at this site's fRedirect, only when Connect made it for this app. */
async function revokeSavedKey(supabase: SupabaseClient, userId: string, key: string, fetchImpl: typeof fetch): Promise<void> {
	if (key !== "") return;
	const old = await getProviderSecrets(supabase, userId, FREDIRECT_PROVIDER, "").catch(() => null);
	if (!old?.apiKey || old.source === PASTED) return;
	const where = accessOrigin("");
	if (!where) return;
	try {
		await fetchImpl(new URL("/api/connect/token", where.origin), {
			method: "DELETE",
			headers: { Authorization: `Bearer ${old.apiKey}` },
			signal: AbortSignal.timeout(10_000),
		});
	} catch {
		// The person can still remove it in fRedirect; forgetting it here is what matters.
	}
}
