import type { EmailSendResult, EmailTransport, OutgoingEmail } from "@/lib/email/types";

/**
 * Sending through Resend's API. The core decides who an email is from and what it says
 * (lib/email/send.ts); this only delivers it.
 */

const RESEND_EMAILS_URL = "https://api.resend.com/emails";

/** Whether RESEND_API_KEY is set. */
export function resendConfigured(): boolean {
	return Boolean(process.env.RESEND_API_KEY?.trim());
}

/**
 * Sends one email. True when Resend took it, or answered 409: a message with this idempotency key
 * is being sent now or went out in the last 24 hours. False for anything else; never throws.
 */
export async function sendWithResend(message: OutgoingEmail & { from: string }): Promise<boolean> {
	return (await sendWithResendReason(message)).ok;
}

/** {@link sendWithResend} with Resend's reason when it refuses (its error `message`, never the key). */
export async function sendWithResendReason(message: OutgoingEmail & { from: string }): Promise<EmailSendResult> {
	const key = process.env.RESEND_API_KEY?.trim();
	if (!key) return { ok: false, reason: "RESEND_API_KEY is not set." };
	try {
		const res = await fetch(RESEND_EMAILS_URL, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key}`,
				"Content-Type": "application/json",
				...(message.idempotencyKey ? { "Idempotency-Key": message.idempotencyKey } : {}),
			},
			body: JSON.stringify({
				from: message.from,
				to: [message.to],
				subject: message.subject,
				text: message.text,
				html: message.html,
				...(message.tags ? { tags: Object.entries(message.tags).map(([name, value]) => ({ name, value })) } : {}),
			}),
			signal: AbortSignal.timeout(5000),
		});
		if (res.ok || res.status === 409) return { ok: true, status: res.status };
		const problem = (await res.json().catch(() => null)) as { name?: unknown; message?: unknown } | null;
		const name = typeof problem?.name === "string" ? problem.name : "";
		console.warn("[resend] send failed", res.status, name);
		const said = typeof problem?.message === "string" ? problem.message.replaceAll(key, "…").slice(0, 300) : "";
		return { ok: false, status: res.status, reason: said || name || `Resend answered ${res.status}.` };
	} catch (err) {
		console.warn("[resend] send skipped", err instanceof Error ? err.message : err);
		return { ok: false, reason: err instanceof Error ? err.message : "Resend could not be reached." };
	}
}

/**
 * The setup page's test: does Resend accept the API key? Lists the account's
 * domains; a key that may only send is refused that list by name, which
 * still proves the key is real. Sends nothing. The detail never holds a key.
 */
export async function checkResendSetup(): Promise<{ ok: boolean; detail: string; code?: string; values?: Record<string, string | number> }> {
	const key = process.env.RESEND_API_KEY?.trim();
	if (!key) return { ok: false, code: "resendNotSet", detail: "RESEND_API_KEY is not set." };
	try {
		const res = await fetch("https://api.resend.com/domains", {
			headers: { Authorization: `Bearer ${key}` },
			cache: "no-store",
			signal: AbortSignal.timeout(8000),
		});
		if (res.ok) {
			const body = (await res.json().catch(() => null)) as { data?: { name?: string; status?: string }[] } | null;
			const verified = (body?.data ?? []).filter((d) => d.status === "verified").map((d) => d.name);
			return {
				ok: true,
				...(verified.length ? { code: "resendVerified", values: { domains: verified.join(", ") } } : { code: "resendNoDomain" }),
				detail: verified.length
					? `Resend accepted the API key. Verified domains: ${verified.join(", ")}.`
					: "Resend accepted the API key, but no domain is verified yet, so it can only send to your own address.",
			};
		}
		const problem = (await res.json().catch(() => null)) as { name?: unknown } | null;
		if (problem?.name === "restricted_api_key") {
			return { ok: true, code: "resendRestricted", detail: "Resend accepted the API key (it may only send; its domains were not checked)." };
		}
		return { ok: false, code: "resendRefused", values: { status: res.status }, detail: `Resend refused the API key (${res.status}).` };
	} catch (err) {
		return { ok: false, detail: err instanceof Error ? err.message : "Resend could not be reached.", ...(err instanceof Error ? {} : { code: "resendUnreachable" }) };
	}
}

/** Resend as the transport for the app's own email (lib/email/transports.ts). */
export const resendEmailTransport: EmailTransport = {
	id: "resend",
	label: "Resend",
	configured: (env) => Boolean(env.RESEND_API_KEY?.trim()),
	send: sendWithResend,
	sendWithReason: sendWithResendReason,
};
