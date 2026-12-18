/**
 * Which kind of server this code is running on.
 *
 * The app runs on Node (Vercel, a developer's machine) and on Cloudflare
 * Workers (workerd). Workers load no native module and open no socket through
 * node:http, so the few places that need either take another path there.
 * workerd says what it is in `navigator.userAgent`, with or without
 * nodejs_compat; Node's own says "Node.js/<version>".
 */
export function isWorkersRuntime(): boolean {
	return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}
