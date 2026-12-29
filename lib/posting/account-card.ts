/** A new account card of a pipeline's Publish settings (`generation_settings.publishingProfiles`). Pure and browser-safe. */

/** Sensible per-platform defaults applied when a profile is first added. */
export const PLATFORM_DEFAULT_SETTINGS: Record<string, Record<string, unknown>> = {
	facebook: { type: "reel" },
	instagram: { type: "reel", showOnFeed: true },
	youtube: { type: "video", privacyLevel: "public" },
	tiktok: { privacyLevel: "PUBLIC_TO_EVERYONE", enableComment: true },
	linkedin: { postAsPdf: false },
	pinterest: { title: "", link: "" },
	google_business: { gmbEventType: "STANDARD", actionType: "none" },
};

/** An account as it is put on a pipeline: posts are written for it, and none go out until someone switches posting on. */
export const accountCard = (id: string, account: { id: string; name: string; platform: string }) => ({
	id,
	scope: "account" as const,
	accountId: account.id,
	accountName: account.name,
	platform: account.platform,
	settings: { ...(PLATFORM_DEFAULT_SETTINGS[account.platform] ?? {}) },
	textRules: [],
	post: false,
	generate: true,
});
