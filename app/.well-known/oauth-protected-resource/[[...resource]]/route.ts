import {
	MCP_RESOURCE_PATH,
	OAUTH_CORS_HEADERS,
	protectedResourceMetadata,
	requestOrigin,
} from "@/lib/oauth/metadata";

/**
 * GET /.well-known/oauth-protected-resource[/<resource path>] — RFC 9728.
 * The MCP endpoint's 401 points at /.well-known/oauth-protected-resource/api/mcp
 * (path-suffixed, §3.1); the bare URL answers for the origin, for clients that
 * probe it without reading the header.
 */
export async function GET(
	request: Request,
	ctx: { params: Promise<{ resource?: string[] }> },
): Promise<Response> {
	const { resource } = await ctx.params;
	const path = resource?.length ? `/${resource.join("/")}` : "";
	// Only the MCP endpoint is an OAuth-protected resource so far.
	if (path && path !== MCP_RESOURCE_PATH) {
		return Response.json({ error: "not_found" }, { status: 404, headers: OAUTH_CORS_HEADERS });
	}
	return Response.json(protectedResourceMetadata(requestOrigin(request), path), {
		headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": "public, max-age=300" },
	});
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
