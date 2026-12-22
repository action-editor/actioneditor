/**
 * The cases behind test/posting-highlevel-payload-golden.test.ts: every branch
 * of the copy fallbacks in what is posted, on each platform. The expected
 * payloads (highlevel-payload-golden.json) were recorded from
 * buildGhlPayloadForAccount before it was split into core's resolvePost and
 * HighLevel's mapping.
 */
import type { PipelineQueueItem } from "../../lib/pipeline/ghl-sync";
import type { RequiredTextRule } from "../../lib/posting/required-text-rules";

export interface PayloadCase {
	name: string;
	item: PipelineQueueItem;
	ghlAccountId: string;
	platform: string;
	platformSettings: Record<string, Record<string, unknown>>;
	accountOverride?: { content?: string; hashtags?: string; settings?: Record<string, unknown> };
	localAccountId?: string;
	rules?: RequiredTextRule[];
}

const FUTURE = "2099-01-01T12:00:00.000Z";
const PAST = "2020-01-01T12:00:00.000Z";
const PLATFORMS = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "pinterest", "google_business", "threads", "x"];

const LONG_TITLE =
	"This is a very long generated title that keeps going well past one hundred characters. It has a second sentence that will be cut, and a third.";

function item(social_meta: Record<string, unknown>, extra: Partial<PipelineQueueItem> = {}): PipelineQueueItem {
	return {
		id: "q1",
		user_id: "u1",
		status: "scheduled",
		source_video_url: "https://cdn.example.com/source/video.mov?x=1",
		trimmed_video_url: "https://cdn.example.com/out/clip.mp4",
		clip_title: "Clip title",
		selected_account_ids: ["local1"],
		scheduled_for: FUTURE,
		social_meta,
		...extra,
	};
}

const PLATFORM_META = (platform: string) => ({
	platforms: [
		{
			platform: "facebook",
			title: "First platform title",
			description: "First platform description.",
			tags: ["first", "massive industry"],
		},
		{
			platform,
			title: `${platform} title`,
			youtube_title: LONG_TITLE,
			pinterest_title: "A pin title",
			description: `A ${platform} description.\nSecond line.`,
			tags: ["alpha", "#beta", "alpha"],
		},
	],
});

const SETTINGS: Record<string, Record<string, unknown>> = {
	facebook: { type: "reel" },
	instagram: { type: "story", showOnFeed: false, publishViaPushNotification: true, publisherNote: "note" },
	youtube: { type: "short", privacyLevel: "unlisted", title: "" },
	tiktok: {
		privacyLevel: "SELF_ONLY",
		enableComment: false,
		enableDuet: true,
		enableStitch: false,
		videoDisclosure: true,
		promoteYourBrand: true,
	},
	linkedin: { postAsPdf: true, pdfTitle: "Deck" },
	pinterest: { link: "https://example.com/p", boardId: "board1", title: "Configured pin title" },
	google_business: {
		topicType: "OFFER",
		title: "Offer",
		offerTitle: "Half off",
		startDate: "2099-01-01",
		endDate: "2099-01-02",
		actionType: "LEARN_MORE",
		url: "https://example.com",
		couponCode: "HALF",
		redeemOnlineUrl: "https://example.com/r",
		termsConditions: "Terms",
	},
};

const RULES = (platform: string): RequiredTextRule[] => [
	{ id: "r1", scopeMode: "platform", platform, field: "description", position: "append", text: "Paid partnership." },
	{ id: "r2", scopeMode: "platform", platform, field: "tags", position: "append", text: "#Partner #ad" },
	{ id: "r3", scopeMode: "platform", platform, field: "title", position: "prepend", text: "[AD]" },
	{ id: "r4", scopeMode: "account", platform, accountId: "local1", field: "description", position: "prepend", text: "For this account." },
];

export function payloadCases(): PayloadCase[] {
	const cases: PayloadCase[] = [];
	for (const platform of PLATFORMS) {
		const base = { ghlAccountId: `ghl_${platform}`, platform, localAccountId: "local1" };
		cases.push({ ...base, name: `${platform}: platform copy, no settings`, item: item(PLATFORM_META(platform)), platformSettings: {} });
		cases.push({ ...base, name: `${platform}: platform copy with settings`, item: item(PLATFORM_META(platform)), platformSettings: SETTINGS });
		cases.push({
			...base,
			name: `${platform}: platform copy with required text`,
			item: item(PLATFORM_META(platform)),
			platformSettings: SETTINGS,
			rules: RULES(platform),
		});
		cases.push({
			...base,
			name: `${platform}: per-account override`,
			item: item(PLATFORM_META(platform)),
			platformSettings: SETTINGS,
			accountOverride: { content: "Reviewer wrote this.", hashtags: "#one two, three", settings: { type: "post", privacyLevel: "private", title: "Override title" } },
		});
		cases.push({
			...base,
			name: `${platform}: per-account override with required text`,
			item: item(PLATFORM_META(platform)),
			platformSettings: {},
			accountOverride: { content: "Reviewer wrote this." },
			rules: RULES(platform),
		});
		cases.push({
			...base,
			name: `${platform}: account variant`,
			item: item({
				...PLATFORM_META(platform),
				account_variants: {
					local1: { description: "Variant for the account.", tags: ["variant"], title: "Variant title", youtube_title: "Variant YT", pinterest_title: "Variant pin" },
				},
			}),
			platformSettings: {},
			rules: RULES(platform),
		});
		cases.push({
			...base,
			name: `${platform}: versions only`,
			item: item({ platforms: [{ platform, versions: [{ title: "V title", description: "Version description.", tags: ["v1"] }] }] }),
			platformSettings: {},
		});
		cases.push({
			...base,
			name: `${platform}: falls back to the first platform`,
			item: item({ platforms: [{ platform: "other", versions: [{ description: "Other version.", tags: ["o"] }] }] }),
			platformSettings: {},
		});
		cases.push({
			...base,
			name: `${platform}: no copy at all, no clip title, post now`,
			item: item({}, { clip_title: undefined, scheduled_for: undefined, trimmed_video_url: undefined }),
			platformSettings: {},
		});
		cases.push({
			...base,
			name: `${platform}: time already passed`,
			item: item(PLATFORM_META(platform), { scheduled_for: PAST, source_video_url: "https://cdn.example.com/a.png", trimmed_video_url: undefined }),
			platformSettings: {},
		});
	}
	return cases;
}
