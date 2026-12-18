import { isIntegrationEnabled } from "@/integrations";
import { resendEmailTransport } from "@/integrations/resend";
import type { EmailTransport } from "@/lib/email/types";

/**
 * Every email transport the app knows, in the order they are tried. Server
 * only: each one's module reaches its provider's API. Adding a transport is a
 * line here and an `integrations/<id>/` folder that exports an
 * {@link EmailTransport} (integrations/resend is the model).
 */
export const ALL_EMAIL_TRANSPORTS: readonly EmailTransport[] = [resendEmailTransport];

/**
 * The transport the app's own email goes through, or null when there is none:
 * the first one whose integration is enabled (its manifest's `enabledWhen`)
 * and whose own settings are present. `EMAIL_TRANSPORT` (one id, or `none`)
 * picks one when several are set up, or switches the app's email off.
 */
export function activeEmailTransport(
	env: Record<string, string | undefined> = process.env,
	transports: readonly EmailTransport[] = ALL_EMAIL_TRANSPORTS,
): EmailTransport | null {
	const wanted = env.EMAIL_TRANSPORT?.trim().toLowerCase() || null;
	return (
		transports.find((t) => (!wanted || wanted === t.id) && isIntegrationEnabled(t.id, env) && t.configured(env)) ?? null
	);
}

export function getEmailTransport(id: string): EmailTransport | null {
	return ALL_EMAIL_TRANSPORTS.find((t) => t.id === id) ?? null;
}
