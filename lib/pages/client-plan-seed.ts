/**
 * How a pipeline's plan looks until the site's owner saves their own page for it in /admin → Pages
 * (site-paths.ts PLAN_LAYOUT_PATHS): headings and the plan, with no offer of anyone's in it. A site's own words,
 * packages and prices are in its database, so a copy of this code does not carry them.
 */
import { publicSite } from "@/lib/site/public-site";
import { blockType } from "./blocks";
import type { PlanStage } from "./plan-stage";
import { PLAN_COMMENTS } from "./sections";
import type { PageBlock, PageProps } from "./types";

type Words = (key: string, values?: Record<string, string>) => string;

const block = (id: string, type: string, props: PageProps): PageBlock => ({ id, type, props: { ...blockType(type)?.empty(), ...props } });

/** What a page about a pipeline shows of it, where its layout says nothing of that (plan-items.ts withPipelineBlocks). Without words, only which blocks. */
export const usualPipelineBlocks = (t: Words = () => ""): PageBlock[] => [
	block("clips", "plan-videos", { title: t("clips"), sub: t("clipsAbout") }),
	block("calendar", "plan-calendar", { title: t("calendar") }),
];

/**
 * `t`: the messages at clientPlans.page. For somebody new, in the order of a story: how they do today, what more
 * posts could bring in, the ways to make them and what to post, what is sold, and what it all rests on. For
 * somebody the site works with, what waits for them comes first, then their numbers and what is next.
 * `comments`: whether a visitor may comment on it.
 */
export function clientPlanSeed(t: Words, { stage = "new", comments = true }: { stage?: PlanStage; comments?: boolean } = {}): PageBlock[] {
	const part = (name: string, title: string, sub = "", max = 10) => block(name, "client-plan", { part: name, title, sub, max });
	const { name: site, supportEmail: email } = publicSite();
	// How a reader can tell of a mistake: only what is open to them.
	const how = comments && email ? "both" : comments ? "comment" : email && "email";
	const top = block("top", "hero", { eyebrow: "", headline: t("title", { name: "{name}" }), lead: "", openLabel: "", signUpLabel: "", note: t("madeOn", { date: "{date}" }), shotAlt: "" });
	const [clips, calendar] = usualPipelineBlocks(t);
	const posts = block("posts", "plan-platforms", {});
	const numbers = block("numbers", "plan-numbers", { title: t("numbers.title"), sub: t("numbers.about") });
	const today = [part("summary", ""), part("accounts", t("accounts")), part("own", t("own"), t("ownAbout"), 6)];
	const estimate = block("estimate", "estimator", { title: t("estimate"), sub: t("estimateAbout") });
	const ways = part("ways", t("ways.title", { site }), t("ways.about"), 6);
	const ideas = part("ideas", t("ideas"), t("ideasAbout", { site }), 4);
	const behind = [part("kinds", t("kinds"), t("kindsAbout")), part("market", t("market"), t("marketAbout"), 6), part("watch", t("watch"), t("watchAbout"), 14), part("communities", t("communities"), t("communitiesAbout"))];
	const todo = part("todo", t("todo"));
	const rules = part("rules", t("rules"));
	const links = block("links", "plan-links", { title: t("links"), sub: t("linksAbout") });
	const packages = (title: string) => block("packages", "packages", { title, sub: t("packagesAbout") });
	const talk = block("comments", PLAN_COMMENTS, {});
	const note = part("note", "", [t("note", { date: "{date}" }), how && t("noteTell", { how, email: email ?? "" })].filter(Boolean).join("\n\n"));
	if (stage === "client") return [top, clips, posts, calendar, numbers, todo, links, ideas, talk, ways, ...today, ...behind, rules, estimate, packages(t("packagesMore")), note];
	// Shown by an owner who sells it: with a product's link its price is the product's.
	const setup = { ...block("setup", "packages", { title: t("setup.title"), sub: t("setup.about"), items: [{ name: t("setup.name"), badge: "", price: "", period: "", line: "", points: [t("setup.call"), t("setup.community"), t("setup.training")], note: "", button: "", link: "" }] }), hidden: true };
	return [top, block("look", "button", { label: t("look"), href: "#packages" }), clips, posts, ...today, numbers, estimate, ways, ideas, setup, packages(t("packages")), links, ...behind, todo, rules, talk, note];
}

/** The page's words with this client's in them: {name} and {date}, wherever the owner wrote them. */
export function fillWords<T>(value: T, words: { name: string; date: string }): T {
	if (typeof value === "string") return value.replace(/\{(name|date)\}/g, (_, key: "name" | "date") => words[key]) as T;
	if (Array.isArray(value)) return value.map((v) => fillWords(v, words)) as T;
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillWords(v, words)])) as T;
	return value;
}
