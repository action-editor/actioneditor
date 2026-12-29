/**
 * A made-up plan, shown only to the site's owner: at its sample address, and in the editor of the layout every
 * client's plan has. In English, like /admin.
 */
import type { RankedPost } from "./plan";
import type { SharedPlan } from "./client-plan";

const post = (account: string, text: string, views: number, times: number): RankedPost => ({ accountId: account, account, platform: "instagram", url: "", text, postedAt: null, views, likes: Math.round(views / 40), comments: Math.round(views / 900), shares: null, times, sourceUrl: "" });

export const SAMPLE_PLAN: SharedPlan = {
	shared: true,
	name: "Sample Bakery",
	website: "https://bakery.example",
	accounts: [{ platform: "instagram", handle: "samplebakery", profileUrl: "https://www.instagram.com/samplebakery" }],
	madeAt: "2026-01-05T12:00:00Z",
	report: {
		summary: "This is a made-up example. Show one thing being made in each video, start with the finished result, and say which days it is on sale.",
		audience: "people who live nearby",
		reviews: [{ url: "https://bakery.example", read: true, there: "A menu and opening hours.", works: "The menu shows prices.", fix: "Add a button to order ahead." }],
		ideas: [
			{ opening: "This takes us two days to make", style: "Show the steps with the finished loaf first.", format: "before-after", platform: "instagram", why: "Videos of how something is made hold attention.", sourceUrl: "" },
			{ opening: "Three things we never do to bread", style: "Talk to camera at the oven.", format: "talking-head-captions", platform: "tiktok", why: "It shows how you work.", sourceUrl: "" },
		],
		rules: [{ rule: "Say when a post is paid for.", sourceUrl: "" }],
		ownPosts: [post("samplebakery", "Our first tray of the day", 4200, 3.5)],
		marketPosts: [post("anotherbakery", "How we fold 400 croissants", 91_000, 8.2)],
		watch: [{ platform: "instagram", name: "Another Bakery", profileUrl: "https://www.instagram.com/anotherbakery", style: "Close shots of the work, no talking.", lastPostOn: "2026-01-02", why: "Its openings show the result before the steps." }],
	},
	packages: [],
};
