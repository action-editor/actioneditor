import { defineIntegration } from "../define";

export default defineIntegration({
	id: "resend",
	label: "Resend",
	kind: "email",
	summary:
		"The transport for the email the app sends itself (the team seat notice, the prepaid month reminders), and the webhook that reports bounces back to the core.",
	enabledWhen: ["RESEND_API_KEY"],
	env: [
		{ name: "RESEND_API_KEY", secret: true, about: "Resend API key. The sender is the core's AUTH_EMAIL_FROM, on a domain verified in Resend." },
		{ name: "RESEND_WEBHOOK_SECRET", secret: true, about: "Signing secret (whsec_…) of the webhook that posts delivery problems." },
	],
	routes: ["resend"],
	webhooks: [{ path: "/api/resend/webhook", verifiedBy: "Svix signature with RESEND_WEBHOOK_SECRET" }],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/email/types.ts (EmailTransport, OutgoingEmail, EmailDeliveryReport)", "lib/email/transports.ts (lists it)", "lib/email/delivery.ts (handleEmailDeliveryReport)"],
	operatorSetup: {
		url: "https://resend.com/api-keys",
		label: "Resend: API keys",
		steps: "Verify your sending domain under Domains first (AUTH_EMAIL_FROM must be on it), then create an API key. For delivery problems, add a webhook under Webhooks and copy its signing secret.",
	},
});
