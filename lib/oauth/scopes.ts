/**
 * Scopes the Action Editor authorization server grants. Kept in one list so the
 * discovery documents, the consent page and the token checks agree.
 */

export const OAUTH_SCOPES = ["mcp", "host:connect", "account:read", "learn"] as const;

/** A scope another app may ask for (consent page, discovery documents). */
export type PublicOAuthScope = (typeof OAUTH_SCOPES)[number];

/** Every scope this server grants. */
export type OAuthScope = PublicOAuthScope;

/** What the consent page says each scope lets the app do. */
export const SCOPE_DESCRIPTIONS: Record<PublicOAuthScope, string> = {
	mcp: "Use Action Editor's tools for you: open and edit your templates, run renders and jobs, and read your files and pipelines.",
	"host:connect": "Connect a site or app (such as a WordPress site) to your account, so its editor can run cloud work on your plan.",
	"account:read": "See your account's name, email address and plan.",
	learn: "Read the training and community your account can open, mark lessons finished, and post in the community as you.",
};

/** Scope used when a client asks for none (MCP clients often send no scope). */
export const DEFAULT_SCOPE: OAuthScope[] = ["mcp"];

export function isOAuthScope(value: string): value is PublicOAuthScope {
	return (OAUTH_SCOPES as readonly string[]).includes(value);
}

/**
 * Parse a space-separated scope string. Returns null when any entry is not a
 * scope this server knows, so an unknown scope is an error rather than being
 * silently dropped. Duplicates collapse; the order follows {@link OAUTH_SCOPES}.
 */
export function parseScope(raw: string | null | undefined): PublicOAuthScope[] | null {
	const parts = (raw ?? "").split(/\s+/).filter(Boolean);
	for (const p of parts) if (!isOAuthScope(p)) return null;
	return OAUTH_SCOPES.filter((s) => parts.includes(s));
}

export function formatScope(scopes: readonly string[]): string {
	return scopes.join(" ");
}
