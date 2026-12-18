/** The app's authorization server, on the Supabase store. Server-only. */

import { createOAuthServer, OAuthError } from "./server";
import { oauthJson } from "./metadata";
import { createSupabaseOAuthStore } from "./supabase-store";

export function appOAuthServer() {
	return createOAuthServer({ store: createSupabaseOAuthStore() });
}

/** An OAuthError as its JSON response; anything else as a 500 without details. */
export function oauthErrorResponse(err: unknown): Response {
	if (err instanceof OAuthError) {
		return oauthJson(err.toJSON(), err.status);
	}
	console.error("[oauth] server error:", err instanceof Error ? err.message : "unknown");
	return oauthJson({ error: "server_error", error_description: "The authorization server failed." }, 500);
}
