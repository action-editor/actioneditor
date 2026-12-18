/**
 * Connecting a person's own Upload-Post account: they paste an API key from
 * their Upload-Post dashboard (free or paid). Core stores it encrypted
 * (lib/posting/connections.ts); this checks it, lists the social accounts
 * under it, and makes the page where they connect more.
 *
 * Server only. It never touches a table.
 */

import { type ExternalAccount, type PublisherConnect, PublisherConnectError } from "@/lib/posting/types";
import { storedApiKey, uploadPostCall } from "./api";
import { parseUploadPostAccounts, UPLOAD_POST_PLATFORMS, uploadPostMessage } from "./map";

/** The Upload-Post profile new accounts are connected under when the person has none. */
export function defaultProfileName(userId: string): string {
	return `action-editor-${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10)}`;
}

function keyOrThrow(stored: unknown): string {
	const key = storedApiKey(stored);
	if (!key) throw new PublisherConnectError("invalid", "This Upload-Post connection has no API key. Connect it again.");
	return key;
}

export const uploadPostConnect: PublisherConnect = {
	publisher: "upload-post",
	// One key. The message keys are the words Settings has always shown for it, in every language.
	credentialFields: [
		{
			key: "apiKey",
			label: "Upload-Post API key",
			secret: true,
			help: "Copy it from your Upload-Post dashboard. It is kept encrypted and is never shown again.",
			messageKeys: { label: "keyLabel", help: "keyHint" },
		},
	],
	emptyText: "No Upload-Post key connected yet.",
	messageKeys: { emptyText: "none" },

	async fromInput(input, ctx) {
		const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
		if (apiKey.length < 20 || /\s/.test(apiKey)) {
			throw new PublisherConnectError("invalid", "Paste the API key from your Upload-Post dashboard.");
		}
		const me = await uploadPostCall(apiKey, "/uploadposts/me", {}, ctx.fetch).catch(() => null);
		if (!me) throw new PublisherConnectError("provider", "Upload-Post could not be reached. Try again in a moment.");
		if (me.status === 401 || me.status === 403) {
			throw new PublisherConnectError("invalid", "Upload-Post did not accept that API key. Copy it again from your dashboard.");
		}
		if (me.status < 200 || me.status >= 300) {
			throw new PublisherConnectError("provider", uploadPostMessage(me.body, `Upload-Post answered ${me.status}`));
		}
		const b = (me.body ?? {}) as Record<string, unknown>;
		const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
		const plan = typeof b.plan === "string" ? b.plan : "";
		if (!email) throw new PublisherConnectError("provider", "Upload-Post did not say whose key that is.");
		return {
			accountId: email,
			displayName: plan ? `${email} (${plan})` : email,
			method: "own-key",
			stored: { apiKey },
			meta: { plan },
		};
	},

	async listAccounts(stored, _meta, ctx): Promise<ExternalAccount[]> {
		const reply = await uploadPostCall(keyOrThrow(stored), "/uploadposts/users", {}, ctx.fetch);
		if (reply.status === 401) throw new PublisherConnectError("invalid", "Upload-Post no longer accepts this API key.");
		if (reply.status < 200 || reply.status >= 300) {
			throw new PublisherConnectError("provider", uploadPostMessage(reply.body, `Upload-Post answered ${reply.status}`));
		}
		const known = new Set<string>(UPLOAD_POST_PLATFORMS);
		return parseUploadPostAccounts(reply.body).filter((a) => known.has(a.platform));
	},

	/**
	 * Upload-Post's own connect page for one profile, good for 48 hours. The
	 * person's first profile is used; with none, one is made for this app (a
	 * free account has two).
	 */
	async connectUrl(stored, meta, opts, ctx) {
		const apiKey = keyOrThrow(stored);
		let profile = typeof meta.profile === "string" ? meta.profile : "";
		if (!profile) {
			const list = await uploadPostCall(apiKey, "/uploadposts/users", {}, ctx.fetch);
			const profiles = (list.body as { profiles?: Array<{ username?: string }> } | null)?.profiles;
			profile = (Array.isArray(profiles) && profiles[0]?.username) || "";
		}
		if (!profile) {
			profile = defaultProfileName(ctx.userId);
			const made = await uploadPostCall(apiKey, "/uploadposts/users", { json: { username: profile } }, ctx.fetch);
			if (made.status === 403) {
				throw new PublisherConnectError("plan", "Your Upload-Post plan has no profile left. Remove one in Upload-Post, or upgrade there.");
			}
			// 409: the name is taken, which for this name means an earlier attempt made it.
			if (made.status !== 409 && (made.status < 200 || made.status >= 300)) {
				throw new PublisherConnectError("provider", uploadPostMessage(made.body, `Upload-Post answered ${made.status}`));
			}
		}
		const jwt = await uploadPostCall(
			apiKey,
			"/uploadposts/users/generate-jwt",
			{
				json: {
					username: profile,
					redirect_url: opts.returnUrl,
					preserve_settings: true,
					...(opts.platforms?.length ? { platforms: opts.platforms } : {}),
				},
			},
			ctx.fetch,
		);
		const url = (jwt.body as { access_url?: unknown } | null)?.access_url;
		if (jwt.status < 200 || jwt.status >= 300 || typeof url !== "string" || !url.startsWith("https://")) {
			throw new PublisherConnectError("provider", uploadPostMessage(jwt.body, "Upload-Post did not return a connect page."));
		}
		return { url, meta: { profile } };
	},
};
