/**
 * A campaign that pays people for posting clips of its videos, or new ones about it, as its public page told of it on a
 * day. Browser-safe: the shape. Kept and matched in campaigns.ts.
 */
export const PAY_MODELS = ["views", "post", "pool"] as const;
/** For 1,000 views, for one post that is accepted, or a prize shared by those who did best. */
export type PayModel = (typeof PAY_MODELS)[number];

export interface ClipCampaign {
	id: string;
	url: string;
	title: string;
	brand: string;
	about: string;
	/** Empty for one without a picture. */
	imageUrl: string;
	/** Clips cut from its own videos, new ones made for it, or both, as its page labels it; empty where that does not say. */
	takes: Array<"clips" | "new">;
	/** Platform ids it takes posts from. */
	platforms: string[];
	payModel: PayModel;
	/** Null where its page names no amount. */
	payMin: number | null;
	payMax: number | null;
	budgetLeft: number | null;
	currency: string;
	/** Somebody has to be accepted before they can post for it. */
	apply: boolean;
	/** YYYY-MM-DD; empty for one without an end. */
	endsOn: string;
	readAt: string;
}

/** One as a file holds it to be loaded, and the table keeps it (supabase: clip_campaigns). */
export interface CampaignRow {
	url: string;
	title: string;
	brand: string;
	about: string;
	image_url: string;
	kinds: string[];
	platforms: string[];
	topics: string[];
	pay_model: PayModel;
	pay_min: number | null;
	pay_max: number | null;
	budget: number | null;
	budget_left: number | null;
	currency: string;
	apply: boolean;
	open: boolean;
	ends_on: string | null;
	read_at: string;
}

/** What may be posted for it, from the kinds its page names. */
export const takesOf = (kinds: readonly string[]): ClipCampaign["takes"] => [...new Set(kinds.map((kind) => (kind === "clipping" || kind === "reposting" ? "clips" : "new")))];
/** Whether whoever posts for it has to film themselves: that is not a way to use this app. */
export const needsFace = (kinds: readonly string[]): boolean => kinds.length > 0 && kinds.every((kind) => kind === "ugc-with-face");
/** Whether clips of somebody else's videos can be posted for one of these, as far as is known. */
export const takesClips = (campaigns: ReadonlyArray<Pick<ClipCampaign, "takes">>): boolean => campaigns.some((c) => c.takes.length === 0 || c.takes.includes("clips"));

/** Where its page is, for a reader to see where a link leads. */
export const campaignSite = (c: Pick<ClipCampaign, "url">): string => new URL(c.url).hostname.replace(/^www\./, "");
