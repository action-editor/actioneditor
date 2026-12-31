/**
 * Whether AgentCash can take real payments here. Pure: no router, so the
 * payment-method registry (lib/payments/methods.ts) can ask without building
 * the router and loading the payment libraries.
 *
 * Placeholder credentials keep the build and import-time router
 * construction working when AgentCash env is unset (router.ts); real
 * settlement needs CDP keys and a real payee.
 */

export const PLACEHOLDER_PAYEE = "0x1111111111111111111111111111111111111111";
export const PLACEHOLDER_CDP = "placeholder";

export function agentCashConfigured(env: Record<string, string | undefined> = process.env): boolean {
	const payee = env.EVM_PAYEE_ADDRESS?.trim();
	const cdpId = env.CDP_API_KEY_ID?.trim();
	const cdpSecret = env.CDP_API_KEY_SECRET?.trim();
	if (!payee || payee === PLACEHOLDER_PAYEE || /^0x0{40}$/i.test(payee)) return false;
	if (!cdpId || !cdpSecret) return false;
	if (cdpId === PLACEHOLDER_CDP || cdpSecret === PLACEHOLDER_CDP) return false;
	return true;
}

/** Shortest MPP_SECRET_KEY taken: 32 characters (`openssl rand -hex 32` gives 64). */
export const MPP_SECRET_MIN_LENGTH = 32;

export type MppDecision = { enabled: true } | { enabled: false; reason: string };

/**
 * Whether MPP (Tempo) payments are on. Pure.
 *
 * MPP challenges are HMAC'd with MPP_SECRET_KEY, so the key must be a real
 * random secret the operator set: it was once derived from the payee address,
 * which is public, so anyone could mint challenges the server accepted. There
 * is no default now: no key, no MPP. Its replay and session state lives in the
 * router's KV store; without KV_REST_API_URL + KV_REST_API_TOKEN that store is
 * per instance memory, which lets a payment be spent once per instance, so in
 * production MPP also needs the KV store. x402 does not depend on either.
 */
export function mppDecision(env: Record<string, string | undefined>): MppDecision {
	const secret = env.MPP_SECRET_KEY?.trim();
	if (!secret) return { enabled: false, reason: "MPP_SECRET_KEY is not set" };
	if (secret.length < MPP_SECRET_MIN_LENGTH) {
		return { enabled: false, reason: `MPP_SECRET_KEY is shorter than ${MPP_SECRET_MIN_LENGTH} characters` };
	}
	const hasKv = Boolean(env.KV_REST_API_URL?.trim() && env.KV_REST_API_TOKEN?.trim());
	if (!hasKv && env.NODE_ENV === "production") {
		return {
			enabled: false,
			reason: "MPP needs KV_REST_API_URL and KV_REST_API_TOKEN in production (replay protection across instances)",
		};
	}
	return { enabled: true };
}

/** Discovery contact: AGENTCASH_CONTACT_EMAIL, else SUPPORT_EMAIL, else none. Pure. */
export function discoveryContact(
	env: Record<string, string | undefined>,
): { email: string } | undefined {
	const email = (env.AGENTCASH_CONTACT_EMAIL ?? env.SUPPORT_EMAIL)?.trim();
	return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : undefined;
}
