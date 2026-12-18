/**
 * Discovery documents: RFC 8414 authorization server metadata and RFC 9728
 * protected resource metadata, plus the request-origin helper the routes use
 * as the issuer. Pure apart from reading request headers.
 */

import { requestPublicOrigin } from "@/lib/auth/request-host";
import { OAUTH_SCOPES } from "./scopes";

/**
 * The origin a request was made to: its own Host, as proxy.ts routes by. A forwarded host is
 * honoured only behind a local proxy or tunnel (lib/auth/request-host.ts), so a client cannot
 * name the issuer, or the origin the consent post is checked against, by sending one.
 */
export function requestOrigin(request: { url: string; headers: Headers }): string {
	return requestPublicOrigin(request);
}

/** The MCP endpoint, the protected resource OAuth tokens are for. */
export const MCP_RESOURCE_PATH = "/api/mcp";

export function authorizationServerMetadata(issuer: string) {
	return {
		issuer,
		authorization_endpoint: `${issuer}/api/oauth/authorize`,
		token_endpoint: `${issuer}/api/oauth/token`,
		registration_endpoint: `${issuer}/api/oauth/register`,
		revocation_endpoint: `${issuer}/api/oauth/revoke`,
		scopes_supported: [...OAUTH_SCOPES],
		response_types_supported: ["code"],
		response_modes_supported: ["query"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
		revocation_endpoint_auth_methods_supported: ["none"],
		authorization_response_iss_parameter_supported: true,
	};
}

/**
 * RFC 9728 metadata for the resource at `origin + resourcePath` (the path the
 * well-known URL was suffixed with; "" for the bare well-known URL).
 */
export function protectedResourceMetadata(origin: string, resourcePath: string) {
	return {
		resource: resourcePath ? `${origin}${resourcePath}` : origin,
		authorization_servers: [origin],
		scopes_supported: [...OAUTH_SCOPES],
		bearer_methods_supported: ["header"],
		resource_name: "Action Editor",
	};
}

/** Where a 401 from the MCP endpoint points clients (MCP authorization spec). */
export function mcpResourceMetadataUrl(origin: string): string {
	return `${origin}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`;
}

/** CORS for the endpoints browser-based OAuth clients call directly (no cookies involved). */
export const OAUTH_CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version",
	"Access-Control-Max-Age": "600",
};

export function oauthJson(body: unknown, status = 200, extra?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			Pragma: "no-cache",
			...OAUTH_CORS_HEADERS,
			...extra,
		},
	});
}

/** Read an OAuth POST body: form-encoded per spec, JSON accepted for lenient clients. */
export async function readOAuthForm(request: Request): Promise<URLSearchParams> {
	const type = request.headers.get("content-type") ?? "";
	if (type.includes("application/json")) {
		const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
		const out = new URLSearchParams();
		for (const [k, v] of Object.entries(body ?? {})) if (typeof v === "string") out.set(k, v);
		return out;
	}
	const text = await request.text().catch(() => "");
	return new URLSearchParams(text);
}
