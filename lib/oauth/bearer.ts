/**
 * Bearer resolution for API routes: an OAuth access token from this server
 * (`ae_at_…`) or a personal API key (`ec_…`, lib/mcp/api-key.ts, unchanged,
 * including its `?key=` fallback).
 *
 * An API key acts with the account's full access, so it carries every scope.
 * `keyId` is the API key's id, or for OAuth the grant id (stable across
 * refreshes), which is what rate limits and the MCP call log group by.
 */

import { getUserForApiKey, type McpUser } from "@/lib/mcp/api-key";
import { ACCESS_TOKEN_PREFIX } from "./crypto";
import { mcpResourceMetadataUrl, requestOrigin } from "./metadata";
import { OAUTH_SCOPES, type OAuthScope } from "./scopes";
import type { ResolvedAccessToken } from "./server";

export interface BearerUser {
	userId: string;
	scopes: OAuthScope[];
	/** OAuth client id; null for an API key. */
	clientId: string | null;
	keyId: string;
}

type BearerRequest = { headers: Headers; url?: string };

export interface BearerResolvers {
	apiKey: (request: BearerRequest) => Promise<McpUser | null>;
	oauth: (token: string) => Promise<ResolvedAccessToken | null>;
}

function headerBearer(headers: Headers): string | null {
	const auth = headers.get("authorization");
	if (!auth) return null;
	const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
	return m ? m[1].trim() : null;
}

/** Resolution with injected lookups; {@link getUserForBearer} wires the real ones. */
export async function resolveBearer(request: BearerRequest, resolvers: BearerResolvers): Promise<BearerUser | null> {
	const token = headerBearer(request.headers);
	if (token?.startsWith(ACCESS_TOKEN_PREFIX)) {
		const resolved = await resolvers.oauth(token);
		if (!resolved) return null;
		return {
			userId: resolved.userId,
			scopes: resolved.scopes,
			clientId: resolved.clientId,
			keyId: resolved.familyId,
		};
	}
	const key = await resolvers.apiKey(request);
	if (!key) return null;
	return { userId: key.userId, scopes: [...OAUTH_SCOPES], clientId: null, keyId: key.keyId };
}

async function defaultOAuthResolver(token: string): Promise<ResolvedAccessToken | null> {
	// Loaded on demand so API-key-only requests never touch the OAuth tables.
	const [{ createOAuthServer }, { createSupabaseOAuthStore }] = await Promise.all([
		import("./server"),
		import("./supabase-store"),
	]);
	try {
		return await createOAuthServer({ store: createSupabaseOAuthStore() }).resolveAccessToken(token);
	} catch {
		// Table missing (migration not applied) or a database error: not authenticated.
		return null;
	}
}

export async function getUserForBearer(request: BearerRequest): Promise<BearerUser | null> {
	return resolveBearer(request, { apiKey: getUserForApiKey, oauth: defaultOAuthResolver });
}

export function hasScope(user: BearerUser | null, scope: OAuthScope): user is BearerUser {
	return Boolean(user?.scopes.includes(scope));
}

/** The MCP route's user: an API key, or an OAuth token granted the `mcp` scope. */
export async function getMcpUser(request: BearerRequest): Promise<McpUser | null> {
	const user = await getUserForBearer(request);
	if (!hasScope(user, "mcp")) return null;
	return { userId: user.userId, keyId: user.keyId };
}

/** Headers for a 401 from a protected resource, pointing at its metadata (RFC 9728 §5.1). */
export function bearerChallengeHeaders(
	request: { url: string; headers: Headers },
	extra?: { error?: string; scope?: string },
): Record<string, string> {
	const parts = [`resource_metadata="${mcpResourceMetadataUrl(requestOrigin(request))}"`];
	if (extra?.error) parts.push(`error="${extra.error}"`);
	if (extra?.scope) parts.push(`scope="${extra.scope}"`);
	return {
		"WWW-Authenticate": `Bearer ${parts.join(", ")}`,
		"Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
	};
}
