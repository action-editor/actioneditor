/**
 * A person's own Apify key: whether Apify accepts it, and whose account it is. Browser-safe: the
 * server calls this for a key kept on an account, the tab for one kept in the browser (Apify
 * answers any origin). See README.md.
 */
export { apifyCost, apifyMostCost, apifyReads, apifyRecent, type OwnedPost, readApifyPosts, readApifyRun, startApifyPosts } from "./posts";
export { twoAtATime } from "./run";
export { APIFY_SEARCHES, apifySearchCost, type FoundPost, type Maker, searchApify } from "./search";
export { apifyHears, apifyWordsCost, readApifyWords } from "./words";
import { type FetchLike, type ProviderAccount, ProviderError } from "@/lib/generators/types";

const API = "https://api.apify.com/v2";
const TIMEOUT_MS = 20_000;

/** The shape only: Apify's keys start with `apify_api_`, older ones have no prefix. */
export function looksLikeApifyKey(key: string): boolean {
	return /^[A-Za-z0-9_-]{20,200}$/.test(key);
}

async function ask(path: string, key: string, fetchImpl: FetchLike): Promise<Response> {
	try {
		return await fetchImpl(`${API}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
	} catch {
		throw new ProviderError("unavailable", "Apify could not be reached. Try again in a minute.");
	}
}

/** Asks Apify whose key this is. Throws `ProviderError`; no message holds the key. */
export async function checkApifyKey(key: string, fetchImpl: FetchLike = fetch): Promise<ProviderAccount> {
	if (!looksLikeApifyKey(key)) throw new ProviderError("bad_key", "That does not look like an Apify API key.");
	let res = await ask("/users/me", key, fetchImpl);
	// A key with limited permissions may not read the profile, but may always ask whose it is.
	if (res.status === 403) res = await ask("/users/me/identity", key, fetchImpl);
	if (res.status === 401 || res.status === 403) throw new ProviderError("bad_key", "Apify did not accept that key.");
	if (res.status === 429) throw new ProviderError("rate_limited", "Apify is taking no more requests right now. Try again in a minute.");
	if (!res.ok) throw new ProviderError("unavailable", `Apify answered ${res.status}. Try again in a minute.`);
	// The answer also holds an email and a proxy password: only the id and the name are read.
	const data = ((await res.json().catch(() => null)) as { data?: { id?: unknown; username?: unknown } } | null)?.data;
	if (typeof data?.id !== "string" || !data.id) throw new ProviderError("unavailable", "Apify's answer could not be read. Try again in a minute.");
	return { accountId: data.id, ...(typeof data.username === "string" && data.username ? { label: data.username } : {}) };
}
