import { OAUTH_CORS_HEADERS, oauthJson, readOAuthForm } from "@/lib/oauth/metadata";
import { appOAuthServer, oauthErrorResponse } from "@/lib/oauth/server-instance";

/**
 * POST /api/oauth/revoke — RFC 7009 (form-encoded: token, client_id, token_type_hint?)
 * A refresh token revokes its whole grant; an access token only itself.
 * 200 {} whether or not the token was known. 400/401 for a missing token or client_id.
 */
export async function POST(request: Request): Promise<Response> {
	const form = await readOAuthForm(request);
	try {
		await appOAuthServer().revoke({ token: form.get("token"), clientId: form.get("client_id") });
		return oauthJson({});
	} catch (err) {
		return oauthErrorResponse(err);
	}
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
