/**
 * A made-up plan, shown only to the site's owner: at its sample address, and in the editor of the layout every
 * client's plan has. In English, like /admin.
 */
import type { PlanOnPage } from "@/lib/pages/types";
import type { PlanResearch } from "./client-plan";
import type { RankedPost } from "./plan";
import { addDays, type PlanWeek } from "./plan-week";

const post = (account: string, text: string, views: number, times: number, more: Pick<RankedPost, "kind" | "built"> = {}): RankedPost => ({ accountId: account, account, platform: "instagram", url: "", text, postedAt: null, views, likes: Math.round(views / 40), comments: Math.round(views / 900), shares: null, times, sourceUrl: "", ...more });

export const SAMPLE_PLAN: PlanResearch = {
	name: "Sample Bakery",
	website: "https://bakery.example",
	accounts: [
		{ platform: "instagram", handle: "samplebakery", profileUrl: "https://www.instagram.com/samplebakery" },
		{ platform: "youtube", handle: "samplebakery", profileUrl: "https://www.youtube.com/@samplebakery" },
	],
	madeAt: "2026-01-05T12:00:00Z",
	campaigns: [
		{
			id: "1",
			url: "https://campaigns.example/bakers-at-work",
			title: "Bakers at work",
			brand: "Sample Flour",
			about: "Clips of a series about small bakeries.",
			imageUrl: "/landing/short-form-600.webp",
			takes: ["clips"],
			platforms: ["instagram", "tiktok"],
			payModel: "views",
			payMin: 1.5,
			payMax: null,
			budgetLeft: 4200,
			currency: "USD",
			apply: false,
			endsOn: "2026-02-28",
			readAt: "2026-01-05T12:00:00Z",
			why: "People who like bread like seeing how other bakers work.",
		},
	],
	report: {
		summary: "This is a made-up example. Show one thing being made in each video, start with the finished result, and say which days it is on sale.",
		audience: "people who live nearby",
		reviews: [
			{ url: "https://bakery.example", read: true, there: "A menu and opening hours.", works: "The menu shows prices.", fix: "Add a button to order ahead." },
			{ url: "https://www.youtube.com/@samplebakery", read: true, there: "Two talks about sourdough.", works: "", fix: "Link the menu under each video.", state: "quiet", lastPostOn: "2025-06-14" },
		],
		pace: { posts: 3, accounts: 1 },
		ways: [
			{ way: "create", why: "You post about three times a week and film little, so new videos add the most." },
			{ way: "own", why: "Two long talks about sourdough are online already." },
			{ way: "campaigns", why: "One campaign fits people who love bread." },
		],
		recordings: [
			{ title: "Sourdough from the first day to the oven", url: "https://www.youtube.com/@samplebakery", minutes: 48, publishedOn: "2025-06-14", show: "", about: "Why the dough rests twice, and how to tell when it is ready." },
			{ title: "Talking bread with a third-generation baker", url: "https://podcast.example/bread", minutes: 62, publishedOn: "2025-04-02", show: "The Sample Food Show", about: "How the bakery began, and what a loaf costs to make." },
		],
		ideas: [
			{ opening: "This takes us two days to make", style: "Show the steps with the finished loaf first.", format: "before-after", platform: "instagram", why: "Videos of how something is made hold attention.", sourceUrl: "" },
			{ opening: "Three things we never do to bread", style: "Talk to camera at the oven.", format: "talking-head-captions", platform: "tiktok", why: "It shows how you work.", sourceUrl: "" },
		],
		rules: [{ rule: "Say when a post is paid for.", sourceUrl: "" }],
		todo: ["Film ten seconds of the oven each morning.", "Say what a birthday cake costs: no page gives a price."],
		kinds: [
			{ name: "How it is made", own: { posts: 9, times: 2.1 }, market: { posts: 24, times: 1.6 }, next: "more" },
			{ name: "Price of the week", own: { posts: 7, times: 0.6 }, market: null, next: "less" },
			{ name: "A customer's story", own: null, market: { posts: 11, times: 1.9 }, next: "try" },
		],
		ownPosts: [post("samplebakery", "Our first tray of the day", 4200, 3.5, { kind: "How it is made" })],
		marketPosts: [post("anotherbakery", "How we fold 400 croissants", 91_000, 8.2, { kind: "How it is made", built: { opening: "The finished tray, with the number on it.", story: "The dough, the folding and the oven, one shot each.", ask: "Which one would you eat first?" } })],
		watch: [{ platform: "instagram", name: "Another Bakery", profileUrl: "https://www.instagram.com/anotherbakery", style: "Close shots of the work, no talking.", lastPostOn: "2026-01-02", usualViews: 11_000, why: "Its openings show the result before the steps." }],
		communities: [
			{ name: "Sourdough at Home", url: "https://forum.example/sourdough", about: "People who bake at home and show each other their loaves.", how: "Answer a question about a dough that does not rise, and say that you bake for a living." },
			{ name: "Saturday Market", url: "https://market.example", about: "Neighbors and food makers who meet every Saturday.", how: "Ask the organizers whether you can show how a loaf is shaped." },
		],
		order: { amount: 18, currency: "USD", url: "https://bakery.example" },
	},
};

/** One network's weeks up to the one of January 5, 2026, by the views of each; the last came first. */
const weeks = (platform: string, account: string, views: number[], best: string): PlanWeek[] =>
	views.map((n, i) => {
		const week = addDays("2026-01-05", -7 * i);
		return { platform, week, readAt: `${week}T12:00:00Z`, accounts: [account], posts: 3 + (i % 3), views: n, likes: Math.round(n / 40), comments: Math.round(n / 900), shares: null, best: i ? null : { ...post(account, best, Math.round(n / 2), 2.4), platform } };
	});

const nothing = async () => undefined;

/** What the sample's pipeline has. Its buttons do nothing. */
export const SAMPLE_ON_PAGE: PlanOnPage = {
	name: "",
	goals: [],
	pipeline: {
		items: [
			{ key: "video:1", kind: "image", title: "Our first tray of the day", text: "Out of the oven at 6. Come before 9.\n\n#bakery", src: "/landing/short-form-600.webp", poster: null, seconds: null, source: "", posts: [{ platform: "instagram", account: "samplebakery", text: "" }], at: null, answer: null, comments: [{ id: "1", by: "Sam", text: "Can the price be in the first line?", at: "2026-01-06T15:00:00Z" }] },
			{ key: "clip:1", kind: "clip", title: "Why we rest the dough twice", text: "Most people ask why this one costs more. It rests for two nights.", src: null, poster: null, seconds: 34, source: "Interview in the kitchen", posts: [], at: null, answer: { status: "approved", by: "Sam", at: "2026-01-06T15:00:00Z" }, comments: [] },
		],
		dates: [
			{ id: "1", title: "Three things we never do to bread", at: "2026-01-08T14:00:00Z", posted: false, places: [{ platform: "instagram", account: "samplebakery", url: "" }] },
			{ id: "2", title: "How we shape a baguette", at: "2026-01-05T14:00:00Z", posted: true, places: [{ platform: "instagram", account: "samplebakery", url: "" }] },
		],
		accounts: [{ platform: "instagram", name: "samplebakery", avatarUrl: "", profileUrl: "https://www.instagram.com/samplebakery" }],
		sources: [{ name: "Interview in the kitchen", seconds: 1840 }],
		logo: "",
	},
	links: [],
	weeks: [...weeks("instagram", "samplebakery", [9400, 6900, 7300, 5100, 4800], "Our first tray of the day"), ...weeks("tiktok", "samplebakery", [15_200, 17_800, 9900, 11_300, 6100], "How we shape a baguette")].sort((a, b) => b.week.localeCompare(a.week)),
	edit: false,
	waits: true,
	comments: true,
	adding: true,
	signedIn: true,
	approve: true,
	approvers: "link",
	signInHref: "",
	say: nothing,
	addLink: nothing,
	removeLink: nothing,
	moveUp: nothing,
};
