/**
 * The SETUP_TOKEN check both setup routes share (src/routes/api/setup/database.ts
 * and assets.ts). Those routes need no sign-in (a new install has no users), so
 * the token is all that stands between the internet and the install's server
 * key; after setup, the database route can still run update SQL.
 *
 * - A token shorter than {@link MIN_SETUP_TOKEN_LENGTH} counts as not set: setup
 *   stays closed. Only a caller who sends that exact short token (the
 *   operator) is told why, in a 503.
 * - Anyone else gets the same 401 whether or not a token is configured, so an
 *   anonymous request cannot tell whether setup is still open.
 * - Wrong tokens are counted per client address, in memory on this instance:
 *   after {@link SETUP_ATTEMPT_LIMIT} in {@link SETUP_ATTEMPT_WINDOW_MS}, 429
 *   until the window passes.
 */

import { type ClientIpPlatform, clientIp } from "@/lib/util/client-ip";

export const MIN_SETUP_TOKEN_LENGTH = 32;
export const SETUP_ATTEMPT_LIMIT = 10;
export const SETUP_ATTEMPT_WINDOW_MS = 10 * 60_000;
/** Addresses remembered at once; the oldest are forgotten first. */
const MAX_TRACKED = 10_000;

export type SetupTokenRefusal = { status: 401 | 429 | 503; body: { error: string; code: string } };

const failures = new Map<string, number[]>();

/** Equal strings compared in time that does not depend on where they differ. */
export function sameSecret(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

/**
 * The caller's address as the platform reports it (lib/util/client-ip.ts): never the first
 * `x-forwarded-for` entry or a `cf-connecting-ip` the platform passes through as sent, which
 * the caller writes and could change on every try to escape the limit.
 */
export function clientAddress(
	request: Request,
	platform?: ClientIpPlatform,
	env?: Record<string, string | undefined>,
): string {
	return clientIp(request.headers, platform, env) ?? "unknown";
}

function recent(address: string, now: number): number[] {
	const kept = (failures.get(address) ?? []).filter((t) => now - t < SETUP_ATTEMPT_WINDOW_MS);
	if (kept.length) failures.set(address, kept);
	else failures.delete(address);
	return kept;
}

function recordFailure(address: string, now: number): void {
	const list = recent(address, now);
	list.push(now);
	failures.delete(address);
	failures.set(address, list);
	while (failures.size > MAX_TRACKED) {
		const oldest = failures.keys().next().value;
		if (oldest === undefined) break;
		failures.delete(oldest);
	}
}

const WRONG: SetupTokenRefusal = {
	status: 401,
	body: {
		error: `Wrong setup token, or this project has no SETUP_TOKEN secret of at least ${MIN_SETUP_TOKEN_LENGTH} characters yet.`,
		code: "wrong_setup_token",
	},
};

/**
 * Null when the request carries this install's setup token; otherwise the
 * refusal to send. `env` and `now` are for tests.
 */
export function checkSetupToken(
	request: Request,
	env: Record<string, string | undefined> = process.env,
	now = Date.now(),
): SetupTokenRefusal | null {
	const address = clientAddress(request);
	if (recent(address, now).length >= SETUP_ATTEMPT_LIMIT) {
		return {
			status: 429,
			body: { error: "Too many wrong setup tokens from this address. Wait a few minutes and try again.", code: "setup_token_attempts" },
		};
	}
	const configured = env.SETUP_TOKEN ?? "";
	const sent = request.headers.get("x-setup-token") ?? "";
	if (configured && sent && sameSecret(sent, configured)) {
		if (configured.length >= MIN_SETUP_TOKEN_LENGTH) return null;
		return {
			status: 503,
			body: {
				error: `SETUP_TOKEN is shorter than ${MIN_SETUP_TOKEN_LENGTH} characters, so setup stays closed. Replace its value with a longer one (the setup page makes one of 64).`,
				code: "short_setup_token",
			},
		};
	}
	recordFailure(address, now);
	return WRONG;
}

/** Tests: forget every counted attempt. */
export function resetSetupTokenAttempts(): void {
	failures.clear();
}
