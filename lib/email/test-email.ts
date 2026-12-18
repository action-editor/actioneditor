import { fromHeader } from "@/lib/email/send";
import { activeEmailTransport } from "@/lib/email/transports";
import type { EmailTransport } from "@/lib/email/types";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * /admin → Keys "Send a test email": one email through the transport the app's own email
 * uses (lib/email/send.ts), from AUTH_EMAIL_FROM, with the provider's reason when it is
 * refused. Sign-in codes do not go this way (the database's mailer sends those), so this
 * proves the app's own email only. Server only; the route checks the admin.
 */

export type TestEmailCode = "badAddress" | "noFrom" | "noTransport" | "refused" | "sent";

export interface TestEmailResult {
	ok: boolean;
	code: TestEmailCode;
	/** The From header used, when there is one. */
	from?: string;
	/** The transport's label, when there is one. */
	transport?: string;
	/** The provider's reason, when it refused. */
	reason?: string;
}

/** Pure apart from the transport: what to send and to whom decided, then sent. */
export async function sendTestEmail(
	to: unknown,
	site: string,
	deps: { from?: () => string | null; transport?: () => EmailTransport | null } = {},
): Promise<TestEmailResult> {
	if (!deps.from && !deps.transport) await applyStoredSettings();
	const address = guestCheckoutEmail(to);
	if (!address) return { ok: false, code: "badAddress" };
	const from = (deps.from ?? fromHeader)();
	if (!from) return { ok: false, code: "noFrom" };
	const transport = (deps.transport ?? (() => activeEmailTransport()))();
	if (!transport) return { ok: false, code: "noTransport", from };
	const when = new Date().toISOString().replace("T", " ").slice(0, 19);
	const message = {
		from,
		to: address,
		subject: "Test email from your site",
		text: `This is a test email from ${site}, sent ${when} UTC from /admin → Keys through ${transport.label}.\n\nIf you can read this, the email your site sends itself works.`,
		html: `<p>This is a test email from <strong>${escapeHtml(site)}</strong>, sent ${when} UTC from /admin → Keys through ${escapeHtml(transport.label)}.</p><p>If you can read this, the email your site sends itself works.</p>`,
		tags: { kind: "admin_test" },
	};
	try {
		const result = transport.sendWithReason ? await transport.sendWithReason(message) : { ok: await transport.send(message) };
		if (result.ok) return { ok: true, code: "sent", from, transport: transport.label };
		return { ok: false, code: "refused", from, transport: transport.label, ...("reason" in result && result.reason ? { reason: result.reason } : {}) };
	} catch (err) {
		return { ok: false, code: "refused", from, transport: transport.label, reason: err instanceof Error ? err.message : String(err) };
	}
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}
