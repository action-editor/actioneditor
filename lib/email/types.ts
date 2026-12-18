/**
 * The app's own email, as core and its transports both see it. Pure: types only.
 */

export interface OutgoingEmail {
	/** One address, already checked. */
	to: string;
	subject: string;
	text: string;
	html: string;
	/** The transport sends one message per key in 24 hours and answers a repeat without sending. */
	idempotencyKey?: string;
	/** Labels the transport hands back on a delivery report (lib/email/delivery.ts). */
	tags?: Record<string, string>;
}

/** What became of an email that did not reach its reader, as a transport reports it. */
export type EmailDeliveryProblem = "bounced" | "suppressed" | "complained" | "failed";

export interface EmailDeliveryReport {
	problem: EmailDeliveryProblem;
	/** The address the report names, lowercased; empty when it names none. */
	email: string;
	/** The tags the email was sent with, as the transport returns them. */
	tags: Record<string, unknown>;
}

/**
 * A way to deliver the app's own email (Resend, …). It lives in
 * integrations/<id>/ and is listed in lib/email/transports.ts. Core decides
 * who an email is from and what it says; the transport only delivers it, and
 * reports delivery problems back through its own webhook
 * (`handleEmailDeliveryReport`, lib/email/delivery.ts).
 */
export interface EmailTransport {
	/** The integration's id; named in EMAIL_TRANSPORT. */
	id: string;
	label: string;
	/** Its settings are present in this environment (beyond its manifest's `enabledWhen`). */
	configured(env: Record<string, string | undefined>): boolean;
	/**
	 * Deliver one message. True when it was taken, or when a message with the
	 * same idempotency key already went out; false otherwise. Never throws.
	 */
	send(message: OutgoingEmail & { from: string }): Promise<boolean>;
	/**
	 * The same as {@link send}, with the provider's reason when it refuses: for the admin's
	 * test email (lib/email/test-email.ts). Optional; without it a refusal has no reason.
	 * The reason never holds a key.
	 */
	sendWithReason?(message: OutgoingEmail & { from: string }): Promise<EmailSendResult>;
}

/** One send's outcome, with the provider's reason when it refused. */
export interface EmailSendResult {
	ok: boolean;
	/** The provider's HTTP status, when it answered. */
	status?: number;
	/** The provider's own words, such as "The example.com domain is not verified". */
	reason?: string;
}
