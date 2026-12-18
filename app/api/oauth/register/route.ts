import { OAUTH_CORS_HEADERS, oauthJson } from "@/lib/oauth/metadata";
import { appOAuthServer, oauthErrorResponse } from "@/lib/oauth/server-instance";

/**
 * POST /api/oauth/register — RFC 7591 dynamic client registration (public clients).
 * Body (JSON): { redirect_uris: string[], client_name?, client_uri?, logo_uri?,
 *   scope?, grant_types?, response_types?, token_endpoint_auth_method?: "none" }
 * 201: { client_id, client_id_issued_at, client_name, redirect_uris, grant_types,
 *   response_types, token_endpoint_auth_method: "none", scope }
 * 400: { error: "invalid_redirect_uri" | "invalid_client_metadata", error_description }
 */
export async function POST(request: Request): Promise<Response> {
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return oauthJson({ error: "invalid_client_metadata", error_description: "Body must be a JSON object." }, 400);
	}
	try {
		return oauthJson(await appOAuthServer().registerClient(body), 201);
	} catch (err) {
		return oauthErrorResponse(err);
	}
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
