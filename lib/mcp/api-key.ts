/**
 * lib/mcp/api-key.ts — Generation + validation of personal MCP API keys.
 *
 * Keys look like `ec_<64 hex chars>`. Only the SHA-256 hash + a short prefix are
 * stored in `public.api_keys`; the raw key is returned to the user exactly once
 * at creation. Remote MCP clients present the raw key as
 * `Authorization: Bearer ec_...`; {@link getUserForApiKey} hashes it, looks up a
 * non-revoked row, bumps `last_used_at`, and returns the internal users.id.
 */

import { createHash, randomBytes } from "node:crypto";
import { getServiceSupabase } from "@/lib/supabase/service";

export const API_KEY_PREFIX = "ec_";

export interface GeneratedApiKey {
	/** The raw key — shown to the user exactly once, never stored. */
	key: string;
	/** Stable SHA-256 hash stored in the DB. */
	hash: string;
	/** Short display prefix (e.g. `ec_1a2b3c`). */
	prefix: string;
}

/** SHA-256 hash of a raw key (hex). */
export function hashKey(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

/** Generate a fresh `ec_`-prefixed key with its hash + display prefix. */
export function generateApiKey(): GeneratedApiKey {
	const raw = randomBytes(32).toString("hex");
	const key = `${API_KEY_PREFIX}${raw}`;
	return {
		key,
		hash: hashKey(key),
		prefix: key.slice(0, 10),
	};
}

/**
 * Give this account a personal API token when they have none.
 * The raw key is returned only for a token created by this call.
 */
export async function ensureUserApiKey(
	userId: string,
	name = "f(Redirect)",
): Promise<{ id: string; key: string } | null> {
	if (!userId) return null;
	const supabase = getServiceSupabase();
	const { count, error } = await supabase
		.from("api_keys")
		.select("id", { count: "exact", head: true })
		.eq("user_id", userId)
		.is("revoked_at", null);
	if (error) throw new Error(error.message);
	if ((count ?? 0) > 0) return null;

	const generated = generateApiKey();
	const { data, error: insertError } = await supabase
		.from("api_keys")
		.insert({
			user_id: userId,
			name: name.slice(0, 80),
			key_hash: generated.hash,
			key_prefix: generated.prefix,
		})
		.select("id")
		.single();
	if (insertError) throw new Error(insertError.message);
	return { id: data.id as string, key: generated.key };
}

/** Pull a Bearer token out of an Authorization header (or return null). */
export function extractBearer(
	headers: Headers | { get(name: string): string | null },
): string | null {
	const auth = headers.get("authorization") ?? headers.get("Authorization");
	if (!auth) return null;
	const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
	return m ? m[1].trim() : null;
}

export interface McpUser {
	userId: string;
	keyId: string;
}

/**
 * Resolve the internal user for an incoming MCP request. Returns null when no
 * valid, non-revoked key is presented. Best-effort bumps `last_used_at`.
 */
export async function getUserForApiKey(request: {
	headers: Headers;
	url?: string;
}): Promise<McpUser | null> {
	let token = extractBearer(request.headers);

	// Fallback to ?key= query parameter for ChatGPT MCP compatibility,
	// since ChatGPT's "New App" UI currently only allows OAuth, No Auth, and Mixed.
	if (!token && request.url) {
		try {
			const url = new URL(request.url);
			const urlToken = url.searchParams.get("key");
			if (urlToken) token = urlToken;
		} catch (e) {
			// ignore invalid URL
		}
	}

	if (!token || !token.startsWith(API_KEY_PREFIX)) return null;

	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("api_keys")
		.select("id, user_id, revoked_at")
		.eq("key_hash", hashKey(token))
		.is("revoked_at", null)
		.maybeSingle();

	if (error || !data) return null;

	// Best-effort usage stamp (never blocks the request).
	void supabase
		.from("api_keys")
		.update({ last_used_at: new Date().toISOString() })
		.eq("id", data.id as string)
		.then(
			() => {},
			() => {},
		);

	return { userId: data.user_id as string, keyId: data.id as string };
}

/**
 * Whether a user has at least one active (non-revoked) API key. Used to gate the
 * browser relay: only users who've enabled MCP access run the relay client, so
 * the always-on poll/subscription cost isn't paid by everyone.
 */
export async function userHasActiveApiKey(userId: string): Promise<boolean> {
	if (!userId) return false;
	try {
		const supabase = getServiceSupabase();
		const { count } = await supabase
			.from("api_keys")
			.select("id", { count: "exact", head: true })
			.eq("user_id", userId)
			.is("revoked_at", null);
		return (count ?? 0) > 0;
	} catch {
		return false;
	}
}
