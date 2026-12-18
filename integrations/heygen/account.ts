/**
 * Who a HeyGen key belongs to and what it has left: `GET /v3/users/me`, plus what the key itself
 * says (`GET /v3/api_keys/self`: its scopes and when it expires). Both calls are free.
 */
import { type FetchLike, type ProviderAccount, ProviderError, type ProviderSecrets } from "@/lib/generators/types";
import { heygenData, type Json, list, num, obj, str } from "./client";

/** What is left to spend, from whichever of the three billing shapes HeyGen filled in. */
export function balanceOf(me: Json): ProviderAccount["balance"] {
	const wallet = obj(me.wallet);
	const walletLeft = num(wallet.remaining_balance);
	if (walletLeft !== undefined) return { amount: walletLeft, unit: wallet.currency === "credits" ? "credits" : "USD" };

	const credits = obj(obj(me.subscription).credits);
	const pools = [num(obj(credits.premium_credits).remaining), num(obj(credits.add_on_credits).remaining)];
	if (pools.some((p) => p !== undefined)) return { amount: (pools[0] ?? 0) + (pools[1] ?? 0), unit: "credits" };

	const usage = obj(me.usage_based);
	const usageCredits = num(usage.remaining_credits);
	if (usageCredits !== undefined) return { amount: usageCredits, unit: "credits" };
	const cap = num(usage.spending_cap_usd);
	const spent = num(usage.spending_current_usd);
	if (cap !== undefined && spent !== undefined) return { amount: Math.max(0, cap - spent), unit: "USD" };
	return undefined;
}

function grants(scopes: string[], scope: string): boolean {
	const [resource, action] = scope.split(":");
	return scopes.some((s) => {
		const [r, a] = s.split(":");
		// Write implies read.
		return (r === "*" || r === resource) && (a === "*" || a === action || (action === "read" && a === "write"));
	});
}

/** Short notes about a key that is about to stop working or cannot do everything. */
export function keyNotes(key: Json): string[] {
	const notes: string[] = [];
	const scopes = list(key.scopes).filter((s): s is string => typeof s === "string");
	if (key.scope_mode === "read_only") notes.push("read-only key: it can list but not generate");
	else if (key.scope_mode === "custom" && !grants(scopes, "videos:write")) notes.push("this key cannot make videos (no videos:write)");
	const left = num(key.expires_in_seconds);
	if (left !== undefined && left < 14 * 86_400) {
		const days = Math.floor(left / 86_400);
		notes.push(days >= 1 ? `key expires in ${days} ${days === 1 ? "day" : "days"}` : "key expires today");
	}
	return notes;
}

export async function verifyAccount(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderAccount> {
	const [meResult, keyResult] = await Promise.allSettled([
		heygenData<Json>(secrets, { path: "/v3/users/me" }, fetchImpl),
		heygenData<Json>(secrets, { path: "/v3/api_keys/self" }, fetchImpl),
	]);
	// The key's own facts are a nicety: a failure there never fails the connection.
	const key = keyResult.status === "fulfilled" ? obj(keyResult.value) : null;
	if (key && num(key.expires_in_seconds) === 0) throw new ProviderError("bad_key", "This HeyGen API key has expired.");
	const notes = key ? keyNotes(key) : [];

	if (meResult.status === "rejected") {
		const err = meResult.reason;
		// A key with no account:read scope still works for what it was given: connect it, and say so.
		if (key && err instanceof ProviderError && err.code === "unsupported") {
			notes.push("this key cannot read the account (no account:read)");
			return { label: [str(key.key_name) ?? "HeyGen API key", ...notes].join(" · ") };
		}
		throw err instanceof ProviderError ? err : new ProviderError("unavailable", "HeyGen did not answer. Try again in a moment.");
	}

	const me = obj(meResult.value);
	const username = str(me.username);
	const fullName = [str(me.first_name), str(me.last_name)].filter(Boolean).join(" ");
	const name = str(me.email) ?? (fullName || username) ?? "HeyGen account";
	const account: ProviderAccount = { label: [name, ...notes].join(" · ") };
	if (username) account.accountId = username;
	const balance = balanceOf(me);
	if (balance) account.balance = balance;
	return account;
}
