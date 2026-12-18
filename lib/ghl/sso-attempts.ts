/**
 * A limit on failed tries at HighLevel's SSO payload, per caller address.
 *
 * The payload has no integrity check (lib/ghl/sso.ts, `decryptSsoPayload`), so a forged one
 * is a matter of how many altered ciphertexts someone may try: the strict reading there makes
 * each try very unlikely to pass, and this keeps the tries few. A real page never sends a bad
 * payload, so anyone who does several times is refused for the rest of the window, with the
 * same answer a bad payload gets.
 *
 * The counts live in this instance's memory, like the other limiters here
 * (lib/guest/anon-limits.ts): they slow a script down without being an exact count across
 * instances. A caller whose address is not known is not limited: every such caller would
 * share one count, and one of them could lock the rest out.
 *
 * Server only.
 */
import { type GhlSsoContext, verifyGhlSso } from "@/lib/ghl/sso";
import { clientIp } from "@/lib/util/client-ip";

/** Bad payloads one address may send in a window before every payload from it is refused. */
export const SSO_FAILURES_MAX = 10;
export const SSO_FAILURES_WINDOW_MS = 10 * 60 * 1000;
const MAX_KEYS = 5000;

const failures = new Map<string, number[]>();

function recent(key: string, now: number): number[] {
	return (failures.get(key) ?? []).filter((t) => now - t < SSO_FAILURES_WINDOW_MS);
}

function refused(key: string, now: number): boolean {
	return recent(key, now).length >= SSO_FAILURES_MAX;
}

function noteFailure(key: string, now: number): void {
	const hits = recent(key, now);
	hits.push(now);
	// Re-insert so the Map's order is least recently used first, and drop that one when full.
	failures.delete(key);
	failures.set(key, hits);
	while (failures.size > MAX_KEYS) {
		const oldest = failures.keys().next().value;
		if (oldest === undefined) break;
		failures.delete(oldest);
	}
}

/**
 * `verifyGhlSso` for a payload that came in a request: null for a bad payload, and null for
 * any payload from an address that has sent too many bad ones lately. Refused tries are not
 * counted again, so the refusal ends when the window does.
 */
export function verifyGhlSsoFrom(
	payload: string | null | undefined,
	headers: Headers,
	now: number = Date.now(),
): GhlSsoContext | null {
	if (!payload) return null;
	const ip = clientIp(headers);
	if (ip && refused(ip, now)) return null;
	const context = verifyGhlSso(payload);
	if (!context && ip) noteFailure(ip, now);
	return context;
}

/** Test seam. */
export function resetSsoAttempts(): void {
	failures.clear();
}
