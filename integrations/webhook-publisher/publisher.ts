/**
 * A webhook as a publisher: the long
 * tail (Zapier, Make, n8n, a vendor's shim, a person's own script) without a
 * plugin per vendor. Every connection is the person's own: an https address
 * and a signing secret.
 *
 * `publish` sends the resolved post as signed JSON (send.ts, README.md) and
 * reads a 2xx as the receipt. Nothing is reported afterwards and nothing can
 * be taken back.
 *
 * Posts now only. A webhook cannot hold a post until a time
 * (`scheduling.native: false`), and core does not yet fire such posts itself
 * (plan D6), so it declares `scheduling.supported: false`: core refuses a
 * later time rather than send it early, and this file refuses one too.
 *
 * Listed in `ALL_PUBLISHERS` (lib/posting/publishers.ts), which has the steps
 * for a new publisher. Its connect (./connect.ts) is reached through the
 * `connect` field below, not through a list of its own.
 *
 * Server only.
 */

import type { Publisher, PublishOutcome } from "@/lib/posting/types";
import { PublicUrlRefused, type PublicRequestDeps } from "@/lib/rss/public-url";
import { createWebhookConnect, type WebhookConnectDeps } from "./connect";
import { isTimeout, sendWebhook, storedWebhook, WEBHOOK_PLATFORM, type WebhookRequest, webhookBody, webhookOutcome } from "./send";

export interface WebhookPublisherDeps extends WebhookConnectDeps {
	/** The checked request. requestPublicUrl unless a test gives its own. */
	request?: WebhookRequest;
	/** Stand-ins for the resolver and the socket under requestPublicUrl. Tests only. */
	net?: PublicRequestDeps;
	now?: () => number;
}

const NO_TARGET: PublishOutcome = {
	state: "failed",
	code: "needs_reconnect",
	message: "This webhook's address or secret is missing. Connect it again in Settings.",
};

export function createWebhookPublisher(deps: WebhookPublisherDeps = {}): Publisher {
	return {
		id: "webhook-publisher",
		label: "Webhook",
		signupUrl: () => null,
		// Own addresses only: there is no install-wide webhook.
		levels: () => ({ hosted: false, own: true }),
		platforms: [{ platform: WEBHOOK_PLATFORM, kinds: ["video", "image", "text"] }],
		supportsPlatform: (platform) => platform === WEBHOOK_PLATFORM,
		scheduling: { native: false, supported: false, minLeadMs: 0, edit: false, cancel: false },
		reportsStatus: false,
		idempotent: false,
		mediaFetchedAt: "accept",
		connect: createWebhookConnect(deps),
		guide: {
			body: "Sends each post to an address of yours as signed JSON: for Zapier, Make, n8n or your own script, which then posts it wherever you like. Posts now only: a post cannot be scheduled through a webhook.",
			linkLabel: "",
		},

		async connectMethods() {
			return [{ id: "own-key", available: true }];
		},

		async publish(req, ctx): Promise<PublishOutcome> {
			if (req.scheduledFor) {
				return { state: "failed", code: "unsupported", message: "A webhook cannot schedule a post. Post it now instead." };
			}
			const target = storedWebhook(await ctx.credentials?.(req.account.connectionId));
			if (!target) return NO_TARGET;
			const timestamp = Math.floor((deps.now?.() ?? Date.now()) / 1000);
			const rawBody = webhookBody(req, timestamp);
			// Kept on the receipt for the history: a line of the post, never the address, the secret or the whole body.
			const payload = { summary: req.post.caption.slice(0, 500), event: "post.publish", media: req.post.media.length };
			try {
				const reply = await sendWebhook(target, rawBody, {
					timestamp,
					idempotencyKey: req.idempotencyKey,
					request: deps.request,
					net: deps.net,
				});
				return webhookOutcome(reply.status, reply.bodyText, payload);
			} catch (err) {
				// No answer: the receiver may or may not have the post. It is never sent again.
				if (isTimeout(err)) return { state: "unknown", message: "The webhook address did not answer in time.", payload };
				if (err instanceof PublicUrlRefused) {
					return { state: "failed", code: "not_configured", message: "The webhook's address is not a public https address, so nothing was sent.", payload };
				}
				return { state: "failed", code: "provider", message: "The webhook address could not be reached.", payload };
			}
		},

		/** A post already sent cannot be taken back, and none is ever waiting here. */
		async cancel() {
			return "failed";
		},
	};
}

export const webhookPublisher: Publisher = createWebhookPublisher();
