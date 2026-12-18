import { OAUTH_CORS_HEADERS, oauthJson, readOAuthForm } from "@/lib/oauth/metadata";
import { appOAuthServer, oauthErrorResponse } from "@/lib/oauth/server-instance";

/**
 * POST /api/oauth/token (application/x-www-form-urlencoded; JSON also read)
 *
 * grant_type=authorization_code: code, client_id, redirect_uri, code_verifier
 * grant_type=refresh_token: refresh_token, client_id, scope? (may only narrow)
 *
 * 200: { access_token: "ae_at_…", token_type: "Bearer", expires_in: 3600,
 *        refresh_token: "ae_rt_…", scope }
 * 400: { error: invalid_request | invalid_grant | invalid_scope | unsupported_grant_type, error_description }
 * 401: { error: "invalid_client", … }
 */
export async function POST(request: Request): Promise<Response> {
	const form = await readOAuthForm(request);
	const server = appOAuthServer();
	try {
		switch (form.get("grant_type")) {
			case "authorization_code":
				return oauthJson(
					await server.exchangeCode({
						code: form.get("code"),
						clientId: form.get("client_id"),
						redirectUri: form.get("redirect_uri"),
						codeVerifier: form.get("code_verifier"),
					}),
				);
			case "refresh_token":
				return oauthJson(
					await server.refresh({
						refreshToken: form.get("refresh_token"),
						clientId: form.get("client_id"),
						scope: form.get("scope"),
					}),
				);
			default:
				return oauthJson(
					{
						error: "unsupported_grant_type",
						error_description: "grant_type must be authorization_code or refresh_token.",
					},
					400,
				);
		}
	} catch (err) {
		return oauthErrorResponse(err);
	}
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
