/**
 * Instagram trial reels: a reel shown to people who do not follow the account
 * first. Two settings of an Instagram post say it, on a pipeline's Publish
 * cards and on a clip alike:
 *
 * - `trialReel` (true/false);
 * - `trialReelShare`: "auto", Instagram shares it with the followers if it does
 *   well; "manual", the person does so in the Instagram app. Unsaid is "auto".
 *
 * Only a reel can be one. The switch is always shown. A service that can post
 * them says so on its Instagram entry (`PlatformSupport.trialReels`, ./types.ts);
 * through any other the reel goes out as an ordinary one. Whether Instagram allows
 * the account (public, enough followers, may be recommended) nobody can ask
 * beforehand: it refuses the post, which is not sent again as an ordinary reel.
 *
 * Pure and browser-safe.
 */

import { normalizePlatform, type Publisher, type ResolvedPost } from "./types";

type Settings = Record<string, unknown>;

export const TRIAL_REEL_SHARES = ["auto", "manual"] as const;
export type TrialReelShare = (typeof TRIAL_REEL_SHARES)[number];

/** How a post's trial reel reaches the followers, or null when these settings do not make one. */
export function trialReelShare(settings: Settings): TrialReelShare | null {
	if (settings.type !== "reel" || settings.trialReel !== true) return null;
	return settings.trialReelShare === "manual" ? "manual" : "auto";
}

/** An Instagram post's settings with the trial reel said in full, or not at all. A trial is not on the profile, so `showOnFeed` has no say. */
export function settleTrialReel(settings: Settings): Settings {
	const share = trialReelShare(settings);
	const { trialReel: _trial, trialReelShare: _share, ...rest } = settings;
	if (!share) return rest;
	delete rest.showOnFeed;
	return { ...rest, trialReel: true, trialReelShare: share };
}

/** Why these settings do not say what a trial reel needs, or null. Guessing would show the followers a post meant to be tried first. */
export function trialReelProblem(platform: string | null | undefined, settings: Settings): string | null {
	const { trialReel, trialReelShare: share, type } = settings;
	if (trialReel === undefined && share === undefined) return null;
	if (normalizePlatform(platform) !== "instagram") return "trialReel is an Instagram setting.";
	if (trialReel !== undefined && typeof trialReel !== "boolean") return "trialReel is true or false.";
	if (share !== undefined && !(TRIAL_REEL_SHARES as readonly unknown[]).includes(share)) return 'trialReelShare is "auto" or "manual".';
	if (trialReel === true && type && type !== "reel") return `Only a reel can be a trial reel: type is "reel", not "${String(type)}".`;
	return null;
}

/** Asking for a trial reel asks for a reel. */
export function withTrialReelType<T extends Settings>(settings: T): T {
	return settings.trialReel === true && !settings.type ? { ...settings, type: "reel" } : settings;
}

/** Whether a publisher can post a trial reel to a platform. */
export function publisherTrialReels(publisher: Pick<Publisher, "platforms"> | null | undefined, platform: string | null | undefined): boolean {
	const name = normalizePlatform(platform);
	return publisher?.platforms.some((p) => p.platform === name && p.trialReels === true) ?? false;
}

/** The post as this publisher can send it: one that cannot post trial reels posts it as an ordinary reel. */
export function withSupportedTrialReel<T extends Pick<ResolvedPost, "platform" | "options">>(publisher: Pick<Publisher, "platforms">, post: T): T {
	if (normalizePlatform(post.platform) !== "instagram" || !trialReelShare(post.options) || publisherTrialReels(publisher, post.platform)) return post;
	const { trialReel: _trial, trialReelShare: _share, ...options } = post.options;
	return { ...post, options };
}
