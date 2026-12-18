/**
 * A person's own tool servers (remote MCP servers they connect in Settings): the shapes a page
 * and the server agree on, the limits, and the presets. No Node and no server imports: the
 * settings panel imports this file.
 *
 * A "tool server" here is a remote MCP server reached over Streamable HTTP at an https address.
 * The desktop app's local tool servers are another thing.
 */

export const TOOL_SERVER_AUTH_KINDS = ["oauth", "bearer", "header", "none"] as const;
export type ToolServerAuthKind = (typeof TOOL_SERVER_AUTH_KINDS)[number];

export type ToolServerStatus = "ok" | "needs_reconnect" | "pending";

/** A connection as a page or an agent may see it: never its secret. */
export interface ToolServerInfo {
	id: string;
	label: string;
	url: string;
	/** The address's host, for showing where a call goes. */
	host: string;
	authKind: ToolServerAuthKind;
	/** The header's name for `header`. Not a secret. */
	headerName: string | null;
	/** The last characters of a typed token ("…a91f"), or "". */
	hint: string;
	status: ToolServerStatus;
	lastError: string | null;
	lastVerifiedAt: string | null;
	/** What the server said about itself when last checked. */
	serverName: string | null;
	toolCount: number | null;
	createdAt: string;
}

/** A server offered with its address filled in. The person still signs in themselves. */
export interface ToolServerPreset {
	id: string;
	label: string;
	url: string;
	authKind: ToolServerAuthKind;
	/** Where the vendor explains its server. */
	docsUrl: string;
}

/**
 * Checked against the vendors' own pages and their servers' metadata on 2026-12-01:
 * - Higgsfield: https://higgsfield.ai/mcp, 401 with RFC 9728 metadata at
 *   https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp
 * - HeyGen: https://developers.heygen.com/mcp/overview, metadata at
 *   https://mcp.heygen.com/.well-known/oauth-protected-resource/mcp/v1
 * Both are Streamable HTTP and sign in with OAuth (authorization code, PKCE).
 */
export const TOOL_SERVER_PRESETS: readonly ToolServerPreset[] = [
	{ id: "higgsfield", label: "Higgsfield", url: "https://mcp.higgsfield.ai/mcp", authKind: "oauth", docsUrl: "https://higgsfield.ai/mcp" },
	{ id: "heygen", label: "HeyGen", url: "https://mcp.heygen.com/mcp/v1/", authKind: "oauth", docsUrl: "https://developers.heygen.com/mcp/overview" },
];

/** The most tool servers one account may keep. */
export const MAX_TOOL_SERVERS = 8;

export const MAX_LABEL_CHARS = 60;
export const MAX_URL_CHARS = 2000;
/** The longest token or header value. */
export const MAX_SECRET_CHARS = 4000;

/** Header names a person may not set: ours to send, or ones that change how the request is read. */
const RESERVED_HEADERS = new Set([
	"host",
	"content-length",
	"content-type",
	"transfer-encoding",
	"connection",
	"accept",
	"accept-encoding",
	"user-agent",
	"cookie",
	"mcp-session-id",
	"mcp-protocol-version",
	"last-event-id",
	"upgrade",
	"te",
	"trailer",
	"expect",
	"proxy-authorization",
]);

/** A header name a person may set, as typed; null when it is not one. */
export function cleanHeaderName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const name = raw.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) return null;
	if (RESERVED_HEADERS.has(name.toLowerCase())) return null;
	return name;
}

/** Why an address was not taken, as a key the panel has words for. */
export type ToolServerUrlProblem = "invalid" | "not_https" | "credentials" | "query" | "too_long";

/**
 * The address as it is kept: https, no user name or password, no query string and no fragment.
 * Reads the text only. Whether the host is a public one is checked on the server, when a
 * request is sent (lib/tool-servers/net.ts).
 *
 * A query string is refused because the address is shown back to the person and to their agent:
 * a key belongs in the token field, where it is encrypted and never shown.
 */
export function cleanToolServerUrl(raw: unknown): { url: string } | { problem: ToolServerUrlProblem } {
	if (typeof raw !== "string" || !raw.trim()) return { problem: "invalid" };
	const text = raw.trim();
	if (text.length > MAX_URL_CHARS) return { problem: "too_long" };
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { problem: "invalid" };
	}
	if (url.protocol !== "https:") return { problem: "not_https" };
	if (url.username || url.password) return { problem: "credentials" };
	if (url.search) return { problem: "query" };
	url.hash = "";
	return { url: url.toString() };
}

export function hostOfUrl(url: string): string {
	try {
		return new URL(url).host.toLowerCase();
	} catch {
		return "";
	}
}
