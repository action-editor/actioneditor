/**
 * The routes that accept a host session (the X-AE-Host-Session
 * header, integrations/hosts/session.ts). The editor opened from a host
 * sends the header to these and to nothing else, and its fetch guard
 * lets these through. A route belongs here only once it calls
 * requireHostSession (directly or through integrations/hosts/cloud-gate.ts)
 * itself and scopes what it reads and writes to the session's site and
 * host user.
 *
 * Cloud routes wired so far (integrations/hosts/cloud-gate.ts):
 * - POST/GET /api/source-transcribe/offload: transcription of a file the
 *   site serves, filed under the site + host user, read back by job id.
 * - GET/DELETE /api/mcp/jobs/<job uuid>: status and cancel of a job this
 *   session started. Only that exact shape: /api/mcp/jobs itself (the
 *   account's whole queue), pause, resume, reorder and the -all routes read
 *   the cookie and stay off the list.
 *
 * Browser-safe: no imports.
 */

/** The header a host session travels in (integrations/hosts/session.ts), as the editor sends it. */
export const HOST_SESSION_HEADER_NAME = "X-AE-Host-Session";

export const HOST_SESSION_ROUTE_PREFIXES: readonly string[] = [
	"/api/hosts/launch",
	"/api/hosts/session",
	"/api/hosts/link/start",
	"/api/source-transcribe/offload",
];

/** Exact paths (no prefix match) that accept the session. */
export const HOST_SESSION_ROUTE_PATTERNS: readonly RegExp[] = [
	/^\/api\/mcp\/jobs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
];

/** True when a same-origin path may carry the site session header. */
export function acceptsHostSession(pathname: string): boolean {
	return (
		HOST_SESSION_ROUTE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(`${p}?`)) ||
		HOST_SESSION_ROUTE_PATTERNS.some((re) => re.test(pathname))
	);
}
