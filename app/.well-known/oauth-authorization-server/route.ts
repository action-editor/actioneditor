import { authorizationServerMetadata, OAUTH_CORS_HEADERS, requestOrigin } from "@/lib/oauth/metadata";

/** GET /.well-known/oauth-authorization-server — RFC 8414 metadata; the issuer is this origin. */
export function GET(request: Request): Response {
	return Response.json(authorizationServerMetadata(requestOrigin(request)), {
		headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": "public, max-age=300" },
	});
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
