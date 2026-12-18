/**
 * Page names for member pages, /u/<handle>.
 * The rules only: lib/pages/member.ts claims them (SQL function claim_handle,
 * supabase/schema.sql, which also enforces the shape).
 * Shared with the browser, for the live check in Settings → My page.
 */

export const HANDLE_MIN = 3;
export const HANDLE_MAX = 30;

/** The shape the database also checks: a–z, 0–9 and hyphens, not at either end. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;

/**
 * Words no member may take: the app's own top-level addresses (a handle never
 * shadows one, and /u/admin must not look like the admin), brand names, and
 * words that would pass for the site's own staff. The site's owner adds more
 * in /admin → Pages (site setting `reservedHandles`).
 */
export const RESERVED_HANDLES: readonly string[] = [
	// Addresses
	"about", "account", "admin", "ai-window", "api", "app", "apps", "assets", "auth", "avatar-invite", "billing", "blog",
	"callback", "checkout", "cloned-voice-invite", "coming-soon", "community", "connect", "contact", "dashboard", "docs",
	"document", "download", "editor", "ext", "extension", "faq", "guest", "help", "home", "host", "index", "inspiration-invite",
	"legal", "licenses", "live", "login", "logout", "mcp", "me", "new", "oauth", "object-invite", "page", "pages", "plan",
	"plans", "plugins", "pricing", "privacy", "profile", "recorder", "register", "root", "security", "set", "set-invite",
	"settings", "setup", "share", "signin", "signup", "social", "start", "static", "status", "storyline-invite", "support",
	"team", "terms", "training", "u", "ugc", "unlock", "upgrade", "upload", "user", "users", "well-known", "worker",
	"workspace", "www",
	// Brands and look-alikes of the site itself
	"actioneditor", "action-editor", "anthropic", "chatgpt", "claude", "contentrewards", "contentrewardsai",
	"content-rewards", "extendcontent", "extensiblecontent", "fredirect", "gemini", "gohighlevel", "google", "highlevel",
	"leadconnector", "openai",
	// Staff
	"moderator", "moderators", "official", "owner", "staff", "system", "team-support",
];

/** What a person typed, as a handle: lowercase, spaces and other characters as single hyphens, trimmed. */
export function normalizeHandle(input: string): string {
	return input
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, HANDLE_MAX)
		.replace(/-+$/g, "");
}

export type HandleProblem = "short" | "long" | "characters" | "reserved";

/** Why `handle` (already normalized) can't be anyone's, or null when its shape is fine. Whether it is free is the database's answer. */
export function handleProblem(handle: string, extraReserved: readonly string[] = []): HandleProblem | null {
	if (handle.length < HANDLE_MIN) return "short";
	if (handle.length > HANDLE_MAX) return "long";
	if (!HANDLE_PATTERN.test(handle) || handle.includes("--")) return "characters";
	if (RESERVED_HANDLES.includes(handle) || extraReserved.includes(handle)) return "reserved";
	return null;
}

/**
 * A first handle to offer, from the person's name ("María López" →
 * "maria-lopez"), else from their email's name; never one that is reserved
 * ("support@…" offers nothing rather than a name it would then refuse).
 */
export function suggestHandle(name: string | null | undefined, email: string | null | undefined, extraReserved: readonly string[] = []): string {
	for (const raw of [name ?? "", (email ?? "").split("@")[0] ?? ""]) {
		const handle = normalizeHandle(raw);
		if (!handleProblem(handle, extraReserved)) return handle;
	}
	return "";
}
