/**
 * URL-safe invite token. Kept free of Supabase so MCP tool modules can mint
 * tokens without any client at import time.
 */
export function generateInviteToken(): string {
	const bytes = new Uint8Array(24);
	crypto.getRandomValues(bytes);
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
