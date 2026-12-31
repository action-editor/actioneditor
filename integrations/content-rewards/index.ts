/**
 * Content Rewards (https://contentrewards.com) lists campaigns that pay people for posting clips of somebody
 * else's content. Each has a public page: this reads one, fetched already, into the row that is kept of it
 * (lib/business/clip-campaign.ts). Pure. A page's words are its owner's: only their shape is trusted here, and
 * nothing is read of the people who post for it. See README.md.
 */
import type { CampaignRow, PayModel } from "@/lib/business/clip-campaign";
import { PROFILE_PLATFORMS } from "@/lib/social/typed-accounts";
import { cutText } from "@/lib/util/cut-text";

const SITE = "https://contentrewards.com";
/** The list of every campaign that has a public page. */
export const CAMPAIGN_LIST = `${SITE}/sitemap-campaigns.xml`;

/** The pages a list names, each once. */
export const campaignPages = (list: string): string[] => [...new Set([...list.matchAll(/<loc>\s*(https:\/\/contentrewards\.com\/c\/campaigns\/[0-9a-f-]{36})\s*<\/loc>/g)].map((m) => m[1]))];

/** What the page's own script is given: its data, in pieces that are strings of JavaScript. */
function dataIn(html: string): string {
	return [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)]
		.map((m) => {
			try {
				return JSON.parse(m[1]) as string;
			} catch {
				return "";
			}
		})
		.join("");
}

/** The object of JSON that starts at `from`. */
function objectAt(data: string, from: number): Record<string, unknown> | null {
	let depth = 0;
	let quoted = false;
	for (let i = from; i < data.length; i++) {
		const c = data[i];
		if (quoted) {
			if (c === "\\") i++;
			else if (c === '"') quoted = false;
		} else if (c === '"') quoted = true;
		else if (c === "{") depth++;
		else if (c === "}" && --depth === 0) {
			try {
				return JSON.parse(data.slice(from, i + 1)) as Record<string, unknown>;
			} catch {
				return null;
			}
		}
	}
	return null;
}

/** A text that starts with "$" is written with two. A long one is kept apart from the rest of the data, under a short name: "$ad" is what follows "ad:T<its bytes, in hex>,". */
function wholeText(data: string, value: unknown): string {
	if (typeof value !== "string") return "";
	if (value.startsWith("$$")) return value.slice(1);
	const name = value.match(/^\$([0-9a-f]{1,4})$/)?.[1];
	if (!name) return value;
	const at = data.match(new RegExp(`(?:^|\\n|(?<=[\\]}"]))${name}:T([0-9a-f]+),`));
	if (at?.index === undefined) return "";
	const bytes = new TextEncoder().encode(data.slice(at.index + at[0].length)).slice(0, Number.parseInt(at[1], 16));
	return new TextDecoder().decode(bytes).replace(/\uFFFD$/, "");
}

const PAY: Record<string, PayModel> = { cpm: "views", perPost: "post", pool: "pool" };
const clean = (value: unknown, max: number): string => (typeof value === "string" ? cutText(value.replace(/\s+/g, " ").trim(), max).trim() : "");
const dollars = (cents: unknown): number | null => (typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) / 100 : null);
/** An amount a page names; one of nothing is none. */
const paid = (cents: unknown): number | null => dollars(cents) || null;
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : []);

const PICTURES = "https://crusercontent.com/";
/** The campaign's picture as its own site shows it on a card: light, and in whatever format the browser takes. */
function picture(url: unknown): string {
	if (typeof url !== "string" || !/^https:\/\/(crusercontent\.com|cdn\.contentrewards\.com)\/[\w./-]+$/.test(url)) return "";
	return url.startsWith(PICTURES) ? `${PICTURES}cdn-cgi/image/width=640,quality=75,format=auto,onerror=redirect/${url.slice(PICTURES.length)}` : url;
}

/** What the page of a campaign says; null for a page that tells of none. */
export function readCampaignPage(html: string, url: string, readAt: string): CampaignRow | null {
	const id = url.slice(url.lastIndexOf("/") + 1);
	const data = dataIn(html);
	for (const start of data.matchAll(/\{"data":(?=\{)/g)) {
		const c = objectAt(data, start.index + start[0].length);
		const title = clean(wholeText(data, c?.name), 200);
		if (!c || c.id !== id || !title) continue;
		const metrics = (c.metrics ?? {}) as { budgetSpentCents?: unknown };
		const [budget, spent] = [dollars(c.budgetCents), dollars(metrics.budgetSpentCents)];
		const pay_model = PAY[String(c.payoutType)] ?? "views";
		const [least, most] = pay_model === "views" ? [paid(c.cpmMinRateCents), paid(c.cpmMaxRateCents)] : pay_model === "pool" ? [budget, budget] : [paid(c.primaryPayoutCents), paid(c.primaryPayoutCents)];
		return {
			url,
			title,
			brand: clean(wholeText(data, c.organizationName), 100),
			about: clean(wholeText(data, c.description), 1200),
			image_url: picture(c.bannerUrl),
			kinds: strings(c.contentTypes).slice(0, 10),
			platforms: strings(c.platforms).filter((p) => PROFILE_PLATFORMS.some((known) => known.id === p)),
			topics: (Array.isArray(c.categories) ? c.categories : []).map((topic: { name?: unknown } | null) => clean(topic?.name, 60)).filter(Boolean).slice(0, 10),
			pay_model,
			pay_min: least,
			pay_max: most ?? least,
			budget,
			budget_left: budget === null ? null : Math.max(0, Math.round((budget - (spent ?? 0)) * 100) / 100),
			currency: "USD",
			apply: c.requiresApplication === true,
			open: c.status === "active" && c.submissionsOnHold !== true && c.private !== true,
			ends_on: typeof c.endDate === "string" && /^\d{4}-\d\d-\d\d/.test(c.endDate) ? c.endDate.slice(0, 10) : null,
			read_at: readAt,
		};
	}
	return null;
}
