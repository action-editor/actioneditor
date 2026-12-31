import { activeEmailTransport } from "@/lib/email/transports";
import type { OutgoingEmail } from "@/lib/email/types";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { getAppExperienceName } from "@/lib/site/account-pages";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * Email the app sends itself: the team seat notice (lib/team/seat-notice.ts) and the reminders
 * before a prepaid month ends (lib/payments/prepaid-reminder.ts).
 *
 * Core owns who it is from and what is sent; a transport delivers it (lib/email/transports.ts:
 * today Resend, the same account and sender Supabase Auth uses for sign-in codes, so it needs no
 * setup of its own). Without a transport that is set up and AUTH_EMAIL_FROM nothing is sent
 * ({@link emailSendingOn}).
 */

export type { EmailDeliveryProblem, EmailDeliveryReport, EmailTransport, OutgoingEmail } from "@/lib/email/types";

/** The From header: the site's name and AUTH_EMAIL_FROM, or null when that is not an address. */
export function fromHeader(): string | null {
	const address = guestCheckoutEmail(process.env.AUTH_EMAIL_FROM);
	if (!address) return null;
	// The name the sign-in emails carry, without what has a meaning of its own in a From header ("Brand: Videos", "Videos @ Home").
	const name = getAppExperienceName().replace(/[\s<>()[\]:;@\\,"]+/g, " ").trim() || "Action Editor";
	return `${name} <${address}>`;
}

/** Whether the app sends email at all. Screens read this to say what happens. */
export function emailSendingOn(): boolean {
	return activeEmailTransport() !== null && fromHeader() !== null;
}

/** Sends one email. True when it was sent or already had been (same key); never throws. */
export async function sendEmail(message: OutgoingEmail): Promise<boolean> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const from = fromHeader();
	const transport = activeEmailTransport();
	if (!from || !transport) return false;
	try {
		return await transport.send({ ...message, from });
	} catch (err) {
		// A transport must not throw; one that does still costs only this email.
		console.warn(`[email] ${transport.id} send failed`, err instanceof Error ? err.message : err);
		return false;
	}
}
