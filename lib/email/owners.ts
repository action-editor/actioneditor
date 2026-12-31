import { adminEmails } from "@/lib/auth/admin";
import type { OutgoingEmail } from "@/lib/email/types";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { sendEmail } from "./send";

/** Emails the site's owners (ADMIN_EMAILS), each of them once for the same `key`. Never throws. */
export async function emailOwners(message: Omit<OutgoingEmail, "to" | "idempotencyKey">, key: string): Promise<void> {
	for (const to of adminEmails()) {
		if (guestCheckoutEmail(to)) await sendEmail({ to, ...message, idempotencyKey: `${key}:${to}` });
	}
}
