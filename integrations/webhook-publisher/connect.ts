/**
 * Connecting a webhook: the person types an https address and a signing
 * secret. Core stores both encrypted (lib/posting/connections.ts); this checks
 * them and describes the one "account" a webhook is. Nothing is sent to the
 * address when it is saved: the first request is the first post.
 *
 * The address is treated as a secret too (a Zapier or Make hook address is
 * its own password): only its host name is kept readable.
 *
 * Server only. It never touches a table.
 */

import { type ExternalAccount, type PublisherConnect, PublisherConnectError } from "@/lib/posting/types";
import { resolvePublicHttpUrl } from "@/lib/rss/public-url";
import { storedWebhook, WEBHOOK_PLATFORM, WEBHOOK_SECRET_MIN, webhookAccountId, webhookAddress, webhookSecret } from "./send";

export interface WebhookConnectDeps {
	/** Whether every address the host resolves to is public. resolvePublicHttpUrl unless a test gives its own. */
	resolvesPublic?: (url: string) => Promise<boolean>;
}

export function createWebhookConnect(deps: WebhookConnectDeps = {}): PublisherConnect {
	const resolvesPublic = deps.resolvesPublic ?? (async (url: string) => (await resolvePublicHttpUrl(url)) !== null);
	return {
		publisher: "webhook-publisher",
		credentialFields: [
			{
				key: "url",
				label: "Webhook address",
				secret: false,
				placeholder: "https://hooks.example.com/…",
				help: "An https address on the public internet. Each post is sent to it as JSON.",
			},
			{
				key: "secret",
				label: "Signing secret",
				secret: true,
				help: `At least ${WEBHOOK_SECRET_MIN} characters, made up by you. Every request is signed with it so your receiver can check it came from here. It is kept encrypted and never shown again.`,
			},
		],
		emptyText: "No webhook connected yet.",

		async fromInput(input) {
			const url = webhookAddress(input.url);
			const secret = webhookSecret(input.secret);
			if (!(await resolvesPublic(url.href))) {
				throw new PublisherConnectError("invalid", "That address could not be found on the public internet. Check it and try again.");
			}
			return {
				accountId: webhookAccountId(url),
				displayName: url.hostname,
				method: "own-key",
				stored: { url: url.href, secret },
				meta: { host: url.hostname },
			};
		},

		/** A webhook is one account: what it posts to is the receiver's business. */
		async listAccounts(stored, meta): Promise<ExternalAccount[]> {
			const target = storedWebhook(stored);
			if (!target) throw new PublisherConnectError("invalid", "This webhook has no address or secret. Connect it again.");
			const url = webhookAddress(target.url);
			return [
				{
					platform: WEBHOOK_PLATFORM,
					externalAccountId: webhookAccountId(url),
					externalWorkspaceId: null,
					displayName: typeof meta.host === "string" && meta.host ? meta.host : url.hostname,
				},
			];
		},
	};
}

export const webhookConnect: PublisherConnect = createWebhookConnect();
