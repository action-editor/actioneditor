/**
 * What to say on one account: the vendor-neutral half of what used to be
 * buildGhlPayloadForAccount.
 *
 * An item with `social_meta.copy` resolves through lib/posting/copy.ts:
 * the account's text if it has its own, else its platform's, else General.
 * Items written before that keep the order below.
 *
 * Old priority for the text: the reviewer's per-account override, then the
 * AI-aware account variant, then the copy written for the account's platform,
 * then the first platform's, then the clip title. Required text is put back
 * exactly once whatever was saved. The title is never empty.
 *
 * Settings (privacy, post type…) have one order whenever the item was written:
 * lib/posting/copy.ts `resolveSettings`, then `settingsToPost`.
 *
 * Pure. test/posting-highlevel-payload-golden.test.ts pins what it produces.
 */

import { applyRulesToPost, hashtagStringToList, type RequiredTextRule } from "@/lib/posting/required-text-rules";
import { contentTitle, toHashtag, truncateAtWord } from "@/lib/social/copy-text";
import { hashtagsIn } from "@/lib/text/words";
import { copyIsCurrent, readCopy, resolveCopy, resolveSettings, settingsToPost } from "./copy";
import { accountPublishSettings, type PublishSettings } from "./pipeline-settings";
import { postKindOf, postMediaUrl } from "./post-kind";
import { normalizePlatform, type PostMedia, type ResolvedPost } from "./types";

/** The fields of a pipeline_queue row a post is resolved from. */
export interface PostSourceItem {
	/** The media address; "" for a text-only post. */
	source_video_url: string;
	trimmed_video_url?: string;
	clip_title?: string;
	social_meta?: Record<string, unknown>;
}

export interface AccountOverride {
	content?: string;
	hashtags?: string;
	settings?: Record<string, unknown>;
}

export interface ResolvePostOptions {
	/**
	 * The pipeline's required-text rules (lib/clip/copy-context.ts
	 * pipelineRulesFromSettings). Applied to the final caption, tag line and title
	 * so each rule appears exactly once in what is posted, whatever the
	 * reviewer saved.
	 */
	requiredTextRules?: readonly RequiredTextRule[];
	/** The Publish settings of the item's pipeline (./pipeline-settings.ts loadPublishSettings). */
	publishSettings?: PublishSettings | null;
	/** Called with the rule texts that had to be put back. */
	onReadded?: (texts: string[]) => void;
}

/** A MIME type from an address's extension. Our exports are mp4, so that is the default. */
export function detectMediaMimeType(url: string): string {
	const extMatch = url.match(/\.(\w+)(?:[?#]|$)/);
	const ext = extMatch?.[1]?.toLowerCase();
	switch (ext) {
		case "mp4": return "video/mp4";
		case "mov": return "video/mov";
		case "webm": return "video/webm";
		case "jpg": case "jpeg": return "image/jpeg";
		case "png": return "image/png";
		case "gif": return "image/gif";
		default: return "video/mp4";
	}
}

/** The first non-empty line of the caption, capped: a title for platforms that need one. */
function firstLineTitle(text: string, max = 100): string {
	const line = (text || "")
		.split("\n")
		.map((s) => s.trim())
		.find(Boolean) || "";
	return line.length > max ? truncateAtWord(line, max, { ellipsis: true }) || `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** "#tag" for each tag: one token per hashtag, so "massive industry" is not posted as "#massive industry". */
function hashtagTokens(tags: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of tags) {
		const tag = toHashtag(raw);
		if (!tag || seen.has(tag.toLowerCase())) continue;
		seen.add(tag.toLowerCase());
		out.push(`#${tag}`);
	}
	return out;
}

type PlatformCopy = {
	platform: string;
	title?: string;
	youtube_title?: string;
	pinterest_title?: string;
	description?: string;
	tags?: string[];
	versions?: Array<{ title?: string; description?: string; tags?: string[]; call_to_action?: string }>;
};

type AccountVariant = { description?: string; tags?: string[]; title?: string; youtube_title?: string; pinterest_title?: string };

export function resolvePost(
	item: PostSourceItem,
	platform: string,
	platformSettings: Record<string, Record<string, unknown>>,
	/** The reviewer's override for this account (social_meta.per_account[connection id]). */
	accountOverride?: AccountOverride,
	/** The connection id, to find an AI-aware per-account variant and account-scoped rules. */
	localAccountId?: string,
	opts?: ResolvePostOptions,
): ResolvedPost {
	const meta = (item.social_meta || {}) as Record<string, unknown>;
	const platforms = (meta.platforms || []) as PlatformCopy[];

	const kind = postKindOf(item);
	const mediaUrl = postMediaUrl(item);
	/** Stands in for copy nobody wrote. Never the name the app gave the video ("row 3 · 9:16"). */
	const videoTitle = contentTitle(item.clip_title);
	const matchedPlatformMeta = platforms.find((p) => p.platform === platform) ?? platforms[0];
	const accountVariant = localAccountId
		? (meta.account_variants as Record<string, AccountVariant> | undefined)?.[localAccountId]
		: undefined;

	let summary: string;
	let hashtags: string[];

	const copy = readCopy(meta);
	const layered = copyIsCurrent(meta) ? resolveCopy(copy, platform, localAccountId) : null;

	const platformLayer = copy.platforms?.[normalizePlatform(platform)];
	const accountSettings = localAccountId ? copy.accounts?.[localAccountId]?.settings : undefined;
	const accountPlatformSettings = resolveSettings(
		platform,
		{ ...platformLayer, settings: { ...platformSettings[platform], ...platformLayer?.settings } },
		layered ? accountSettings : (accountOverride?.settings ?? accountSettings),
		accountPublishSettings(opts?.publishSettings, platform, localAccountId),
	);

	if (layered) {
		summary = layered.caption || videoTitle;
		hashtags = hashtagTokens(layered.hashtags);
		// The title is text: the layers say it. A settings title AI copy wrote
		// before (platform_settings.youtube.title) must not override a reviewer's.
		if (layered.title) accountPlatformSettings.title = layered.title;
		else delete accountPlatformSettings.title;
	} else if (accountOverride?.content) {
		summary = accountOverride.content;
		// A reviewer's "#a #b" (or "a, b") string: one hashtag per token.
		hashtags = accountOverride.hashtags ? hashtagTokens(hashtagStringToList(accountOverride.hashtags)) : [];
	} else if (accountVariant && (accountVariant.description || accountVariant.tags?.length)) {
		// Already has this account's required text merged.
		summary = accountVariant.description || videoTitle;
		hashtags = hashtagTokens(accountVariant.tags || []);
	} else {
		const platformMeta = platforms.find((p) => p.platform === platform);
		const fallbackPlatform = platforms[0];
		const fallbackVersion = fallbackPlatform?.versions?.[0];

		if (platformMeta) {
			summary = platformMeta.description || platformMeta.versions?.[0]?.description || videoTitle;
			hashtags = hashtagTokens(platformMeta.tags || platformMeta.versions?.[0]?.tags || []);
		} else {
			summary = fallbackPlatform?.description || fallbackVersion?.description || videoTitle;
			hashtags = hashtagTokens(fallbackPlatform?.tags || fallbackVersion?.tags || []);
		}
	}

	const generatedTitle = layered
		? layered.title
		: (platform === "youtube" && (accountVariant?.youtube_title || matchedPlatformMeta?.youtube_title)) ||
		(platform === "pinterest" && (accountVariant?.pinterest_title || matchedPlatformMeta?.pinterest_title)) ||
		accountVariant?.title ||
		matchedPlatformMeta?.title ||
		"";

	// Required text, exactly once in what is posted (caption + tag line + title).
	// Generation and saves already applied it; this is the final guarantee.
	let postTitleOverride: string | null = null;
	if (opts?.requiredTextRules?.length) {
		const configuredTitle = ((accountPlatformSettings.title as string) || "").trim();
		const candidateTitle = configuredTitle || generatedTitle;
		const applied = applyRulesToPost({
			caption: summary,
			hashtags: hashtags.map((t) => t.replace(/^#/, "")),
			title: candidateTitle,
			platform,
			accountId: localAccountId,
			rules: opts.requiredTextRules,
		});
		summary = applied.caption;
		hashtags = hashtagTokens(applied.hashtags);
		if (candidateTitle && applied.title !== candidateTitle) postTitleOverride = applied.title;
		if (applied.readded.length) opts.onReadded?.(applied.readded);
	}

	const text = summary;
	// The hashtag line goes on the end of the body, without the ones the caption already has.
	const inCaption = new Set(hashtagsIn(summary).map((t) => `#${t.toLowerCase()}`));
	const hashtagLine = hashtags.filter((t) => !inCaption.has(t.toLowerCase())).join(" ");
	if (hashtagLine) summary = `${summary}\n\n${hashtagLine}`.trim();

	// A title for platforms that use one. Guaranteed non-empty.
	const title =
		postTitleOverride ||
		((accountPlatformSettings.title as string) || "").trim() ||
		generatedTitle ||
		videoTitle ||
		firstLineTitle(summary) ||
		"New post";

	const media: PostMedia[] = [];
	if (mediaUrl) {
		const detected = detectMediaMimeType(mediaUrl);
		// A New post image whose address has no extension: the kind says what it is.
		const mime = kind === "image" && !detected.startsWith("image/") ? "image/jpeg" : detected;
		media.push({ url: mediaUrl, mime, kind: mime.startsWith("image/") ? "image" : "video" });
	}

	return { platform, caption: summary, text, hashtags, title, media, options: settingsToPost(platform, accountPlatformSettings, kind) };
}
